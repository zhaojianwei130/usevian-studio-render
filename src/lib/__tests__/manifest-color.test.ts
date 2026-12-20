// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { streamColor } from "../../executor/color.ts";
import { probe } from "../../jobs/probe.ts";
import { ffmpegBin, ffprobeBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);
const signal = new AbortController().signal;
const size = { width: 320, height: 180 };
const bt709 = { primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "tv" };
let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "清单色彩-")); });
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function make(id: string, source: string, ...args: string[]) {
  const file = join(dir, id + ".mp4");
  await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", source, "-c:v", "libx264", "-crf", "0", ...args, file]);
  return file;
}

async function render(assetPaths: Record<string, string>) {
  const m = fixture(320, 320);
  m.assets = {};
  m.scenes = Object.keys(assetPaths).map(id => {
    m.assets[id] = id === "p3" ? { ...size, type: "image" } : { ...size, type: "video", duration_ms: 1000 };
    return scene(id, 200, 0, { fit: id === "missing" ? "blur_fill" : id === "full" ? "contain" : "cover" });
  });
  m.extras.cover_at_ms = 0;
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(m));
  return composeExecutor.run({ manifestPath, assetPaths, outputDir: join(dir, "out"), signal, onProgress() {} });
}

// 由成片标签选择矩阵与范围，解码时不覆盖它们。
async function samples(video: string, y = 160) {
  const { stdout } = await run(ffmpegBin(), [
    "-v", "error", "-i", video, "-vf", `crop=2:2:160:${y},scale=flags=accurate_rnd+full_chroma_int`,
    "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
  ], { encoding: "buffer" });
  return (frame: number) => [...stdout.subarray(frame * 12, frame * 12 + 3)];
}

function near(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(3);
  expected.forEach((v, i) => expect(Math.abs(actual[i]! - v), `${actual} 与 ${expected}`).toBeLessThanOrEqual(3));
}

