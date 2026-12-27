import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { probeForCallback } from "../../executor/local.ts";
import { transcode } from "../../executor/transcode.ts";
import { probe } from "../../jobs/probe.ts";
import { parseJob, type TranscodeOptions } from "../../jobs/protocol.ts";
import { ffmpegBin, ffprobeBin } from "../ffmpeg-path.ts";
import { probeRequest } from "./job-fixtures.ts";

const run = promisify(execFile);
const signal = new AbortController().signal;
const options: TranscodeOptions = {
  width: 128, height: 192, fit: "crop", video_max_kbps: 6000, crf: 18, audio_kbps: 128,
};
const url = "https://127.0.0.1/source";
const request = {
  ...probeRequest(url), kind: "transcode", asset_urls: { source: url }, output_urls: { video: url },
  transcode: options,
};

it("转码只接收一份 source，拒绝清单、多余字段和缺少封面时间的上传请求", () => {
  expect(parseJob(request, false)).toMatchObject({ kind: "transcode", transcode: options });
  // 两个上传目标要独立，否则缺少封面时间的反例会提前被地址去重拦截。
  const both = { video: url + "/video", cover: url + "/cover" };
  expect(parseJob({
    ...request, output_urls: both,
    transcode: { ...options, height: 4096, crf: 30, audio_kbps: 320, cover_at_ms: 0, fps: 29.97 },
  }, false)).toMatchObject({ output_urls: both });
  expect(() => parseJob({
    ...request, output_urls: { video: url, cover: url }, transcode: { ...options, cover_at_ms: 0 },
  }, false)).toThrow("output_urls");
  for (const fields of [
    { manifest_url: url }, { extra: 1 }, { asset_urls: {} }, { asset_urls: { other: url } },
    { asset_urls: { source: url, other: url } }, { asset_urls: { source: "http://127.0.0.1" } },
    { output_urls: {} }, { output_urls: { video: url, other: url } }, { output_urls: both },
    { transcode: undefined }, { transcode: null }, { transcode: [] },
  ]) expect(() => parseJob({ ...request, ...fields }, false)).toThrow();
});

it("转码参数不接受未知字段、越界值、奇数尺寸或隐式类型转换", () => {
  for (const key of Object.keys(options)) {
    const partial = Object.fromEntries(Object.entries(options).filter(([name]) => name !== key));
    expect(() => parseJob({ ...request, transcode: partial }, false)).toThrow();
  }
  for (const fields of [
    { extra: true }, { width: 126 }, { width: 4098 }, { width: 129 }, { height: 126 },
    { height: 4098 }, { height: 193 }, { width: "128" }, { fit: "fit" }, { fps: 0 }, { fps: null },
    { trim_ms: 0 }, { trim_ms: 1.5 }, { video_max_kbps: 0 }, { video_max_kbps: 1.1 },
    { video_max_kbps: 1073742 },
    { crf: 17 }, { crf: 31 }, { audio_kbps: 63 }, { audio_kbps: 321 }, { max_bytes: -1 },
    { max_bytes: Number.MAX_SAFE_INTEGER + 1 }, { cover_at_ms: -1 }, { cover_at_ms: 0.5 },
  ]) expect(() => parseJob({ ...request, transcode: { ...options, ...fields } }, false)).toThrow();
});

const comment = '  {"AIGC":"保留 = ; # \\ 路径","id":42}\n';
let root: string;
let movie: string;
let silent: string;
let audio: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "transcode-"));
  movie = join(root, "movie.mp4");
  silent = join(root, "silent.mp4");
  audio = join(root, "audio.wav");
  await run(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=3",
    "-f", "lavfi", "-i", "sine=r=44100:d=3", "-metadata", "comment=" + comment,
    "-metadata", "title=删除标题", "-metadata", "creation_time=2020-01-01T00:00:00Z",
    "-metadata:s:a", "handler_name=原始音轨", "-c:v", "libx264", "-preset", "veryfast",
    "-crf", "14", "-c:a", "aac", movie,
  ]);
  await run(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=240x160:r=24000/1001:d=1",
    "-c:v", "libx264", silent,
  ]);
  await run(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "sine=d=0.2", audio]);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function workdir(input: string) {
  const dir = await mkdtemp(join(root, "job-"));
  await mkdir(join(dir, "assets"));
  await mkdir(join(dir, "out"));
  await copyFile(input, join(dir, "assets", "source"));
  return dir;
}

