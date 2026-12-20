import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { composeExecutor } from "../executor/index.ts";
import { ffmpeg, probe, quiet } from "../executor/local.ts";
import type { Manifest, Scene } from "../manifest/schema.ts";

const run = promisify(execFile);

async function fixture(dir: string) {
  const assetPaths: Record<string, string> = {};
  const assets: Manifest["assets"] = {};
  async function make(id: string, ext: string, source: string, ...args: string[]) {
    const file = assetPaths[id] = join(dir, id + ext);
    await run(ffmpeg(), [...quiet, "-f", "lavfi", "-i", source, ...args, file]);
  }
  assets.photo = { type: "image", width: 1080, height: 1920 };
  await make("photo", ".png", "testsrc2=s=1080x1920", "-frames:v", "1");
  for (const [id, width, height] of [["wide", 1280, 720], ["tall", 720, 1280]] as const) {
    assets[id] = { type: "video", width, height, duration_ms: 6000 };
    await make(id, ".mp4", `testsrc2=s=${width}x${height}:r=30:d=6`, "-c:v", "libx264", "-preset", "veryfast");
  }
  for (const [id, frequency] of [["voice", 600], ["music", 300]] as const) {
    assets[id] = { type: "audio", duration_ms: 4000 };
    await make(id, ".wav", `sine=frequency=${frequency}:duration=4:sample_rate=48000`);
  }
  // 只用轮廓模拟已排版的文字，避免基准依赖本机字体。
  for (const [i, id] of ["line0", "line1", "line2", "pop", "badge"].entries()) {
    assets[id] = { type: "svg", width: 480, height: 80 };
    const path = assetPaths[id] = join(dir, id + ".svg");
    await writeFile(path, `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="80">
      <rect width="480" height="80" fill="#302050" opacity=".75"/>
      <path fill="#fff" d="M20 60L40 20H50L70 60H58L45 32L32 60ZM80 20H92V60H80Z
        M110 24h${200 + i * 25}v12H110ZM110 44h180v12H110Z"/></svg>`);
  }
  const scenes = ["photo", "wide", "tall", "photo", "wide", "tall"].map((asset, i): Scene => ({
    id: `scene${i}`, duration_ms: i ? 5400 : 5000,
    transition_in: { type: i ? "fade" : "none", duration_ms: i ? 400 : 0 },
    layers: [{
      kind: "media", asset, fit: asset === "wide" ? "blur_fill" : "cover",
      rect: { x: 0, y: 0, w: 1, h: 1 }, in_ms: 0, out_ms: 6000, speed: 1, volume_db: null,
      motion: asset === "photo" ? {
        from: { scale: 1, cx: 0.5, cy: 0.5 }, to: { scale: 1.2, cx: 0.45, cy: 0.55 },
        easing: "ease_in_out_cubic",
      } : null,
    }],
    captions: [0, 1, 2].map(j => ({
      svg: `line${j}`, start_ms: j * 1600 + 51, end_ms: j * 1600 + 1600,
      rect: { x: 0.1, y: 0.78, w: 0.8, h: 0.1 },
    })),
    overlays: [{ svg: "pop", enter: "pop", start_ms: 823, end_ms: 4200,
      rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.1 } }],
  }));
  const manifest: Manifest = {
    version: 1, id: "bench", assets, scenes,
    canvas: { width: 1080, height: 1920, fps: 30, background: "#000000" },
    audio: {
      voice: scenes.map((_, i) => ({ asset: "voice", start_ms: i * 5000 + 500, gain_db: -3 })),
      music: [{ asset: "music", start_ms: 0, gain_db: -8, loop: true, fade_out_ms: 500, duck_db: -12 }],
      sfx: [],
    },
    aigc: {
      visible: { svg: "badge", start_ms: 0, end_ms: 30000, rect: { x: 0.75, y: 0.02, w: 0.23, h: 0.05 } },
      metadata: { provider: "Usevian", content_id: "bench", label: "AIGC" },
    },
    output: { loudness_lufs: -16, audio_sample_rate: 48000, video: { codec: "h264", crf: 18 } },
    extras: { cover_at_ms: null, srt: false, jianying: false },
  };
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { assetPaths, manifestPath };
}

async function bench() {
  const dir = await mkdtemp(join(tmpdir(), "manifest-bench-"));
  try {
    const input = await fixture(dir);
    const signal = new AbortController().signal;
    const stagesMs = { decode: 0, compose: 0, encode: 0, mix: 0, cover: 0 };
    const start = performance.now();
    const { video } = await composeExecutor.run({
      ...input, outputDir: join(dir, "out"), signal, onProgress() {},
      onTiming(stage, ms) { stagesMs[stage] += ms; },
    });
    const elapsedMs = Math.round(performance.now() - start);
    const ffprobe = await probe(video, [
      "-show_entries", "stream=codec_name,width,height,r_frame_rate,nb_frames,sample_rate,time_base,duration_ts,duration:format=duration,size:format_tags=comment",
    ], signal);
    console.log(JSON.stringify({
      elapsedMs, concurrency: Number(process.env.COMPOSE_CONCURRENCY ?? cpus().length),
      preset: process.env.X264_PRESET || "veryfast", crf: 18,
      stagesMs: Object.fromEntries(Object.entries(stagesMs).map(([k, v]) => [k, v > 0 ? Math.round(v) : "未测"])),
      ffprobe, nodeMaxRssKiB: process.resourceUsage().maxRSS, ffmpegMaxRssKiB: "未测", cpus: cpus().length,
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

bench().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
