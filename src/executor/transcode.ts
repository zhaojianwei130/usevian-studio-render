import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { JobError, type TranscodeOptions } from "../jobs/protocol.ts";
import { buildVideoFramingFilter, DEFAULT_VIDEO_FRAMING } from "../lib/video-framing.ts";
import { ffmpeg, localInput, probe, quiet } from "./local.ts";

const run = promisify(execFile);
const modes = { crop: "crop", blur_fill: "blur", pad: "fit" } as const;

interface Stream {
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  disposition?: { attached_pic?: number; still_image?: number };
}

function rate(raw?: string) {
  const [num, den = "1"] = (raw ?? "").split("/");
  const fps = Number(num) / Number(den);
  return Number.isFinite(fps) && fps > 0 ? fps : 0;
}

async function readSource(path: string, signal: AbortSignal) {
  try {
    const info: { streams: Stream[]; format: { duration?: string; tags?: Record<string, string> } } =
      await probe(path, ["-show_entries",
        "stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration:" +
        "stream_disposition=attached_pic,still_image:format=duration:format_tags=comment",
      ], signal);
    // 音乐文件内嵌的封面也被标为视频流，和滤镜的 V:0 一样只选活动画面。
    const video = info.streams.find(s => s.codec_type === "video" &&
      !s.disposition?.attached_pic && !s.disposition?.still_image);
    if (!video?.codec_name || !video.width || !video.height) throw new JobError("source_invalid");
    const fps = rate(video.avg_frame_rate) ? video.avg_frame_rate : video.r_frame_rate;
    if (!fps || !rate(fps)) throw new JobError("source_invalid");
    let durationMs = Math.round(Number(video.duration ?? info.format.duration) * 1000);
    // 流式封装可能没有时长。仅在这种情况下数帧，避免忽略截取限制或无限补静音。
    if (!(durationMs > 0)) {
      const counted = await probe(path, [
        "-select_streams", "V:0", "-count_frames", "-show_entries", "stream=nb_read_frames",
      ], signal);
      durationMs = Math.round(Number(counted.streams[0]?.nb_read_frames) * 1000 / rate(fps));
      if (!(durationMs > 0)) throw new JobError("source_invalid");
    }
    return {
      fps, durationMs,
      hasAudio: info.streams.some(s => s.codec_type === "audio"),
      // Matroska 会把标签名转成大写，值仍须逐字保留。
      comment: Object.entries(info.format.tags ?? {}).find(([key]) => key.toLowerCase() === "comment")?.[1],
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "code" in error && typeof error.code === "string" &&
        !(error instanceof JobError)) throw new JobError("compose_failed");
    throw new JobError("source_invalid");
  }
}

async function encode(source: string, video: string, options: TranscodeOptions, signal: AbortSignal) {
  const input = await readSource(source, signal);
  const { width, height, fit, fps, trim_ms, video_max_kbps, audio_kbps, crf, max_bytes } = options;
  const graph = buildVideoFramingFilter(width, height, { ...DEFAULT_VIDEO_FRAMING, mode: modes[fit] });
  const outputRate = fps !== undefined && fps < rate(input.fps) ? String(fps) : input.fps;
  const trim = trim_ms !== undefined && trim_ms < input.durationMs ? trim_ms : undefined;
  // 短于一帧的 -t 会被 FFmpeg 舍入为零帧，至少保留开头的画面。
  const duration = Math.max(trim ?? input.durationMs, Math.ceil(1000 / rate(outputRate)));
  const audio = ["aresample=48000", "apad"];
  if (trim) {
    const fade = Math.min(300, trim);
    audio.push(`afade=t=out:st=${trim - fade}ms:d=${fade}ms`);
  }

  async function encodePass(pass: 0 | 1 | 2, kbps?: number) {
    // 两遍编码共用相同的画面、时长和码率约束；首遍只在作业目录写统计信息。
    const args = [
      ...quiet, "-y", "-xerror", "-abort_on", "empty_output_stream", ...localInput, "-i", source,
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
      "-filter_complex", graph, "-map", "[vout]",
      "-t", duration + "ms",
      "-r", outputRate, "-fps_mode", "cfr", "-c:v", "libx264", "-profile:v", "high",
      "-pix_fmt", "yuv420p", "-preset", "veryfast", "-threads:v", "2",
      "-maxrate", video_max_kbps + "k", "-bufsize", 2 * video_max_kbps + "k",
      ...(pass === 0 ? ["-crf", String(crf)] :
        ["-b:v", kbps + "k", "-pass", String(pass), "-passlogfile", video + ".pass"]),
    ];
    if (pass === 1) {
      args.push("-an", "-f", "null", "pipe:1");
    } else {
      args.push("-map", input.hasAudio ? "0:a:0" : "1:a:0", "-af", audio.join(","), "-shortest",
        "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", audio_kbps + "k",
        // 从无标签的静音输入映射容器和流标签，再单独原样写回 AIGC，禁止复制章节。
        "-map_metadata", "1", "-map_metadata:s", "1:s:0", "-map_chapters", "-1", "-bitexact",
        ...(input.comment !== undefined ? ["-metadata", "comment=" + input.comment] : []),
        "-movflags", "+faststart", video);
    }
    await run(ffmpeg(), args, { signal });
  }

  await encodePass(0);
  if (max_bytes === undefined || (await stat(video)).size <= max_bytes) return;

  // 按首版成片实测毫秒数预留 5% 封装余量，bit/ms 的数值即 kbps。
  const first = await probe(video, ["-show_entries", "format=duration"], signal);
  const ms = Math.round(Number(first.format.duration) * 1000);
  if (!(ms > 0)) throw new JobError("compose_failed");
  const target = Math.min(video_max_kbps, Math.floor(max_bytes * 8 * 0.95 / ms - audio_kbps));
  if (target < 500) throw new JobError("too_large");
  await encodePass(1, target);
  await encodePass(2, target);
  if ((await stat(video)).size > max_bytes) throw new JobError("too_large");
}

async function extractCover(video: string, cover: string, at: number, signal: AbortSignal) {
  // 按最终 CFR 成片选中该时刻所在帧；截短后封面时间可能已越过末尾。
  const info = await probe(video, ["-select_streams", "v:0", "-show_entries", "stream=nb_frames,avg_frame_rate"], signal);
  const stream = info.streams[0];
  const fps = rate(stream.avg_frame_rate);
  const frame = Math.min(Number(stream.nb_frames) - 1, Math.floor(at * fps / 1000));
  const start = Math.floor(frame * 1000 / fps);
  await run(ffmpeg(), [
    ...quiet, ...localInput, "-ss", start + "ms", "-i", video,
    "-frames:v", "1", "-q:v", "2", "-update", "1", cover,
  ], { signal });
}

export async function transcode(dir: string, options: TranscodeOptions, needsCover: boolean, signal: AbortSignal) {
  const source = join(dir, "assets", "source");
  const video = join(dir, "out", "video.mp4");
  const cover = needsCover ? join(dir, "out", "cover.jpg") : null;
  try {
    signal.throwIfAborted();
    await encode(source, video, options, signal);
    if (cover) await extractCover(video, cover, options.cover_at_ms!, signal);
    return { video, cover };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof JobError) throw error;
    // 容器可探测但码流损坏时，解码阶段仍可能失败。原始命令和标签不出作业。
    if (error instanceof Error && "stderr" in error &&
        /decod|invalid data found|empty output|no packets were sent/i.test(String(error.stderr))) {
      throw new JobError("source_invalid");
    }
    throw new JobError("compose_failed");
  }
}