async function media(path: string) {
  const { stdout } = await run(ffprobeBin(), [
    "-v", "error", "-show_entries",
    "stream=codec_name,profile,width,height,pix_fmt,channels,sample_rate,avg_frame_rate,nb_frames:stream_tags:format_tags",
    "-of", "json", path,
  ]);
  return JSON.parse(stdout);
}

async function pcm(path: string) {
  const { stdout } = await run(ffmpegBin(), [
    "-v", "error", "-i", path, "-vn", "-ac", "1", "-f", "s16le", "pipe:1",
  ], { encoding: "buffer" });
  return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
}

it("三种构图都满足输出尺寸，模糊填充左上角来自画面而黑边为黑色", async () => {
  const corners: Partial<Record<TranscodeOptions["fit"], number>> = {};
  for (const fit of ["crop", "blur_fill", "pad"] as const) {
    const { video, cover } = await transcode(await workdir(silent), { ...options, fit, fps: 30 }, false, signal);
    expect(cover).toBeNull();
    const { streams } = await media(video);
    expect(streams[0]).toMatchObject({
      width: 128, height: 192, codec_name: "h264", profile: "High", pix_fmt: "yuv420p",
      avg_frame_rate: "24000/1001",
    });
    expect(streams[1]).toMatchObject({ codec_name: "aac", channels: 2, sample_rate: "48000" });
    const { stdout } = await run(ffmpegBin(), [
      "-v", "error", "-i", video, "-vf", "format=rgb24,crop=1:1:0:0", "-frames:v", "1",
      "-f", "rawvideo", "pipe:1",
    ], { encoding: "buffer" });
    expect(stdout.length).toBe(3);
    corners[fit] = Math.max(...stdout);
    if (fit === "pad") {
      const samples = await pcm(video);
      expect(samples.length).toBeGreaterThanOrEqual(48000);
      expect(samples.every(s => s === 0)).toBe(true);
    }
  }
  expect(corners.pad).toBeLessThan(5);
  expect(corners.blur_fill).toBeGreaterThan(corners.pad! + 30);
});

it("降帧截短后音频只在末尾淡出，封面取最终成片指定时刻所在帧", async () => {
  const { video, cover } = await transcode(await workdir(movie), {
    ...options, fps: 15, trim_ms: 1220, cover_at_ms: 699,
  }, true, signal);
  const result = await probe(video, signal);
  expect(result.fps).toBe(15);
  expect(Math.abs(result.duration_ms - 1220)).toBeLessThanOrEqual(1000 / 15);
  const samples = await pcm(video);
  const mean = (ms: number) => samples.slice(ms * 48, (ms + 40) * 48)
    .reduce((n, s) => n + Math.abs(s), 0) / (40 * 48);
  expect(mean(850)).toBeGreaterThan(1000);
  expect(mean(1050) / mean(850)).toBeCloseTo(0.5, 1);
  expect(mean(1160)).toBeLessThan(mean(850) * 0.25);
  expect((await media(cover!)).streams[0]).toMatchObject({ codec_name: "mjpeg", width: 128, height: 192 });
  // 699 毫秒在第 10 帧内（从零计数），用逐帧解码独立验证快速定位。
  const expected = join(root, "frame.jpg");
  await run(ffmpegBin(), [
    "-v", "error", "-i", video, "-vf", "select=eq(n\\,10)", "-frames:v", "1", "-q:v", "2", expected,
  ]);
  expect(await readFile(cover!)).toEqual(await readFile(expected));
});

