// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, expect, it } from "vitest";
import { decodeLayerAudio, duckEnvelope } from "../../executor/audio.ts";
import { timestamps } from "../../executor/decoder.ts";
import { composeExecutor } from "../../executor/index.ts";
import { playback } from "../../executor/layers.ts";
import type { Manifest } from "../../manifest/schema.ts";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { fixture, full, scene } from "./manifest-fixtures.ts";

const run = promisify(execFile);
let dir: string;

beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "executor-hardening-")); });
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

// 下载后的素材没有扩展名，生成时先用扩展名选封装再改名。
async function make(name: string, ext: string, args: string[]) {
  const file = join(dir, name);
  await run(ffmpegBin(), ["-v", "error", "-y", ...args, file + ext]);
  await rename(file + ext, file);
  return file;
}

function firstSound(pcm: Float32Array) {
  return pcm.findIndex(sample => Math.abs(sample) > 1e-4) >> 1;
}

function naiveDuck(count: number, ranges: [number, number][]) {
  const envelope = new Float32Array(count);
  const ramp = 150 * 48;
  for (const [a, b] of ranges) {
    if (b <= a) continue;
    for (let i = Math.max(0, a - ramp); i < Math.min(count, b + ramp); i++) {
      envelope[i] = Math.max(envelope[i]!, Math.min(1, 1 + (i - a) / ramp, 1 + (b - i) / ramp));
    }
  }
  return envelope;
}

it("大量重叠配音的闪避包络只按总时长计算，不长时间阻塞事件循环", () => {
  const count = 180 * 48000;
  const start = performance.now();
  const envelope = duckEnvelope(count, Array.from({ length: 48 }, () => [0, count] as [number, number]));
  expect(performance.now() - start).toBeLessThan(2000);
  expect(envelope[0]).toBe(1);
  expect(envelope[count - 1]).toBe(1);
});

it("密集短配音之间的空隙只计算一次闪避斜坡", () => {
  // 每 2 毫秒有 1 毫秒配音，区间互不相交，但每个空隙都被约 150 个斜坡覆盖。
  const ranges = Array.from({ length: 45_000 }, (_, i): [number, number] => [i * 96, i * 96 + 48]);
  const start = performance.now();
  const envelope = duckEnvelope(90 * 48000, ranges);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(envelope[72]).toBeCloseTo(1 - 24 / 7200, 6);
  expect(envelope[96]).toBe(1);
});

it("合并区间后的包络与逐段取最大值一致", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  for (let round = 0; round < 50; round++) {
    const count = 48000;
    const ranges = Array.from({ length: random(8) }, () => {
      const a = random(count) - 2000;
      return [a, a + random(20000) - 1000] as [number, number];
    });
    expect(duckEnvelope(count, ranges)).toEqual(naiveDuck(count, ranges));
  }
});

it("视频流起始时间戳不为零时，探测区间仍覆盖所需的源帧", async () => {
  const path = await make("offset-ts", ".ts", [
    // 关掉 B 帧：这里只验证时间原点，探测按包时间戳截止时 B 帧重排会让帧数随编码器变化。
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=3", "-c:v", "libx264", "-bf", "0", "-output_ts_offset", "6.4",
  ]);
  const layer = playback(scene("v", 1000).layers[0]!);
  const { times } = await timestamps(path, layer, 1000, new AbortController().signal);
  expect(times[0]).toBeCloseTo(0, 6);
  // 需要 0～999 毫秒的帧，探测多读一秒，10 fps 应拿到约 20 帧。
  expect(times.length).toBeGreaterThanOrEqual(19);
});

it("长 GOP 视频流复制剪切后，负时间戳预滚不占用显示帧探测区间", async () => {
  const source = await make("long-gop", ".mp4", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=6",
    "-c:v", "libx264", "-g", "100", "-sc_threshold", "0", "-bf", "0",
  ]);
  // 从关键帧之后三秒剪入，封装仍保留解码所需的前三秒数据包。
  const path = await make("copy-trim", ".mp4", ["-ss", "3", "-i", source, "-c", "copy"]);
  const layer = playback(scene("v", 1000).layers[0]!);
  const { times } = await timestamps(path, layer, 1000, new AbortController().signal);
  expect(times.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => i * 100));
});

