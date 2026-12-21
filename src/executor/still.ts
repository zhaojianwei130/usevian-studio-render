// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { JobError } from "../jobs/protocol.ts";
import { readAigc, writeAigc } from "../lib/png-text.ts";
import { ManifestError } from "../manifest/errors.ts";
import { ffmpeg, load, quiet } from "./local.ts";
import type { Job } from "./types.ts";
import { videoGraph } from "./video.ts";

export async function renderStill(job: Job, atMs: number, prepareAssets?: (ids: Iterable<string>) => Promise<void>) {
  const { signal, outputDir } = job;
  try {
    const render = await load(job, async ({ manifest, timing, references }) => {
      if (manifest.scenes.length !== 1 || !Number.isSafeInteger(atMs) || atMs < 0 || atMs >= timing.total_ms) {
        throw new JobError("invalid_manifest");
      }
      // 保留清单的音轨结构校验，但不依赖音频文件是否可用。
      for (const id of references.keys()) {
        if (manifest.assets[id]!.type === "audio") references.delete(id);
      }
      await prepareAssets?.(references.keys());
    });
    const { canvas, aigc } = render.manifest;
    if (!aigc.metadata) throw new JobError("compose_failed");
    const dir = await mkdtemp(join(outputDir, ".still-"));
    try {
      job.onProgress(0);
      // 与封面相同，取该毫秒正在显示的帧；传全局帧号，不能让字幕时间重新从零开始。
      const first = Math.floor(atMs * canvas.fps / 1000);
      const graph = await videoGraph(render, dir)({ first, end: first + 1, scenes: [0] }, signal);
      const script = join(dir, "frame.txt");
      const frame = join(dir, "frame.png");
      // 复用成片的色度抽样，再按成片的矩阵和范围还原成显示用 RGB。
      await writeFile(script, graph.script + ";\n[out]scale=in_color_matrix=bt709:in_range=tv,format=rgb24[png]", { signal });
      await promisify(execFile)(ffmpeg(), [
        ...quiet, ...graph.args, "-filter_complex_threads", "1", "-filter_complex_script", script,
        "-map", "[png]", "-map_metadata", "-1", "-frames:v", "1", "-c:v", "png", "-update", "1", frame,
      ], { signal });
      const png = writeAigc(await readFile(frame, { signal }), JSON.stringify(aigc.metadata));
      await writeFile(frame, png, { signal });
      const image = join(outputDir, "image.png");
      await rename(frame, image);
      // 上传前重新打开最终文件，回调依赖落盘的原文，不能用写入参数替代。
      const bytes = await readFile(image, { signal });
      const comment = readAigc(bytes);
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (width !== canvas.width || height !== canvas.height) throw new JobError("compose_failed");
      job.onProgress(100);
      return { image, comment, width, height };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof JobError) throw error;
    if (error instanceof ManifestError) throw new JobError(error.code);
    throw new JobError("compose_failed");
  }
}
