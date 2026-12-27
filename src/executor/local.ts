import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { JobError } from "../jobs/protocol.ts";
import { ffmpegBin, ffprobeBin } from "../lib/ffmpeg-path.ts";
import { invalid } from "../manifest/errors.ts";
import { validateManifest } from "../manifest/validate.ts";
import { colorFields, streamColor, type ColorTags } from "./color.ts";
import type { Job } from "./types.ts";
import { runMedia } from "../lib/media-process.ts";

export { ffmpegBin as ffmpeg };
export const quiet = ["-hide_banner", "-loglevel", "error", "-nostdin"];

// 下载限额按视频素材定（默认 2 GiB），但清单和矢量图要整文件读进内存解析，位图要整幅解码，
// 只靠下载限额会在解析阶段耗尽容器内存、连终态回调都发不出去，所以按类型单独限额。
export const manifestMaxBytes = 8 * 1024 ** 2;
const fileMaxBytes: Partial<Record<string, number>> = { svg: 8 * 1024 ** 2, image: 64 * 1024 ** 2 };
// 约 6700 万像素（8192×8192），RGBA 解码后约 256 MiB；手机原图和 8K 位图都在范围内。
export const imageMaxPixels = 8192 * 8192;

async function within(path: string, limit: number | undefined) {
  if (limit !== undefined && (await stat(path)).size > limit) throw new JobError("asset_too_large");
}
// 下载的文件没有扩展名。只探测自包含媒体，禁止清单、分段播放列表及远程协议。
export const localInput = [
  "-protocol_whitelist", "file", "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,ogg,flac,mp3,wav,aac,aiff,opus,h264,hevc",
];

// 回调还需要识别独立图片，保持原作业探测的格式白名单，不放宽渲染输入限制。
const callbackInput = [
  "-protocol_whitelist", "file", "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,ogg,wav,mp3,aac,flac,png_pipe,jpeg_pipe,webp_pipe,gif",
];

async function readProbe(path: string, args: string[], signal: AbortSignal, input: string[], maxBuffer: number) {
  const { stdout } = await runMedia(ffprobeBin(), [
    "-v", "error", ...input, ...args, "-of", "json", path,
  ], { signal, maxBuffer });
  return JSON.parse(stdout);
}

export function probe(path: string, args: string[], signal: AbortSignal) {
  return readProbe(path, args, signal, localInput, 32 * 1024 * 1024);
}

interface Stream extends ColorTags {
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_rate?: string;
}

function rate(value?: string) {
  const [num, den = "1"] = (value ?? "").split("/");
  const fps = Number(num) / Number(den);
  return Number.isFinite(fps) && fps > 0 ? fps : 0;
}

function callbackComment(tags?: Record<string, string>) {
  const value = Object.entries(tags ?? {}).find(([key]) => key.toLowerCase() === "comment")?.[1];
  if (value === undefined) return null;
  const limit = 64 * 1024;
  if (Buffer.byteLength(value) <= limit) return value;
  // Buffer.write 只写完整的 UTF-8 字符，避免在边界处引入替换字符。
  const prefix = Buffer.alloc(limit);
  const written = prefix.write(value);
  return prefix.toString("utf8", 0, written);
}

export async function probeForCallback(path: string, signal: AbortSignal) {
  try {
    const info: { streams?: Stream[]; format?: { duration?: string; tags?: Record<string, string> } } =
      await readProbe(path, ["-show_entries",
        "format=duration:format_tags=comment:stream=codec_type,codec_name,width,height," +
        "avg_frame_rate,r_frame_rate,sample_rate," + colorFields,
      ], signal, callbackInput, 4 * 1024 * 1024);
    const video = info.streams?.find(s => s.codec_type === "video");
    const audio = info.streams?.find(s => s.codec_type === "audio");
    if (!video && !audio) throw new JobError("compose_failed");
    return {
      ...streamColor(video),
      comment: callbackComment(info.format?.tags),
      width: video?.width ?? 0, height: video?.height ?? 0,
      fps: rate(video?.avg_frame_rate) || rate(video?.r_frame_rate),
      duration_ms: Math.round(Number(info.format?.duration) * 1000) || 0,
      video_codec: video?.codec_name ?? null, audio_codec: audio?.codec_name ?? null,
      audio_sample_rate: Number(audio?.sample_rate) || null, bytes: (await stat(path)).size,
    };
  } catch {
    throw new JobError("compose_failed");
  }
}

export async function load(job: Job, prepare?: (plan: ReturnType<typeof validateManifest>) => Promise<void>) {
  const { outputDir, manifestPath, assetPaths, signal } = job;
  signal.throwIfAborted();
  if (!isAbsolute(outputDir) || ["", ".", ".."].includes(basename(outputDir))) {
    throw new Error("输出目录必须为作业下的绝对路径");
  }
  const root = await realpath(dirname(outputDir));
  async function local(path: string) {
    if (!isAbsolute(path)) throw new Error("需要本地绝对路径");
    const actual = await realpath(path);
    const rel = relative(root, actual);
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !(await lstat(actual)).isFile()) {
      throw new Error("无效作业路径");
    }
    return actual;
  }
  const manifestFile = await local(manifestPath);
  await within(manifestFile, manifestMaxBytes);
  const json = await readFile(manifestFile, { signal, encoding: "utf8" });
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { invalid("$", "invalid_json"); }
  const plan = validateManifest(raw);
  // 静态图在本地路径检查前按已校验的引用准备素材，避免下载音轨。
  await prepare?.(plan);
  const paths: Record<string, string> = Object.create(null);
  for (const [id, at] of plan.references) {
    if (!Object.hasOwn(assetPaths, id) || !assetPaths[id]) invalid(at, "missing_asset");
    paths[id] = await local(assetPaths[id]!);
    await within(paths[id], fileMaxBytes[plan.manifest.assets[id]!.type]);
  }
  await mkdir(outputDir, { recursive: true });
  if ((await realpath(outputDir)) !== join(root, basename(outputDir))) {
    throw new Error("输出目录不得为符号链接");
  }
  return { ...plan, paths, signal, onTiming: job.onTiming };
}

export type Render = Awaited<ReturnType<typeof load>>;
