import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { probeForCallback } from "../../executor/local.ts";
import { duckEnvelope } from "../../executor/audio.ts";
import type { Manifest } from "../../manifest/schema.ts";
import { ffmpegBin, ffprobeBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);
let dir: string;
const paths: Record<string, string> = {};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "清单 & "));
  async function make(id: string, ext: string, ...args: string[]) {
    const file = join(dir, id);
    await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", ...args, file + ext]);
    await rename(file + ext, file);
    paths[id] = file;
  }
  await make("red", ".png", "color=red:s=320x180", "-frames:v", "1");
  await make("blue", ".mp4", "color=blue:s=320x180:r=30:d=1", "-f", "lavfi", "-i",
    "sine=frequency=300:duration=1", "-c:v", "libx264", "-c:a", "aac",
    // 规范 1.1 §4.3：缺标签按 BT.709 解释。素材实际按 BT.601 编码，补上标签使其含义不变。
    "-colorspace", "smpte170m", "-color_primaries", "smpte170m", "-color_trc", "smpte170m", "-color_range", "tv");
  // 中心色块随源帧变化，既能验证取帧，又能区分定格与从头重复。
  await make("silent", ".mp4", [
    "testsrc2=s=320x180:r=30:d=1",
    "drawbox=100:40:120:100:red:fill",
    "drawbox=100:40:120:100:white:fill:enable='between(n,6,8)'",
    "drawbox=100:40:120:100:blue:fill:enable='between(n,18,20)'",
  ].join(","), "-c:v", "libx264", "-colorspace", "smpte170m", "-color_primaries", "smpte170m", "-color_trc", "smpte170m", "-color_range", "tv");
  await make("tone", ".wav", "sine=frequency=600:duration=0.4:sample_rate=48000");
  paths.mark = join(dir, "mark");
  await writeFile(paths.mark, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="white"/></svg>');
});

afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function execute(m: Manifest, signal = new AbortController().signal) {
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(m));
  const progress: number[] = [];
  const before = performance.now();
  const result = await composeExecutor.run({
    manifestPath, assetPaths: paths, outputDir: join(dir, "out"), signal,
    onProgress: n => progress.push(n),
  });
  const elapsedMs = Math.round(performance.now() - before);
  expect(progress[0]).toBe(0);
  expect(progress.at(-1)).toBe(100);
  expect(progress).toEqual([...progress].sort((a, b) => a - b));
  return { ...result, elapsedMs };
}

async function check(m: Manifest, count: number, report = false) {
  const { video, cover, elapsedMs } = await execute(m);
  const { stdout } = await run(ffprobeBin(), [
    "-v", "error", "-show_entries",
    "stream=codec_name,width,height,r_frame_rate,nb_frames,sample_rate,time_base,duration_ts,duration:format=duration:format_tags=comment",
    "-of", "json", video,
  ]);
  const probe = JSON.parse(stdout);
  if (report) console.log("首份清单", JSON.stringify({ elapsedMs, ...probe }));
  const { width, height } = m.canvas;
  expect(probe.streams[0]).toMatchObject({ width, height, codec_name: "h264", r_frame_rate: "30/1", nb_frames: String(count) });
  expect(probe.streams[1]).toMatchObject({ codec_name: "aac", sample_rate: "48000", time_base: "1/48000", duration_ts: count * 1600 });
  for (const entry of [...probe.streams, probe.format]) {
    expect(Math.abs(Number(entry.duration) - count / 30)).toBeLessThan(0.000001);
  }
  expect(probe.format.tags?.comment).toBe(m.aigc.metadata ? JSON.stringify(m.aigc.metadata) : undefined);
  expect(await sharp(cover!).metadata()).toMatchObject({ format: "jpeg", width, height });
  return { video, cover: cover! };
}

// 只在编码后的成片上取样，避免用合成器内部的时间计算验证自身。
async function pixel(file: string, k: number, x: number, y: number) {
  const { stdout } = await run(ffmpegBin(), [
    "-v", "error", "-i", file, "-vf", `select=eq(n\\,${k}),crop=2:2:${x}:${y}`,
    "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer" });
  expect(stdout.length).toBe(12);
  return [...stdout.subarray(0, 3)];
}

function near(actual: number[], expected: number[]) {
  actual.forEach((c, i) => expect(Math.abs(c - expected[i]!)).toBeLessThanOrEqual(8));
}

