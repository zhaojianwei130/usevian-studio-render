/**
 * Shared ffprobe helper — the video-metadata probe used by the replicate flow
 * (reference-video analysis). ffprobe calls were previously duplicated privately
 * across contact-sheet / compose / qc; this is the first exported home for the
 * common "duration + dimensions + audio" probe. Existing private copies are left
 * untouched (their behaviors are pinned by their own tests).
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { ffprobeBin } from "./ffmpeg-path.ts";

const execFileAsync = promisify(execFile);

export interface MediaProbe {
  /** Duration in seconds (0 when unknown) */
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  /** Average video frame rate, e.g. 29.97. Falls back to 30 when metadata is absent. */
  frameRate: number;
  formatName?: string;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate?: number;
}

export function parseFrameRate(value: unknown, fallback = 30): number {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const [numerator, denominator = "1"] = value.split("/");
  const rate = Number(numerator) / Number(denominator);
  return Number.isFinite(rate) && rate >= 1 && rate <= 240 ? rate : fallback;
}

/** Probe duration/dimensions/audio of a local media file via ffprobe (JSON output). */
export async function probeMedia(filePath: string, options: { signal?: AbortSignal; requireFrameRate?: boolean } = {}): Promise<MediaProbe> {
  const { stdout } = await execFileAsync(ffprobeBin(), [
    "-v", "error",
    "-show_entries", "format=duration,format_name",
    "-show_entries", "stream=codec_type,codec_name,width,height,sample_rate,avg_frame_rate,r_frame_rate",
    "-of", "json",
    filePath,
  ], { maxBuffer: 4 * 1024 * 1024, timeout: 30_000, signal: options.signal });

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; sample_rate?: string; avg_frame_rate?: string; r_frame_rate?: string }>;
  };
  const audio = parsed.streams?.find((s) => s.codec_type === "audio");
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  const frameRate = parseFrameRate(video?.avg_frame_rate, parseFrameRate(video?.r_frame_rate, 0));
  if (!frameRate && options.requireFrameRate) throw new Error("ffprobe 未返回有效帧率");
  return {
    duration: Number(parsed.format?.duration ?? 0) || 0,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    hasAudio: !!audio,
    audioCodec: audio?.codec_name,
    sampleRate: Number(audio?.sample_rate) || undefined,
    frameRate: frameRate || 30,
    formatName: parsed.format?.format_name,
    videoCodec: video?.codec_name,
  };
}