it("不同矩阵、范围和 P3 图片并行拼接后保留原色，容器与裸码流均标明 709 限幅", async () => {
  // 先生成 RGB 再按指定矩阵编码。lavfi 直接输出 YUV 会按 601 生成色块。
  const rgb = (hex: string) => `color=0x${hex}:s=320x180:r=30:d=1,format=rgb24`;
  const encode = (matrix: string, range = "tv") =>
    `scale=out_color_matrix=${matrix}:out_range=${range},format=yuv420p`;
  const missing = await make("missing", rgb("20df50"), "-vf",
    encode("bt709") + ",setparams=colorspace=unknown:range=unknown");
  expect(await probe(missing, signal)).toMatchObject({
    color: { primaries: null, transfer: null, matrix: null, range: null }, hdr: false,
  });
  const pal = await make("pal", rgb("e04060"), "-vf", encode("bt601"), "-colorspace", "bt470bg", "-color_range", "tv");
  const hd = await make("hd", rgb("3050e0"), "-vf",
    encode("bt709") + ",setparams=color_primaries=bt709:color_trc=bt709", "-colorspace", "bt709",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv");
  const full = await make("full", rgb("202020"), "-vf", encode("bt709", "pc"), "-colorspace", "bt709", "-color_range", "pc");
  expect((await probe(pal, signal)).color?.matrix).toBe("bt470bg");
  expect((await probe(hd, signal)).color).toEqual(bt709);
  expect((await probe(full, signal)).color?.range).toBe("pc");
  const p3 = join(dir, "p3.png");
  await sharp({ create: { ...size, channels: 3, background: "#f05020" } }).withIccProfile("p3").png().toFile(p3);
  expect((await sharp(p3).metadata()).hasProfile).toBe(true);
  vi.stubEnv("COMPOSE_CONCURRENCY", "4");
  try {
    const { video, cover } = await render({ missing, pal, hd, full, p3 });
    const raw = join(dir, "video.h264");
    await run(ffmpegBin(), ["-v", "error", "-i", video, "-c:v", "copy", "-an", "-bsf:v", "h264_mp4toannexb", raw]);
    for (const path of [video, raw]) {
      const { stdout } = await run(ffprobeBin(), ["-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=pix_fmt,color_space,color_range,color_primaries,color_transfer", "-of", "json", path]);
      expect(JSON.parse(stdout).streams[0]).toMatchObject({
        pix_fmt: "yuv420p", color_space: "bt709", color_range: "tv", color_transfer: "bt709", color_primaries: "bt709",
      });
    }
    // 独立核对 MP4 colr 的三个 16 位枚举和全范围位，防止探测器仅从 VUI 得到标签。
    expect((await readFile(video)).includes(Buffer.from("colrnclx\x00\x01\x00\x01\x00\x01\x00"))).toBe(true);
    expect(await probe(video, signal)).toMatchObject({ color: bt709, hdr: false });
    const pixel = await samples(video);
    near(pixel(2), [32, 223, 80]);
    near((await samples(video, 24))(2), [26, 178, 64]);
    near(pixel(8), [224, 64, 96]);
    near(pixel(14), [48, 80, 224]);
    near(pixel(20), [32, 32, 32]);
    near(pixel(26), [240, 80, 32]);
    expect(await sharp(cover!).metadata()).toMatchObject({ format: "jpeg", space: "srgb", hasProfile: true });
    near([...await sharp(cover!).extract({ top: 160, left: 160, width: 1, height: 1 }).raw().toBuffer()], [32, 223, 80]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["smpte2084", "arib-std-b67"])("探测 %s，映射后中灰与高光仍可分辨，缺滤镜时明确拒绝", async transfer => {
  const input = await make(transfer,
    "color=gray:s=320x180:r=30:d=1,drawbox=color=0xb0b0b0:t=fill:enable='gte(n,3)'",
    "-vf", `setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=${transfer}:range=tv`,
    "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", transfer, "-color_range", "tv");
  expect(await probe(input, signal)).toMatchObject({
    color: { primaries: "bt2020", transfer, matrix: "bt2020nc", range: "tv" }, hdr: true,
  });
  const { stdout } = await run(ffmpegBin(), ["-hide_banner", "-filters"]);
  if (!stdout.includes(" zscale ") || !stdout.includes(" tonemap ")) {
    await expect(render({ input })).rejects.toMatchObject({ code: "unsupported_feature", path: "scenes[0].layers[0].asset" });
    return;
  }
  const { video } = await render({ input });
  expect(await probe(video, signal)).toMatchObject({ color: bt709, hdr: false });
  const pixel = await samples(video);
  const mid = pixel(1)[1]!, bright = pixel(4)[1]!;
  expect(mid).toBeGreaterThan(30);
  expect(bright).toBeGreaterThan(mid + 10);
  expect(bright).toBeLessThan(250);
  expect(Math.abs(mid - 128) + Math.abs(bright - 176)).toBeGreaterThan(10);
});

it("无视频流与视频标签未知在回调中可区分", async () => {
  expect(streamColor({ color_space: "unknown", color_range: "pc" })).toEqual({
    color: { primaries: null, transfer: null, matrix: null, range: "pc" }, hdr: false,
  });
  const audio = join(dir, "sound.wav");
  await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "sine=duration=0.2", audio]);
  expect(await probe(audio, signal)).toMatchObject({ color: null, hdr: false });
});

it("线性传输的四分之一亮度应按 sRGB 曲线转换，不能仅改成片标签", async () => {
  const linear = await make("linear", "color=0x404040:s=320x180:r=30:d=1,format=rgb24",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_trc=linear:color_primaries=bt709");
  expect((await probe(linear, signal)).color?.transfer).toBe("linear");
  const { video } = await render({ linear });
  // 255 × (1.055 × (64/255)^(1/2.4) − 0.055) ≈ 137。
  near((await samples(video))(2), [137, 137, 137]);
});
