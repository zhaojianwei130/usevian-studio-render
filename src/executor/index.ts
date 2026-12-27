import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { JobError } from "../jobs/protocol.ts";
import { ManifestError } from "../manifest/errors.ts";
import { mixAudio } from "./audio.ts";
import { ffmpeg, load, quiet, type Render } from "./local.ts";
import type { ComposeExecutor, Job } from "./types.ts";
import { videoGraph, segments, type Segment } from "./video.ts";
import { runMedia } from "../lib/media-process.ts";


// 基准采集器需要区分没有日志、读数全回绕和有效的零。普通毫秒回调不接收回绕值。
export function parseBenchmarkAll(stderr: string, onTiming: Job["onTiming"], onBenchmark?: Job["onBenchmark"]) {
  // 只读 real 前的完整字段，避免误取 user、sys 或其他数值的尾数。
  const rows = /(?:^|[ \t])(-?\d+)[ \t]+real[ \t]+(decode|encode|flush)_video\b/gm;
  for (const [, raw, step] of stderr.matchAll(rows)) {
    const stage = step === "decode" ? "decode" : "encode";
    const us = BigInt(raw!);
    if (us > Number.MAX_SAFE_INTEGER || us < Number.MIN_SAFE_INTEGER) {
      // 毫秒回调无法表示回绕，未提供基准回调时直接跳过这一行。
      onBenchmark?.(stage, null);
      continue;
    }
    // 有效行先给出精确微秒，再同步通知毫秒观察者。负数只走原有的毫秒校验。
    if (us >= 0n) onBenchmark?.(stage, us);
    onTiming?.(stage, Number(us) / 1000);
  }
}

type TimedRender = Render & Pick<Job, "onBenchmark">;

async function encodePart(r: TimedRender, graph: ReturnType<typeof videoGraph>, part: Segment, file: string) {
  const { manifest: m, signal } = r;
  const { fps } = m.canvas;
  const { args, script } = await graph(part, signal);
  await writeFile(file + ".txt", script, { signal });
  const benchmark = r.onTiming || r.onBenchmark;
  const { stderr } = await runMedia(ffmpeg(), [
    ...quiet, ...(benchmark ? ["-loglevel", "info", "-nostats", "-benchmark_all"] : []),
    ...args, "-filter_complex_threads", "1", "-filter_complex_script", file + ".txt", "-map", "[out]",
    "-r", String(fps), "-fps_mode", "cfr", "-frames:v", String(part.end - part.first),
    "-c:v", "libx264", "-threads", "2", "-preset", process.env.X264_PRESET || "veryfast", "-crf", String(m.output.video.crf),
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    // 30 fps 在段内每帧恰好 100 个时基单位。即使 199 段各自按微秒取整，
    // concat 的累计误差仍小于半个单位，拼接后时间戳可精确还原。
    "-pix_fmt", "yuv420p", "-video_track_timescale", "3000", "-movie_timescale", "48000", file,
  ], { signal, maxBuffer: 32 * 1024 * 1024 });
  // benchmark_all 的 real 以微秒计，bench 滤镜以秒计。流水线与并行段的耗时可以重叠。
  if (benchmark) parseBenchmarkAll(stderr, r.onTiming, r.onBenchmark);
  if (r.onTiming) {
    for (const [, seconds] of stderr.matchAll(/\] t:([\d.]+) avg:/g)) {
      r.onTiming("compose", Number(seconds) * 1000);
    }
  }
}

async function renderParts(r: TimedRender, dir: string, progress: Job["onProgress"]) {
  const limit = Number(process.env.COMPOSE_CONCURRENCY ?? Math.max(1, cpus().length));
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("并发数必须是正整数");
  const parts = segments(r).map((part, i) => ({ ...part, name: `part-${i}.mp4` }));
  // 按所有图层估算负载，模糊填充还要单独缩放背景，优先调度以免拖慢收尾。
  function weight(part: Segment) {
    let layers = 0;
    for (const i of part.scenes) {
      for (const layer of r.manifest.scenes[i]!.layers) layers += layer.fit === "blur_fill" ? 2 : 1;
    }
    return layers * (part.end - part.first);
  }
  const queue = [...parts].sort((a, b) => weight(b) - weight(a));
  let done = 0, previous = 10;
  const graph = videoGraph(r, dir);
  function advance(count: number) {
    done += count;
    const percent = 10 + Math.floor(85 * done / r.timing.frames);
    if (percent > previous) progress(percent);
    previous = percent;
  }

  const stop = new AbortController();
  const signal = AbortSignal.any([r.signal, stop.signal]);
  async function worker() {
    try {
      while (queue.length) {
        signal.throwIfAborted();
        const part = queue.shift()!;
        await encodePart({ ...r, signal }, graph, part, join(dir, part.name));
        advance(part.end - part.first);
      }
    } catch (error) {
      stop.abort(error);
    }
  }
  // 任一分段失败就中止其余任务，所有写入结束后上层才能清理工作目录。
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  signal.throwIfAborted();
  const list = join(dir, "parts.txt");
  await writeFile(list, parts.map(part => "file " + part.name).join("\n") + "\n", { signal });
  return list;
}