it("短于一帧时保留首帧，超出截取范围的封面仍可读取", async () => {
  const { video, cover } = await transcode(await workdir(silent), {
    ...options, fit: "blur_fill", trim_ms: 1, cover_at_ms: 2000,
  }, true, signal);
  expect((await media(video)).streams[0].nb_frames).toBe("1");
  expect((await media(cover!)).streams[0].codec_name).toBe("mjpeg");
});

it("按截短后的实际时长重编两遍，保留原始标识，丢弃其他来源标签并前置索引", async () => {
  const settings = { ...options, width: 640, height: 360, trim_ms: 2000, fps: 24 };
  const initial = await transcode(await workdir(movie), settings, false, signal);
  const max_bytes = 200000;
  expect((await stat(initial.video)).size).toBeGreaterThan(max_bytes);
  const dir = await workdir(movie);
  const { video } = await transcode(dir, { ...settings, max_bytes }, false, signal);
  expect((await readdir(join(dir, "out"))).some(name => name.endsWith(".log"))).toBe(true);
  const bytes = await readFile(video);
  expect(bytes.length).toBeLessThanOrEqual(max_bytes);
  expect(bytes.indexOf("moov")).toBeGreaterThan(0);
  expect(bytes.indexOf("moov")).toBeLessThan(bytes.indexOf("mdat"));
  for (const path of [initial.video, video]) {
    const { format, streams } = await media(path);
    expect(format.tags.comment).toBe(comment);
    expect((await probeForCallback(path, signal)).comment).toBe(comment);
    for (const key of ["title", "creation_time", "encoder"]) expect(format.tags).not.toHaveProperty(key);
    expect(streams[1].tags.handler_name).not.toBe("原始音轨");
    expect(streams[0]).toMatchObject({ nb_frames: "48", avg_frame_rate: "24/1" });
  }
});

it("目标不足 500 kbps 不重试，第二遍仍超限也不得交付", async () => {
  for (const retry of [false, true]) {
    const dir = await workdir(movie);
    // 一帧的预算足够启动两遍，但不足以容纳关键帧、音轨和 MP4 头。
    await expect(transcode(dir, {
      ...options, width: 640, height: 360, max_bytes: 3200, trim_ms: retry ? 34 : 500,
    }, false, signal)).rejects.toMatchObject({ code: "too_large" });
    expect((await readdir(join(dir, "out"))).some(name => name.endsWith(".log"))).toBe(retry);
  }
});

it("无时长的流式封装仍按要求截短并保留大写的 COMMENT 标签值", async () => {
  const live = join(root, "live.mkv");
  await run(ffmpegBin(), [
    "-v", "error", "-i", movie, "-c", "copy", "-f", "matroska", "-live", "1", live,
  ]);
  expect((await media(live)).format.tags.COMMENT).toBe(comment);
  expect((await probeForCallback(live, signal)).comment).toBe(comment);
  const { video } = await transcode(await workdir(live), { ...options, trim_ms: 1000 }, false, signal);
  expect((await probe(video, signal)).duration_ms).toBe(1000);
  expect((await media(video)).format.tags.comment).toBe(comment);
});

it("纯音频、无法探测或只有容器可读的文件均报告 source_invalid", async () => {
  const invalid = join(root, "invalid");
  await writeFile(invalid, "无效媒体");
  // 只破坏媒体数据，让探测器仍能从 MP4 索引读到视频流。
  const damaged = join(root, "damaged.mp4");
  const bytes = await readFile(movie);
  bytes.fill(0, bytes.indexOf("mdat") + 4, bytes.indexOf("moov") - 4);
  await writeFile(damaged, bytes);
  expect((await probe(damaged, signal)).video_codec).toBe("h264");
  for (const path of [audio, invalid, damaged]) {
    await expect(transcode(await workdir(path), options, false, signal)).rejects.toMatchObject({ code: "source_invalid" });
  }
});