it("原声按视频流起点对齐：音频晚开始时前面补静音", async () => {
  const path = await make("late-audio", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2",
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=f=440:d=2:r=48000",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 48000, 0, 1))!;
  expect(pcm.length).toBe(96000);
  expect(Math.abs(firstSound(pcm) - 24000)).toBeLessThanOrEqual(2);
});

it("原声按视频流起点对齐：音频早开始时裁掉视频起点之前的部分", async () => {
  const path = await make("early-audio", ".mkv", [
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.5[s];sine=f=440:d=2:r=48000[t];[s][t]concat=n=2:v=0:a=1",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 48000, 0, 1))!;
  expect(pcm.length).toBe(96000);
  expect(firstSound(pcm)).toBeGreaterThanOrEqual(0);
  expect(firstSound(pcm)).toBeLessThanOrEqual(2);
});

it("原声对齐：音视频都从非零时间戳开始时不丢开头", async () => {
  const path = await make("both-offset", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2:r=48000",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le", "-output_ts_offset", "2",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 48000, 0, 1))!;
  expect(pcm.length).toBe(96000);
  expect(firstSound(pcm)).toBeGreaterThanOrEqual(0);
  expect(firstSound(pcm)).toBeLessThanOrEqual(2);
});

it("原声对齐：非 48 kHz 音轨按统一后的采样序号对齐", async () => {
  // 视频从 500 毫秒开始，44.1 kHz 音轨前 750 毫秒静音：源时间 250 毫秒处应出声。
  const path = await make("rate-44100", ".mkv", [
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2",
    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo:d=0.75[s];sine=f=440:d=2:r=44100[t];[s][t]concat=n=2:v=0:a=1",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 48000, 0, 1))!;
  expect(pcm.length).toBe(96000);
  expect(Math.abs(firstSound(pcm) - 12000)).toBeLessThanOrEqual(3);
});

// 音轨晚于视频 500 毫秒、自身前 750 毫秒静音：源时间 1250 毫秒处应出声。
const delayedTone = "anullsrc=r=48000:cl=stereo:d=0.75[s];sine=f=440:d=2:r=48000[t];[s][t]concat=n=2:v=0:a=1";

it("原声对齐：MPEG-TS 只取音轨时也按视频流的绝对起点对齐", async () => {
  const path = await make("late-ts", ".ts", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=3", "-itsoffset", "0.5", "-f", "lavfi", "-i", delayedTone,
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "aac",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 96000, 0, 1))!;
  // AAC 编码器延迟会带来几毫秒误差，错位的实现差出约 480 毫秒。
  expect(Math.abs(firstSound(pcm) - 60000)).toBeLessThanOrEqual(240);
});

it("MPEG-TS 拼接后时间戳重置，第二段原声仍接在第一段之后", async () => {
  const segment = (name: string, audio: string) => make(name, ".ts", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2", "-f", "lavfi", "-i", audio,
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "aac",
  ]);
  const first = await segment("ts-silent", "anullsrc=r=48000:cl=mono:d=2");
  const second = await segment("ts-tone", "sine=f=440:d=2:r=48000");
  const path = join(dir, "reset-ts");
  await writeFile(path, Buffer.concat([await readFile(first), await readFile(second)]));
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 4 * 48000, 0, 1))!;
  expect(pcm.length).toBe(4 * 48000 * 2);
  // 两次独立编码会增加少量 AAC 填充，第二段才有声音。
  expect(Math.abs(firstSound(pcm) - 2 * 48000)).toBeLessThan(50 * 48);
  expect(firstSound(pcm.subarray(3 * 48000 * 2))).toBeGreaterThanOrEqual(0);
});

it("原声对齐：另有更早开始的音轨时不裁掉第一条音轨的开头", async () => {
  const path = await make("multi-audio", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=3", "-itsoffset", "0.5", "-f", "lavfi", "-i", delayedTone,
    "-f", "lavfi", "-i", "sine=f=200:d=3:r=48000",
    "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 96000, 0, 1))!;
  expect(Math.abs(firstSound(pcm) - 60000)).toBeLessThanOrEqual(3);
});

it("原声剪掉 1 毫秒时精确移除 48 个采样，不受重采样补偿阈值影响", async () => {
  const path = await make("sample-trim", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.1[s];sine=f=440:d=1:r=48000[t];[s][t]concat=n=2:v=0:a=1",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 24000, 48, 1))!;
  expect(pcm.length).toBe(48000);
  expect(firstSound(pcm)).toBe(4753);
});

it("原声晚于剪入点 1 毫秒时精确补齐 48 个静音采样", async () => {
  const path = await make("sample-delay", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2",
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=f=440:d=1:r=48000",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 24000, 499 * 48, 1))!;
  expect(pcm.length).toBe(48000);
  // 正弦波的第 0 个采样为零。
  expect(firstSound(pcm)).toBe(49);
});

it("音轨早于视频 1 毫秒时也精确裁掉 48 个采样", async () => {
  const path = await make("sample-early", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.1[s];sine=f=440:d=1:r=48000[t];[s][t]concat=n=2:v=0:a=1",
    "-map", "0", "-map", "1", "-c:v", "libx264",
    "-vf", "settb=1/1000,setpts=PTS+1", "-enc_time_base:v", "1:1000", "-fps_mode:v", "passthrough", "-c:a", "pcm_s16le",
  ]);
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 24000, 0, 1))!;
  expect(firstSound(pcm)).toBe(4753);
});

