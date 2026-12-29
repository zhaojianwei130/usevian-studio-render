import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { manifestMaxBytes, probeForCallback } from "../executor/local.ts";
import { renderStill } from "../executor/still.ts";
import { transcode } from "../executor/transcode.ts";
import { callback, type Terminal } from "./callback.ts";
import { compose } from "./executor.ts";
import { JobError, type Job } from "./protocol.ts";
import { download, outputFile, upload } from "./transfer.ts";

interface Limits {
  workRoot: string;
  maxAssetBytes: number;
}

const now = () => Math.floor(performance.now());

async function execute(job: Job, limits: Limits, dir: string, signal: AbortSignal, start: number,
  inflight: Set<Promise<unknown>>, callbackUntil: number) {
  const progress = (stage: string, percent = 0) => {
    if (signal.aborted) return;
    // 进度只发一次且不重试，但必须跟踪：终态通知要等它们落定，接收方才不会先收到终态再收到旧进度。
    const sending = callback(job, "progress", { stage, percent }, callbackUntil);
    inflight.add(sending);
    void sending.finally(() => inflight.delete(sending));
  };
  const manifestPath = join(dir, "manifest.json");
  const assetDir = join(dir, "assets");
  const outputDir = join(dir, "out");
  await mkdir(assetDir);
  await mkdir(outputDir);
  progress("download");
  if (job.kind === "compose" || job.kind === "still") {
    // 清单整份读入内存解析，不能沿用视频素材的下载限额。
    await download(job.manifest_url, manifestPath, Math.min(limits.maxAssetBytes, manifestMaxBytes), signal);
  }
  const assetPaths: Record<string, string> = Object.create(null);
  // parseJob 已保证探测作业只有一个资产，只有它需要回报源文件摘要。
  let probeSha256: string | undefined;
  const outputs: Record<string, { bytes: number; sha256: string }> = {};
  const timings = { download_ms: 0, compose_ms: 0, upload_ms: 0, total_ms: 0 };
  let downloaded = start;
  async function prepareAssets(ids: Iterable<string>) {
    for (const id of ids) {
      if (!Object.hasOwn(job.asset_urls, id)) throw new JobError("invalid_manifest");
      assetPaths[id] = join(assetDir, id);
      const sha256 = await download(job.asset_urls[id]!, assetPaths[id], limits.maxAssetBytes, signal);
      if (job.kind === "probe") probeSha256 = sha256;
    }
    downloaded = now();
    timings.download_ms = downloaded - start;
  }

  function finish(composed: number) {
    const end = now();
    timings.compose_ms = composed - downloaded;
    timings.upload_ms = end - composed;
    timings.total_ms = end - start;
    return timings;
  }

  let lastProgress = -Infinity;
  function onProgress(percent: number) {
    const time = performance.now();
    if (!Number.isFinite(percent) || time - lastProgress < 2000) return;
    lastProgress = time;
    progress("compose", Math.max(0, Math.min(100, percent)));
  }
  const input = { manifestPath, assetPaths, outputDir, signal, onProgress };
  if (job.kind === "still") {
    const result = await renderStill(input, job.still.at_ms, prepareAssets);
    signal.throwIfAborted();
    const image = await outputFile(outputDir, result.image);
    const composed = now();
    progress("upload");
    outputs.image = await upload(job.output_urls.image, image, "image/png", signal);
    const probe = {
      width: result.width, height: result.height, bytes: image.bytes, comment: result.comment,
      fps: null, duration_ms: null, video_codec: null, audio_codec: null, audio_sample_rate: null,
      color: null, hdr: null,
    };
    return { kind: job.kind, outputs, probe, timings: finish(composed) };
  }
  await prepareAssets(Object.keys(job.asset_urls));
  if (job.kind === "probe") {
    const metadata = await probeForCallback(Object.values(assetPaths)[0]!, signal);
    timings.total_ms = now() - start;
    return { kind: job.kind, outputs, probe: { ...metadata, sha256: probeSha256 }, timings };
  }

  if (job.kind === "transcode") onProgress(0);
  const result = job.kind === "transcode"
    ? await transcode(dir, job.transcode, !!job.output_urls.cover, signal)
    : await compose({ ...input, needsCover: !!job.output_urls.cover });
  signal.throwIfAborted();
  const video = await outputFile(outputDir, result.video);
  const cover = result.cover && job.output_urls.cover ? await outputFile(outputDir, result.cover) : null;
  const metadata = await probeForCallback(video.path, signal);
  const composed = now();
  progress("upload");
  outputs.video = await upload(job.output_urls.video, video, "video/mp4", signal);
  if (cover && job.output_urls.cover) {
    outputs.cover = await upload(job.output_urls.cover, cover, "image/jpeg", signal);
  }
  return { kind: job.kind, outputs, probe: metadata, timings: finish(composed) };
}

export async function runJob(job: Job, limits: Limits, shutdown: AbortSignal, callbackUntil = Infinity): Promise<Terminal> {
  const start = now();
  const deadline = new AbortController();
  // 冷启动、排队和通知只影响凭据寿命，执行从这里独立计时。
  const timer = setTimeout(() => deadline.abort(new JobError("timeout")), job.timeout_ms);
  const signal = AbortSignal.any([shutdown, deadline.signal]);
  let result: Awaited<ReturnType<typeof execute>> | JobError;
  const inflight = new Set<Promise<unknown>>();
  try {
    await mkdir(limits.workRoot, { recursive: true, mode: 0o700 });
    const dir = join(await realpath(limits.workRoot), job.render_id);
    // 只清理本次创建成功的目录，不能接管另一实例或上次异常退出留下的目录。
    await mkdir(dir, { mode: 0o700 });
    try {
      signal.throwIfAborted();
      result = await execute(job, limits, dir, signal, start, inflight, callbackUntil);
      signal.throwIfAborted();
      // 最后一项上传已成功，清理跨过截止时间不能推翻结果。
      clearTimeout(timer);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
        .catch(() => console.warn("作业目录清理失败", job.render_id));
    }
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    result = reason instanceof JobError ? reason : new JobError("internal");
  } finally {
    clearTimeout(timer);
  }
  // 每次进度请求最多等待 progressCallbackBudgetMs，宿主宽限已把这段时间算进去。
  await Promise.allSettled(inflight);
  if (result instanceof JobError) return { event: "failed", data: result.payload() };
  return { event: "done", data: result };
}
