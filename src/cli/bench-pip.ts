// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { composeExecutor } from "../executor/index.ts";
import { ffmpeg, probe, quiet } from "../executor/local.ts";
import type { Manifest, Scene } from "../manifest/schema.ts";
import { stageTimings } from "./bench-timing.ts";

const run = promisify(execFile);

async function bench(seconds: number, compare: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "pip-bench-"));
  try {
    const signal = new AbortController().signal;
    const assetPaths = { photo: join(dir, "photo.png"), clip: join(dir, "clip.mp4") };
    const canvas = { width: 1080, height: 1920, fps: 30, background: "#000000" } as const;
    await run(ffmpeg(), [...quiet, "-f", "lavfi", "-i", "testsrc2=s=1080x1920", "-frames:v", "1", assetPaths.photo]);
    await run(ffmpeg(), [...quiet, "-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=6",
      "-c:v", "libx264", "-preset", "veryfast", assetPaths.clip]);
    const scenes = Array.from({ length: seconds / 5 }, (_, i): Scene => ({
      id: `s${i}`, duration_ms: i ? 5400 : 5000,
      transition_in: { type: i ? "fade" : "none", duration_ms: i ? 400 : 0 },
      layers: [{
        kind: "media", asset: i % 2 ? "clip" : "photo", rect: { x: 0, y: 0, w: 1, h: 1 },
        in_ms: 0, out_ms: 6000, speed: 1, volume_db: null, fit: "cover", motion: null,
      }],
      captions: [], overlays: [],
    }));
    const manifest: Manifest = {
      version: 1, id: "pip", canvas, scenes,
      assets: {
        photo: { type: "image", width: canvas.width, height: canvas.height },
        clip: { type: "video", width: 720, height: 1280, duration_ms: 6000 },
      },
      audio: { voice: [], music: [], sfx: [] },
      aigc: { visible: null, metadata: null },
      output: { loudness_lufs: -16, audio_sample_rate: 48000, video: { codec: "h264", crf: 18 } },
      extras: { cover_at_ms: null, srt: false, jianying: false },
    };

    // 两次复用同一组素材，仅增添数字人层，生成素材和探测产物都不计入耗时。
    const manifestPath = join(dir, "manifest.json");
    async function measure(name: string) {
      await writeFile(manifestPath, JSON.stringify(manifest));
      const warnings: string[] = [];
      const timings = stageTimings(warnings);
      const start = performance.now();
      const { video } = await composeExecutor.run({
        manifestPath, assetPaths, outputDir: join(dir, name), signal, onProgress() {},
        onTiming: timings.onTiming, onBenchmark: timings.onBenchmark,
      });
      const elapsedMs = Math.round(performance.now() - start);
      const { streams } = await probe(video, ["-show_entries",
        "stream=codec_type,width,height,nb_frames,sample_rate,time_base,duration_ts"], signal);
      if (Number(streams[0]?.nb_frames) !== seconds * 30 || streams[1]?.time_base !== "1/48000"
        || streams[1]?.duration_ts !== seconds * 48000) throw new Error("成片帧数或采样数不符");
      console.log(JSON.stringify({ name, seconds, elapsedMs, streams,
        stagesMs: timings.result(), warnings,
        concurrency: Number(process.env.COMPOSE_CONCURRENCY ?? cpus().length),
        preset: process.env.X264_PRESET || "veryfast", crf: manifest.output.video.crf }));
      return elapsedMs;
    }

    const baseline = compare ? await measure("single") : undefined;
    for (const s of scenes) s.layers.push({
      kind: "avatar", asset: "clip", rect: { x: 0.6, y: 0.65, w: 0.35, h: 0.3 }, fit: "cover",
      mask: "circle", chroma: null, in_ms: 500, out_ms: 6000, volume_db: null,
    });
    const pip = await measure("pip");
    if (baseline) console.log(JSON.stringify({ deltaMs: pip - baseline, percent: ((pip / baseline - 1) * 100).toFixed(1) }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const { values } = parseArgs({ options: {
  seconds: { type: "string", default: "15" }, compare: { type: "boolean", default: false },
} });
if (values.seconds !== "15" && values.seconds !== "30") throw new Error("--seconds 只支持 15 或 30");
await bench(Number(values.seconds), values.compare);
