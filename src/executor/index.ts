import { execFile } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import sharp from "sharp";
import { ManifestError } from "../manifest/errors.ts";
import { mixAudio } from "./audio.ts";
import { ffmpeg, load, quiet, type Render } from "./local.ts";
import type { ComposeExecutor, Job } from "./types.ts";
import { frames } from "./video.ts";

const run = promisify(execFile);

async function encode(r: Render, audio: string, file: string, audible: boolean, progress: Job["onProgress"]) {
  const { manifest: m, timing, signal } = r;
  const { width, height, fps } = m.canvas;
  const samples = timing.audio_samples;
  // loudnorm 内部会重采样。最后在 48 kHz 上校齐长度，同时避免 MP4 默认毫秒时基截断尾包。
  const filter = [
    // 纯静音的积分响度是负无穷，短片不足 400 毫秒时也没有完整测量窗。
    ...(audible ? ["apad=whole_len=19200", `loudnorm=I=${m.output.loudness_lufs}:TP=-1.5:LRA=11`] : []),
    "aresample=48000", `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`,
  ];
  const encoding = run(ffmpeg(), [
    ...quiet, "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${width}x${height}`,
    "-framerate", String(fps), "-i", "pipe:0", "-f", "f32le", "-ar", "48000", "-ac", "2", "-i", audio,
    "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "-1",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", String(m.output.video.crf), "-pix_fmt", "yuv420p",
    "-af", filter.join(","), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movie_timescale", "48000",
    ...(m.aigc.metadata ? ["-metadata", "comment=" + JSON.stringify(m.aigc.metadata)] : []),
    "-movflags", "+faststart", file,
  ], { signal });
  const writer = pipeline(frames(r, progress), encoding.child.stdin!, { signal });
  try {
    await Promise.all([encoding, writer]);
  } finally {
    encoding.child.kill();
    await Promise.allSettled([encoding, writer]);
  }
}

async function cover(r: Render, video: string, file: string) {
  const { manifest: m, timing, signal } = r;
  const { width, height, fps } = m.canvas;
  const ms = m.extras.cover_at_ms;
  const k = ms === null ? Math.min(fps, Math.floor(timing.frames / 2))
    : Math.min(timing.frames - 1, Math.floor(ms * fps / 1000));
  const { stdout } = await run(ffmpeg(), [
    ...quiet, "-i", video, "-vf", `select=eq(n\\,${k})`, "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { signal, encoding: "buffer", maxBuffer: width * height * 3 });
  await sharp(stdout, { raw: { width, height, channels: 3 } }).jpeg({ quality: 85 }).toFile(file);
}

async function compose(job: Job) {
  const r = await load(job);
  const dir = await mkdtemp(join(job.outputDir, ".compose-"));
  try {
    job.onProgress(0);
    const audio = join(dir, "mix.pcm");
    const mp4 = join(dir, "video.mp4");
    const jpg = join(dir, "cover.jpg");
    const audible = await mixAudio(r, audio);
    job.onProgress(10);
    await encode(r, audio, mp4, audible, job.onProgress);
    await cover(r, mp4, jpg);
    job.signal.throwIfAborted();
    const video = join(job.outputDir, "video.mp4");
    const thumbnail = join(job.outputDir, "cover.jpg");
    await rename(mp4, video);
    await rename(jpg, thumbnail);
    job.onProgress(100);
    return { video, cover: thumbnail };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const composeExecutor: ComposeExecutor = {
  async run(job) {
    try {
      return await compose(job);
    } catch (error) {
      job.signal.throwIfAborted();
      if (error instanceof ManifestError) throw error;
      // 不将外部命令的完整参数和本机路径带入失败回调。
      throw Object.assign(new Error("本地合成失败", { cause: error }), { code: "compose_failed" });
    }
  },
};
