// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { composeExecutor } from "../../executor/index.ts";
import { renderStill } from "../../executor/still.ts";
import type { Job } from "../../executor/types.ts";
import { ffmpegBin } from "../ffmpeg-path.ts";
import * as pngText from "../png-text.ts";
import { scene } from "./manifest-fixtures.ts";
import { stillAssets, stillManifest } from "./still-fixtures.ts";

let dir: string;
let job: Job;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "静态图 & "));
  job = {
    assetPaths: await stillAssets(dir), manifestPath: join(dir, "manifest.json"),
    outputDir: join(dir, "out"), signal: new AbortController().signal, onProgress() {},
  };
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

it("首帧与成片解码对齐，画布为无透明通道的 sRGB，逐块核对 CRC 和唯一的原文", async () => {
  const manifest = stillManifest();
  await writeFile(job.manifestPath, JSON.stringify(manifest));
  const result = await renderStill(job, 0);
  const png = await readFile(result.image);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const types = [];
  let pos = 8;
  while (pos < png.length) {
    const end = pos + 8 + png.readUInt32BE(pos);
    const type = png.toString("latin1", pos + 4, pos + 8);
    types.push(type);
    expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(pos + 4, end)));
    const data = png.subarray(pos + 8, end);
    if (type === "IHDR") {
      expect([data.readUInt32BE(0), data.readUInt32BE(4), data[8], data[9]]).toEqual([320, 180, 8, 2]);
    }
    if (type === "sRGB") expect([...data]).toEqual([0]);
    if (type === "iTXt") {
      expect(data.subarray(0, 9).toString("hex")).toBe("414947430000000000");
      expect(data.toString("utf8", 9)).toBe(result.comment);
      expect(JSON.parse(result.comment)).toEqual(manifest.aigc.metadata);
    }
    pos = end + 4;
  }
  expect(pos).toBe(png.length);
  expect(types.join(" ")).toMatch(/^IHDR sRGB (IDAT )+iTXt IEND$/);
  const pixels = await sharp(png).raw().toBuffer();
  const white = (x: number) => pixels[(20 * 320 + x) * 3 + 1]!;
  expect(white(20)).toBeGreaterThan(240);
  expect(white(180)).toBeGreaterThan(240);
  expect(white(100)).toBeLessThan(10);
  const { video } = await composeExecutor.run(job);
  const { stdout } = await promisify(execFile)(ffmpegBin(), [
    "-v", "error", "-i", video, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer" });
  expect(stdout.length).toBe(pixels.length);
  let error = 0;
  for (let i = 0; i < pixels.length; i++) error += (pixels[i]! - stdout[i]!) ** 2;
  const psnr = 10 * Math.log10(255 ** 2 * pixels.length / error);
  console.log("静态图与成片首帧 PSNR", psnr, "dB");
  expect(psnr).toBeGreaterThanOrEqual(40);
});

it("按全局帧号切换贴片，音轨不要求下载，最后一毫秒仍可见", async () => {
  const manifest = stillManifest();
  manifest.audio.voice.push({ asset: "tone", start_ms: 0, gain_db: 0 });
  await writeFile(job.manifestPath, JSON.stringify(manifest));
  async function green(ms: number) {
    const { image } = await renderStill(job, ms);
    const pixels = await sharp(image).raw().toBuffer();
    return pixels[(110 * 320 + 20) * 3 + 1]!;
  }
  expect(await green(499)).toBeLessThan(10);
  expect(await green(500)).toBeGreaterThan(240);
  expect(await green(999)).toBeGreaterThan(240);
});

it("多场和到达或超过总时长都拒绝合成", async () => {
  const manifest = stillManifest();
  await writeFile(job.manifestPath, JSON.stringify(manifest));
  for (const ms of [1000, 1001]) await expect(renderStill(job, ms)).rejects.toMatchObject({ code: "invalid_manifest" });
  manifest.scenes.push(scene("blue", 1000));
  await writeFile(job.manifestPath, JSON.stringify(manifest));
  await expect(renderStill(job, 0)).rejects.toMatchObject({ code: "invalid_manifest" });
});

it("输出丢失 AIGC 时不能用清单补回原文", async () => {
  await writeFile(job.manifestPath, JSON.stringify(stillManifest()));
  const writer = vi.spyOn(pngText, "writeAigc").mockImplementationOnce(png => Buffer.from(png));
  try {
    await expect(renderStill(job, 0)).rejects.toMatchObject({ code: "compose_failed" });
    expect(writer).toHaveBeenCalledOnce();
  } finally {
    writer.mockRestore();
  }
});

it("清单允许空元数据，但静态图不能交付缺少隐式标识的文件", async () => {
  const manifest = stillManifest();
  manifest.aigc.metadata = null;
  await writeFile(job.manifestPath, JSON.stringify(manifest));
  await expect(renderStill(job, 0)).rejects.toMatchObject({ code: "compose_failed" });
});

it("读回保留编码端的 JSON 空白，不能从清单重新序列化", async () => {
  const manifest = stillManifest();
  await writeFile(job.manifestPath, JSON.stringify(manifest));
  const write = pngText.writeAigc;
  const writer = vi.spyOn(pngText, "writeAigc").mockImplementationOnce((png, json) => write(png, json + "\n"));
  try {
    const result = await renderStill(job, 0);
    expect(result.comment).toBe(JSON.stringify(manifest.aigc.metadata) + "\n");
    expect(result.comment).toBe(pngText.readAigc(await readFile(result.image)));
  } finally {
    writer.mockRestore();
  }
});
