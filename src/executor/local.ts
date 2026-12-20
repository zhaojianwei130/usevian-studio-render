import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { ffmpegBin, ffprobeBin } from "../lib/ffmpeg-path.ts";
import { invalid } from "../manifest/errors.ts";
import { validateManifest } from "../manifest/validate.ts";
import type { Job } from "./types.ts";

const run = promisify(execFile);
export { ffmpegBin as ffmpeg };
export const quiet = ["-hide_banner", "-loglevel", "error", "-nostdin"];
// 下载的文件没有扩展名。只探测自包含媒体，禁止清单、分段播放列表及远程协议。
export const localInput = [
  "-protocol_whitelist", "file", "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,ogg,flac,mp3,wav,aac,aiff,opus,h264,hevc",
];

export async function probe(path: string, args: string[], signal: AbortSignal) {
  const { stdout } = await run(ffprobeBin(), [
    "-v", "error", ...localInput, ...args, "-of", "json", path,
  ], { signal, maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(stdout);
}

export async function load(job: Job) {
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
  const json = await readFile(await local(manifestPath), { signal, encoding: "utf8" });
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { invalid("$", "invalid_json"); }
  const plan = validateManifest(raw);
  const paths: Record<string, string> = Object.create(null);
  for (const [id, at] of plan.references) {
    if (!Object.hasOwn(assetPaths, id) || !assetPaths[id]) invalid(at, "missing_asset");
    paths[id] = await local(assetPaths[id]!);
  }
  await mkdir(outputDir, { recursive: true });
  if ((await realpath(outputDir)) !== join(root, basename(outputDir))) {
    throw new Error("输出目录不得为符号链接");
  }
  return { ...plan, paths, signal, onTiming: job.onTiming };
}

export type Render = Awaited<ReturnType<typeof load>>;
