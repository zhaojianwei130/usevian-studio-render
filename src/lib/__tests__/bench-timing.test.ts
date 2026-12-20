// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { stageTimings } from "../../cli/bench-timing.ts";
import { composeExecutor } from "../../executor/index.ts";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

// 只替换分段的 stderr，让固定日志经过执行器现有的解析和单位转换。
vi.mock("node:child_process", async importOriginal => {
  const { promisify } = await import("node:util");
  const actual = await importOriginal<typeof import("node:child_process")>();
  const run = promisify(actual.execFile);
  const log = `bench: 1 user 2 sys 1200 real decode_video 0:0
bench: 3 user 4 sys 27808000 real encode_video 0.0
bench: 1 user 0 sys 18446744073709551615 real flush_video 0.0
[Parsed_bench_2 @ 0xabc] t:0.013000 avg:0.013000 max:0.013000 min:0.013000`;
  return {
    ...actual,
    execFile: Object.assign(vi.fn(actual.execFile), {
      [promisify.custom]: async (file: string, args: string[], options = {}) => {
        const result = await run(file, args, options);
        return args.includes("-benchmark_all") ? { ...result, stderr: log } : result;
      },
    }),
  };
});

it("固定日志重现 real 微秒回绕，后续封装计时不会覆盖编码告警", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bench-log-"));
  try {
    const red = join(dir, "red.png");
    await promisify(execFile)(ffmpegBin(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180", "-frames:v", "1", red]);
    const manifestPath = join(dir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify({ ...fixture(320, 180), scenes: [scene("red", 500)] }));
    const warnings: string[] = [];
    const timings = stageTimings(warnings);
    const encode: number[] = [];
    await composeExecutor.run({
      manifestPath, assetPaths: { red }, outputDir: join(dir, "out"),
      signal: new AbortController().signal, onProgress() {},
      onTiming(stage, ms) {
        if (stage === "encode") encode.push(ms);
        timings.onTiming(stage, ms);
      },
    });
    expect(encode[0]! + encode[1]!).toBe(18446744073737360);
    expect(timings.result()).toMatchObject({ encode: null, compose: 13 });
    expect(warnings).toEqual([expect.stringMatching(/encode.*回绕/)]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("逐项拒绝负数和非有限值，区分未测与零，正常值只在累计后取整", () => {
  const warnings: string[] = [];
  const timings = stageTimings(warnings);
  timings.onTiming("decode", 10);
  timings.onTiming("decode", -1);
  timings.onTiming("mix", NaN);
  timings.onTiming("mix", 1);
  timings.onTiming("cover", Infinity);
  timings.onTiming("compose", 0);
  expect(timings.result()).toEqual({ decode: null, mix: null, cover: null, compose: 0, encode: "未测" });
  expect(warnings).toEqual([
    expect.stringMatching(/decode.*负数/), expect.stringMatching(/mix.*非有限/), expect.stringMatching(/cover.*非有限/),
  ]);
  timings.onTiming("encode", 0.4);
  timings.onTiming("encode", 0.4);
  expect(timings.result().encode).toBe(1);
});