it("原声对齐：从源时间中段取原声时只补区间内缺的静音", async () => {
  const path = join(dir, "late-audio");
  const pcm = (await decodeLayerAudio(path, new AbortController().signal, 48000, 12000, 1))!;
  expect(pcm.length).toBe(96000);
  expect(Math.abs(firstSound(pcm) - 12000)).toBeLessThanOrEqual(2);
});

it("音轨在所需区间之后才开始时不解码，原声留空", async () => {
  const path = await make("far-audio", ".mkv", [
    "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=2", "-itsoffset", "100", "-f", "lavfi", "-i", "sine=f=440:d=1:r=48000",
    "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "pcm_s16le",
  ]);
  expect((await decodeLayerAudio(path, new AbortController().signal, 48000, 0, 1))!.length).toBe(0);
});

it("没有音轨的视频不解码原声", async () => {
  const path = await make("mute", ".mp4", ["-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1", "-c:v", "libx264"]);
  expect(await decodeLayerAudio(path, new AbortController().signal, 48000, 0, 1)).toBeNull();
});

async function compose(m: Manifest, sources: Record<string, string>, needsCover?: boolean) {
  const work = await mkdtemp(join(dir, "job-"));
  // 执行器只接受作业目录里的素材，先复制进来，不放宽生产路径检查。
  await mkdir(join(work, "assets"));
  const assetPaths: Record<string, string> = {};
  for (const [id, source] of Object.entries(sources)) {
    assetPaths[id] = join(work, "assets", id);
    await copyFile(source, assetPaths[id]);
  }
  const manifestPath = join(work, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(m));
  const outputDir = join(work, "out");
  const result = await composeExecutor.run({
    manifestPath, assetPaths, outputDir, signal: new AbortController().signal, onProgress() {}, needsCover,
  });
  return { result, outputDir };
}

function small(): Manifest {
  const m = fixture(320, 180);
  m.scenes = [scene("red", 500)];
  return m;
}

it("作业没有封面地址时真实执行器不生成封面", async () => {
  const red = await make("red", ".png", ["-f", "lavfi", "-i", "color=red:s=320x180", "-frames:v", "1"]);
  const { result, outputDir } = await compose(small(), { red }, false);
  expect(result.cover).toBeNull();
  expect(await readdir(outputDir)).toEqual(["video.mp4"]);
});

it("超过矢量图限额的字幕在整文件读入内存前就拒绝", async () => {
  const red = await make("red2", ".png", ["-f", "lavfi", "-i", "color=red:s=320x180", "-frames:v", "1"]);
  const mark = join(dir, "huge-svg");
  await writeFile(mark, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="white"/>'
    + " ".repeat(9 * 1024 * 1024) + "</svg>");
  const m = small();
  m.scenes[0]!.captions = [{ start_ms: 0, end_ms: 500, svg: "mark", rect: { ...full } }];
  await expect(compose(m, { red, mark })).rejects.toMatchObject({ code: "asset_too_large" });
});

it("位图像素超过上限时按头部尺寸拒绝，不整幅解码", async () => {
  // 有效的 9000×9000 一位灰度 PNG：像素数据压缩后只有几十 KiB，超过上限但不是坏文件。
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(9000, 0);
  ihdr.writeUInt32BE(9000, 4);
  ihdr.set([1, 0, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + Math.ceil(9000 / 8));
  const pixels = deflateSync(Buffer.concat(Array.from({ length: 9000 }, () => row)));
  const red = join(dir, "huge-png");
  await writeFile(red, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0)),
  ]));
  await expect(compose(small(), { red })).rejects.toMatchObject({ code: "asset_too_large" });
});
