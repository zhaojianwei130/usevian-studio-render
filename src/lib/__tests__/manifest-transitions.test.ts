// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mixAudio } from "../../executor/audio.ts";
import { composeExecutor } from "../../executor/index.ts";
import { validateManifest } from "../../manifest/validate.ts";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);
const types = ["slide_left", "slide_up", "wipe", "zoom"] as const;
const width = 320, height = 180, size = width * height * 3;
let dir: string;
const paths: Record<string, string> = {};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "转场-"));
  paths.dark = join(dir, "dark.png");
  paths.light = join(dir, "light.png");
  paths.box = join(dir, "box.png");
  paths.blue = join(dir, "sound.mov");
  await run(ffmpegBin(), ["-v", "error",
    "-f", "lavfi", "-i", "color=black:s=320x180:d=0.04",
    "-f", "lavfi", "-i", "color=white:s=320x180:d=0.04",
    "-f", "lavfi", "-i", "color=black:s=320x180:d=0.04,drawbox=40:30:200:100:white:fill",
    "-f", "lavfi", "-i", "color=blue:s=320x180:r=30:d=1",
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=48000:duration=1",
    "-map", "0:v", "-frames:v", "1", paths.dark,
    "-map", "1:v", "-frames:v", "1", paths.light,
    "-map", "2:v", "-frames:v", "1", paths.box,
    "-map", "3:v", "-map", "4:a", "-c:v", "libx264", "-c:a", "pcm_s16le", paths.blue]);
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

function plan(delay: number, marked: boolean) {
  const m = fixture(width, height);
  m.output.video.crf = 15;
  for (const id of ["dark", "light", "box"]) m.assets[id] = { type: "image", width, height };
  // 中间三个场景没有独占帧，四个转场首尾相接。最后一段由纯黑进入带标记的 B。
  const bright = marked ? "box" : "light";
  m.scenes = [scene(bright, 400 + delay), ...types.map((type, i) => {
    const s = scene(i % 2 ? bright : "dark", 400, 200);
    s.transition_in.type = type;
    return s;
  })];
  return m;
}

async function render(delay: number, marked: boolean, limit: string) {
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(plan(delay, marked)));
  vi.stubEnv("COMPOSE_CONCURRENCY", limit);
  try {
    const { video } = await composeExecutor.run({
      manifestPath, assetPaths: paths, outputDir: join(dir, limit),
      signal: new AbortController().signal, onProgress() {},
    });
    const { stdout } = await run(ffmpegBin(), ["-v", "error", "-i", video, "-fps_mode", "passthrough",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: size * 40 });
    expect(stdout.length).toBe(size * Math.ceil((1200 + delay) * 30 / 1000));
    return stdout;
  } finally {
    vi.unstubAllEnvs();
  }
}

const round = (v: number) => Math.floor(v + 0.5 + 1e-9);

it.each([0, 15])("起点偏移 %i 毫秒时逐像素检查四种转场的每一帧和相接边界", async delay => {
  const frames = await render(delay, false, "4");
  for (const [i, type] of types.entries()) {
    const start = 200 * (i + 1) + delay;
    const first = Math.ceil(start * 30 / 1000);
    const a = i % 2 ? 0 : 255, b = 255 - a;
    for (let k = first; k < first + 6; k++) {
      const p = (k * 1000 - start * 30) / 6000;
      let error = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const incoming = type === "slide_left" ? x >= round((1 - p) * width)
            : type === "slide_up" ? y >= round((1 - p) * height)
            : x < p * width;
          const expected = type === "zoom" ? a * (1 - p) + b * p : incoming ? b : a;
          const pixel = k * size + (y * width + x) * 3;
          for (let c = 0; c < 3; c++) error = Math.max(error, Math.abs(frames[pixel + c]! - expected));
        }
      }
      expect(error, `${type} 第 ${k} 帧`).toBeLessThanOrEqual(8);
    }
  }
});

it("并发 1 和 4 逐帧一致，白块随场景滑动、原位擦除并绕画布中心缩放", async () => {
  const serial = await render(15, true, "1");
  const parallel = await render(15, true, "4");
  for (let k = 0; k < 37; k++) {
    const frame = serial.subarray(k * size, (k + 1) * size);
    expect(frame.equals(parallel.subarray(k * size, (k + 1) * size)), `第 ${k} 帧`).toBe(true);
    if (k < 7 || k >= 31) continue;
    const i = Math.floor((k - 7) / 6);
    const p = (k * 1000 - (215 + 200 * i) * 30) / 6000;
    const type = types[i];
    let left = 40, top = 30, right = 240, bottom = 130;
    if (type === "slide_left") {
      left += round(-p * width);
      right += round(-p * width);
    } else if (type === "slide_up") {
      top += round((1 - p) * height);
      bottom += round((1 - p) * height);
    } else if (type === "wipe") {
      left = Math.max(left, Math.ceil(p * width));
    } else {
      const scale = 1.2 - 0.2 * p;
      const project = (v: number, center: number) => round(center + (v - center) * scale);
      left = project(left, width / 2);
      right = project(right, width / 2);
      top = project(top, height / 2);
      bottom = project(bottom, height / 2);
    }
    // 用预期亮度的一半检测可见矩形。缩放边缘有重采样，按第 6 节允许一像素误差。
    const level = type === "zoom" ? p * 255 : 255;
    const tolerance = type === "zoom" ? 1 : 0;
    let mismatches = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const distance = Math.min(x - left, right - 1 - x, y - top, bottom - 1 - y);
        const visible = frame[(y * width + x) * 3]! >= level / 2;
        if (visible ? distance < -tolerance : distance >= tolerance) mismatches++;
      }
    }
    expect(mismatches, `${type} 第 ${k} 帧`).toBe(0);
    if (type === "zoom") expect(Math.abs(frame[(90 * width + 160) * 3]! - level)).toBeLessThanOrEqual(8);
  }
});

it("四种转场均按采样位置线性交叉两场原声", async () => {
  const m = plan(0, false);
  for (const [i, s] of m.scenes.entries()) {
    s.layers = scene("blue", 400, 0, { volume_db: i % 2 ? -6 : 0 }).layers;
  }
  const file = join(dir, "mix.pcm");
  await mixAudio({ ...validateManifest(m), paths, signal: new AbortController().signal, onTiming: undefined }, file);
  const pcm = await readFile(file);
  // 500 Hz 每 200 毫秒恰好 100 周期。取第一段独占期的同相位采样作基准，
  // 避免解码到立体声的固定增益影响交叉比例。
  const samples = 200 * 48;
  const low = 10 ** (-6 / 20);
  expect(Math.abs(pcm.readFloatLE(24 * 8))).toBeGreaterThan(0.05);
  for (const [i, type] of types.entries()) {
    const a = i % 2 ? low : 1, b = i % 2 ? 1 : low;
    let error = 0;
    for (let n = 0; n < samples; n++) {
      const p = n / samples;
      const expected = pcm.readFloatLE(n * 8) * (a * (1 - p) + b * p);
      const actual = pcm.readFloatLE(((i + 1) * samples + n) * 8);
      error = Math.max(error, Math.abs(actual - expected));
    }
    expect(error, type).toBeLessThan(0.000001);
  }
});