async function mux(r: Render, list: string, audio: string, file: string, audible: boolean) {
  const { manifest: m, timing, signal } = r;
  const samples = timing.audio_samples;
  // loudnorm 内部会重采样。最后在 48 kHz 上校齐长度，同时避免 MP4 默认毫秒时基截断尾包。
  const filter = [
    // 纯静音的积分响度是负无穷，短片不足 400 毫秒时也没有完整测量窗。
    ...(audible ? ["apad=whole_len=19200", `loudnorm=I=${m.output.loudness_lufs}:TP=-1.5:LRA=11`] : []),
    "aresample=48000", `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`,
  ];
  await runMedia(ffmpeg(), [
    ...quiet, "-f", "concat", "-safe", "1", "-i", list,
    "-f", "f32le", "-ar", "48000", "-ac", "2", "-i", audio,
    "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "-1", "-c:v", "copy",
    "-af", filter.join(","), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movie_timescale", "48000",
    ...(m.aigc.metadata ? ["-metadata", "comment=" + JSON.stringify(m.aigc.metadata)] : []),
    "-movflags", "+faststart+write_colr", file,
  ], { signal });
}

async function cover(r: Render, video: string, file: string) {
  const { manifest: m, timing, signal } = r;
  const { width, height, fps } = m.canvas;
  const ms = m.extras.cover_at_ms;
  const k = ms === null ? Math.min(fps, Math.floor(timing.frames / 2))
    : Math.min(timing.frames - 1, Math.floor(ms * fps / 1000));
  const { stdout } = await runMedia(ffmpeg(), [
    ...quiet, "-i", video, "-vf", `select=eq(n\\,${k}),scale=in_color_matrix=bt709:in_range=tv`, "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { signal, encoding: "buffer", maxBuffer: width * height * 3 });
  await sharp(stdout, { raw: { width, height, channels: 3 } }).withIccProfile("srgb").jpeg({ quality: 85 }).toFile(file);
}

async function compose(job: Job) {
  const r = await load(job);
  const dir = await mkdtemp(join(job.outputDir, ".compose-"));
  try {
    job.onProgress(0);
    const audio = join(dir, "mix.pcm");
    const mp4 = join(dir, "video.mp4");
    const jpg = join(dir, "cover.jpg");
    let start = performance.now();
    const audible = await mixAudio(r, audio);
    r.onTiming?.("mix", performance.now() - start);
    job.onProgress(10);
    const list = await renderParts({ ...r, onBenchmark: job.onBenchmark }, dir, job.onProgress);
    start = performance.now();
    await mux(r, list, audio, mp4, audible);
    r.onTiming?.("encode", performance.now() - start);
    // 没有封面上传地址时不抽帧也不编码，避免封面失败拖垮已经合成好的视频。
    const needsCover = job.needsCover !== false;
    if (needsCover) {
      start = performance.now();
      await cover(r, mp4, jpg);
      job.onTiming?.("cover", performance.now() - start);
    }
    job.signal.throwIfAborted();
    const video = join(job.outputDir, "video.mp4");
    const thumbnail = needsCover ? join(job.outputDir, "cover.jpg") : null;
    await rename(mp4, video);
    if (thumbnail) await rename(jpg, thumbnail);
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
      if (error instanceof ManifestError || error instanceof JobError) throw error;
      // 不将外部命令的完整参数和本机路径带入失败回调。
      throw Object.assign(new Error("本地合成失败", { cause: error }), { code: "compose_failed" });
    }
  },
};
