// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { load } from "../../executor/local.ts";
import { masks } from "../../executor/masks.ts";
import { validateComposition } from "../../executor/layers.ts";
import type { Manifest, Scene } from "../../manifest/schema.ts";
import { validateManifest } from "../../manifest/validate.ts";
import { ffmpegBin, ffprobeBin } from "../ffmpeg-path.ts";
import { fixture, full, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);
const pip = { x: 0.6, y: 0.65, w: 0.35, h: 0.3 };
type Avatar = Extract<Scene["layers"][number], { kind: "avatar" }>;
function avatar(overrides: Partial<Avatar> = {}): Avatar {
  return { kind: "avatar", asset: "blue", rect: pip, fit: "cover", mask: "circle", chroma: null,
    in_ms: 0, out_ms: 1000, volume_db: null, ...overrides };
}

let dir: string;
const paths: Record<string, string> = {};
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "图层-"));
  paths.red = join(dir, "red.png");
  paths.blue = join(dir, "blue.mp4");
  paths.silent = join(dir, "silent.mp4");
  const tags = ["-c:v", "libx264", "-colorspace", "smpte170m", "-color_primaries", "smpte170m", "-color_trc", "smpte170m"];
  // 合并素材生成，避免高负载时多次启动进程耗尽准备阶段的时间。
  await run(ffmpegBin(), ["-v", "error",
    "-f", "lavfi", "-i", "color=red:s=320x180:d=0.04",
    "-f", "lavfi", "-i", "color=blue:s=320x180:r=30:d=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=48000",
    "-f", "lavfi", "-i", "color=blue:s=320x180:r=10:d=1,drawbox=color=white:t=fill:enable='eq(n,2)'",
    "-map", "0:v", "-frames:v", "1", paths.red,
    "-map", "1:v", "-map", "2:a", ...tags, "-c:a", "aac", paths.blue,
    "-map", "3:v", ...tags, paths.silent]);
  paths.mark = join(dir, "mark.svg");
  await writeFile(paths.mark, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="white"/></svg>');
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function render(m: Manifest) {
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(m));
  const { video } = await composeExecutor.run({
    manifestPath, assetPaths: paths, outputDir: join(dir, "out"), signal: new AbortController().signal, onProgress() {},
  });
  const { width, height } = m.canvas;
  const size = width * height * 3;
  let frames: Buffer | undefined;
  async function frame(k: number) {
    frames ??= (await run(ffmpegBin(), ["-v", "error", "-i", video, "-vf", "scale=in_color_matrix=bt709:in_range=tv",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 })).stdout;
    const data = frames.subarray(k * size, (k + 1) * size);
    expect(data.length).toBe(size);
    return (x: number, y: number) => {
      const start = (y * width + x) * 3;
      return [...data.subarray(start, start + 3)];
    };
  }
  return { video, frame };
}

const red = [255, 0, 0], blue = [0, 0, 255], white = [255, 255, 255];
function near(actual: number[], expected: number[]) {
  expected.forEach((v, i) => expect(Math.abs(actual[i]! - v), String(actual)).toBeLessThanOrEqual(8));
}

it("多图层预检与执行器加载得到相同的时间轴和首次引用路径", async () => {
  const m = fixture();
  m.scenes[0]!.layers.push(avatar({ asset: "silent" }));
  m.scenes[0]!.captions.push({ svg: "mark", start_ms: 0, end_ms: 600, rect: full });
  m.scenes[1]!.layers.push(avatar({ asset: "silent" }));
  const manifestPath = join(dir, "plan.json");
  await writeFile(manifestPath, JSON.stringify(m));
  const plan = validateManifest(m);
  const loaded = await load({
    manifestPath, assetPaths: paths, outputDir: join(dir, "out"), signal: new AbortController().signal, onProgress() {},
  });
  expect(plan.timing.starts_ms).toEqual([0, 600]);
  expect([...plan.references]).toEqual([
    ["red", "scenes[0].layers[0].asset"],
    ["silent", "scenes[0].layers[1].asset"],
    ["mark", "scenes[0].captions[0].svg"],
    ["blue", "scenes[1].layers[0].asset"],
  ]);
  expect(loaded.timing).toEqual(plan.timing);
  expect([...loaded.references]).toEqual([...plan.references]);
});

