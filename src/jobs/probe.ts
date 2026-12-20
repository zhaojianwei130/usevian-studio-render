import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { colorFields, streamColor, type ColorTags } from "../executor/color.ts";
import { ffprobeBin } from "../lib/ffmpeg-path.ts";
import { JobError } from "./protocol.ts";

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

export async function probe(path: string, signal: AbortSignal) {
  try {
    // 素材来自作业，禁止探测器通过播放列表等间接读取其他文件或网络地址。
    const { stdout } = await promisify(execFile)(ffprobeBin(), [
      "-v", "error", "-protocol_whitelist", "file",
      "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,ogg,wav,mp3,aac,flac,png_pipe,jpeg_pipe,webp_pipe,gif",
      "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate," + colorFields,
      "-of", "json", path,
    ], { signal, maxBuffer: 4 * 1024 * 1024 });
    const info: { streams?: Stream[]; format?: { duration?: string } } = JSON.parse(stdout);
    const video = info.streams?.find(s => s.codec_type === "video");
    const audio = info.streams?.find(s => s.codec_type === "audio");
    if (!video && !audio) throw new JobError("compose_failed");
    return {
      ...streamColor(video),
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