it("三场景混音及全局标识，字幕严格左闭右开，转场中点逐通道平均", async () => {
  const m = fixture();
  // 转场位于全局 [700, 900)，字幕位于 [900, 1200)，让字幕首帧恰好离开转场。
  m.scenes = [scene("red", 900), scene("blue", 900, 200)];
  const second = m.scenes[1]!;
  second.layers[0]!.volume_db = -6;
  second.captions.push({ start_ms: 200, end_ms: 500, svg: "mark", rect: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 } });
  second.captions.push({ start_ms: 0, end_ms: 200, svg: "mark", rect: { x: 0.2, y: 0.2, w: 0.1, h: 0.1 } });
  m.scenes.push(scene("silent", 610, 200, { volume_db: 0 }));
  m.audio.voice.push({ asset: "tone", start_ms: 500, gain_db: -3 });
  m.audio.music.push({ asset: "tone", start_ms: 0, gain_db: -8, loop: true, fade_out_ms: 300, duck_db: -12 });
  m.audio.sfx.push({ asset: "tone", start_ms: 1550, gain_db: -5 });
  m.aigc.visible = { start_ms: 0, end_ms: 2010, svg: "mark", rect: { x: 0, y: 0, w: 0.1, h: 0.1 } };
  m.aigc.metadata = { provider: "服务方", content_id: "id1", label: "人工智能生成" };
  m.extras.cover_at_ms = 1000;
  const { video, cover } = await check(m, 61, true);
  expect((await probeForCallback(video, new AbortController().signal)).comment).toBe(JSON.stringify(m.aigc.metadata));
  near(await pixel(video, 27, 540, 960), [255, 255, 255]);
  near(await pixel(video, 36, 540, 960), [0, 0, 255]);
  near(await pixel(video, 24, 540, 960), [128, 0, 128]);
  near(await pixel(video, 24, 270, 480), [255, 128, 128]);
  near(await pixel(video, 24, 54, 96), [255, 255, 255]);
  near(await pixel(cover, 0, 540, 960), [255, 255, 255]);
  const { stderr } = await run(ffmpegBin(), [
    "-hide_banner", "-i", video, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-",
  ]);
  const loudness = stderr.match(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/);
  expect(Math.abs(Number(loudness?.[1]) - m.output.loudness_lufs)).toBeLessThan(1);
});

it("方形画布对横屏视频做模糊填充，前景按三次缓动运镜", async () => {
  const m = fixture(1080, 1080);
  m.scenes = [scene("silent", 430, 0, { fit: "blur_fill", motion: {
    from: { scale: 1, cx: 0.5, cy: 0.5 }, to: { scale: 1.2, cx: 0.4, cy: 0.5 }, easing: "ease_in_out_cubic",
  } })];
  await check(m, 13);
});

it("半速和倍速剪裁后停在最后一帧，非整帧切点不重置时钟", async () => {
  const m = fixture(1080, 1350);
  m.scenes = [
    scene("silent", 510, 0, { speed: 0.5, in_ms: 100, out_ms: 250 }),
    scene("silent", 500, 0, { speed: 2, in_ms: 100, out_ms: 700 }),
  ];
  const { video } = await check(m, 31);
  near(await pixel(video, 0, 540, 676), [255, 0, 0]);
  near(await pixel(video, 15, 540, 676), [255, 255, 255]);
  near(await pixel(video, 16, 540, 676), [255, 0, 0]);
  near(await pixel(video, 30, 540, 676), [0, 0, 255]);
  for (const [a, b] of [[10, 15], [25, 30]] as const) {
    near(await pixel(video, a, 540, 676), await pixel(video, b, 540, 676));
  }
});

it("横屏留出画布背景，四种贴片入场都能到达目标位置", async () => {
  const m = fixture(1920, 1080);
  const s = scene("red", 400, 0, { fit: "contain", motion: {
    from: { scale: 1, cx: 0, cy: 0 }, to: { scale: 1, cx: 0, cy: 0 }, easing: "linear",
  } });
  m.scenes = [s];
  for (const [i, enter] of (["none", "fade", "pop", "slide_up"] as const).entries()) {
    s.overlays.push({ svg: "mark", rect: { x: i / 4, y: 0, w: 0.25, h: 0.5 }, start_ms: 0, end_ms: 390, enter });
  }
  const { video } = await check(m, 12);
  near(await pixel(video, 0, 720, 270), [0, 128, 0]);
  for (const x of [240, 720, 1200, 1680]) near(await pixel(video, 9, x, 270), [255, 255, 255]);
});

it("配音重叠时闪避不叠加，前后各过渡 150 毫秒", () => {
  const samples = duckEnvelope(48000, [[9600, 19200], [14400, 24000]]);
  expect([0, 125, 200, 350, 500, 575, 650].map(ms => samples[ms * 48])).toEqual([0, 0.5, 1, 1, 1, 0.5, 0]);
});

it("中止和无效清单均在合成前返回可识别错误，修正后可执行缩放转场", async () => {
  await expect(execute(fixture(), AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  const m = fixture();
  m.scenes[0]!.transition_in.type = "fade";
  await expect(execute(m)).rejects.toMatchObject({ code: "invalid_manifest", message: expect.stringContaining("first_scene_transition") });
  m.scenes[0]!.transition_in.type = "none";
  m.scenes[1]!.transition_in.type = "zoom";
  await expect(execute(m)).resolves.toMatchObject({ video: join(dir, "out", "video.mp4") });
});