it("画中画按边取整，椭圆外透出红色底图，四个极点误差不超过一个像素", async () => {
  const m = fixture(642, 482);
  const s = scene("red", 300);
  s.layers.push(avatar());
  m.scenes = [s];
  const pixel = await (await render(m)).frame(8);
  // 左右边界为 385 和 610，上下边界为 313 和 458。色度抽样会平滑边缘。
  near(pixel(497, 385), blue);
  near(pixel(398, 325), red);
  near(pixel(596, 445), red);
  const isBlue = (p: number[]) => p[2]! > p[0]!;
  const xs = Array.from({ length: 642 }, (_, x) => x).filter(x => isBlue(pixel(x, 385)));
  const ys = Array.from({ length: 482 }, (_, y) => y).filter(y => isBlue(pixel(497, y)));
  [xs[0], xs.at(-1), ys[0], ys.at(-1)].forEach((v, i) =>
    expect(Math.abs(v! - [385, 609, 313, 457][i]!)).toBeLessThanOrEqual(1));
});

it("圆角半径按短边的 8% 取整，四角对称透明，遮罩轮廓保留部分覆盖的像素", async () => {
  const m = fixture(640, 480);
  const s = scene("red", 200);
  const rect = { x: 0.125, y: 0.125, w: 0.75, h: 0.75 };
  s.layers.push(avatar({ mask: "rounded", rect }));
  m.scenes = [s];
  const pixel = await (await render(m)).frame(0);
  for (const x of [80, 559]) for (const y of [60, 419]) {
    const corner = (d: number) => pixel(x + (x === 80 ? d : -d), y + (y === 60 ? d : -d));
    near(corner(3), red);
    near(corner(14), blue);
  }
  const file = masks(dir);
  for (const shape of ["rounded", "circle"] as const) {
    const alpha = await sharp(await file(shape, 480, 360)).greyscale().raw().toBuffer();
    expect(alpha.some(a => a > 0 && a < 255)).toBe(true);
    if (shape === "rounded") {
      // 半径 29 的圆弧在对角线距角点 8.49 像素处穿过第 9 格。
      expect(alpha[8 * 481]).toBeGreaterThan(0);
      expect(alpha[8 * 481]).toBeLessThan(255);
      expect(alpha[7 * 481]).toBe(0);
      expect(alpha[9 * 481]).toBe(255);
    }
  }
});

it("上下分屏无缝相接，未覆盖处保留背景，包含模式和运镜都限制在矩形内", async () => {
  const m = fixture(320, 240);
  const s = scene("red", 300, 0, { rect: { ...full, h: 0.5 } });
  s.layers.push(...scene("blue", 300, 0, { rect: { ...full, y: 0.5, h: 0.5 } }).layers);
  const t = scene("red", 300, 0, { rect: { ...full, w: 0.75 }, motion: {
    from: { scale: 1, cx: 0.5, cy: 0.5 }, to: { scale: 2, cx: 0.6, cy: 0.4 }, easing: "linear",
  } });
  t.layers.push(avatar({ fit: "contain", rect: { ...full, w: 0.75 } }));
  m.scenes = [s, t];
  const { frame } = await render(m);
  const a = await frame(0);
  near(a(160, 119), red);
  near(a(160, 120), blue);
  const b = await frame(17);
  near(b(120, 12), red);
  near(b(120, 120), blue);
  near(b(270, 120), [0, 128, 0]);
});

it("同场景不同帧率的视频独立取帧，数字人按裁剪定格，字幕和贴片在上方，整幅场景淡化", async () => {
  const m = fixture(320, 240);
  const a = scene("blue", 600);
  a.layers.push(avatar({ asset: "silent", mask: "none", in_ms: 100, out_ms: 300, rect: { ...full, w: 0.5 } }));
  const mark = { svg: "mark", start_ms: 0, end_ms: 600, rect: { ...full, w: 0.2, h: 0.2 } };
  a.captions.push(mark);
  a.overlays.push({ ...mark, rect: { ...mark.rect, x: 0.8 }, enter: "none" });
  const b = scene("red", 600, 200);
  b.layers.push(avatar({ mask: "none", rect: { ...full, x: 0.5, w: 0.5 } }));
  m.scenes = [a, b];
  const { frame } = await render(m);
  near((await frame(0))(80, 120), blue);
  near((await frame(3))(80, 120), white);
  const mid = await frame(15);
  near(mid(80, 120), [255, 128, 128]);
  near(mid(240, 120), blue);
  near(mid(32, 24), [255, 128, 128]);
  near(mid(288, 24), [128, 128, 255]);
});

it("440 Hz 数字人原声按增益与底层相加，转场交叉，定格后静音且成片采样数准确", async () => {
  const m = fixture(320, 240);
  const a = scene("blue", 1000, 0, { volume_db: 0 });
  a.layers.push(avatar({ volume_db: 0 }));
  const b = scene("red", 1000, 400);
  b.layers.push(avatar({ volume_db: -6, in_ms: 200, out_ms: 850 }));
  m.scenes = [a, b];
  const { video } = await render(m);
  const probe = await run(ffprobeBin(), ["-v", "error", "-select_streams", "a:0", "-show_entries",
    "stream=sample_rate,time_base,duration_ts", "-of", "json", video]);
  expect(JSON.parse(probe.stdout).streams[0]).toMatchObject({ sample_rate: "48000", time_base: "1/48000", duration_ts: 76800 });
  const { stdout, stderr } = await run(ffmpegBin(), ["-hide_banner", "-i", video, "-vn", "-af", "ebur128=peak=true",
    "-ac", "1", "-f", "f32le", "pipe:1"], { encoding: "buffer" });
  const pcm = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.length / 4);
  function amplitude(ms: number) {
    let sin = 0, cos = 0;
    for (let i = 0; i < 4800; i++) {
      const phase = 2 * Math.PI * 440 * i / 48000;
      const v = pcm[ms * 48 + i]!;
      sin += v * Math.sin(phase);
      cos += v * Math.cos(phase);
    }
    return Math.hypot(sin, cos) / 2400;
  }
  const level = amplitude(200);
  expect(level).toBeGreaterThan(0.1);
  const ratio = 10 ** (-6 / 20) / 2;
  expect(Math.abs(amplitude(750) / level - (1 + ratio) / 2)).toBeLessThan(0.04);
  expect(Math.abs(amplitude(1050) / level - ratio)).toBeLessThan(0.03);
  expect(amplitude(1400)).toBeLessThan(0.001);
  const report = stderr.toString();
  expect(Math.abs(Number(report.match(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/)?.[1]) + 16)).toBeLessThan(1);
  expect(Number(report.match(/True peak:\s+Peak:\s+(-?[\d.]+) dBFS/)?.[1])).toBeLessThanOrEqual(-1.5);
});

it("非空色键明确拒绝，原清单的语义错误和后续场景的未支持转场也不能漏检", async () => {
  const m = fixture(320, 240);
  const layer = avatar({ chroma: { color: "#00ff00", similarity: 0.3, blend: 0.1 } });
  m.scenes[0]!.layers.push(layer);
  await expect(render(m)).rejects.toMatchObject({ code: "unsupported_feature", path: "scenes[0].layers[1].chroma" });
  layer.out_ms++;
  expect(() => validateComposition(m)).toThrow("invalid_trim @ scenes[0].layers[1]");
  layer.out_ms--;
  layer.chroma = null;
  m.scenes[1]!.transition_in.type = "wipe";
  expect(() => validateComposition(m)).toThrow("unsupported_feature @ scenes[1].transition_in.type");
});
