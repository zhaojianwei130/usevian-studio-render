// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { stageTimings } from "../../cli/bench-timing.ts";
import { parseBenchmarkAll } from "../../executor/index.ts";

const wrapped = "18446744073709551600";

it("只看 real 列，跨分段汇总回绕行数，保留正常解码、编码和刷新计时", async () => {
  const log = await readFile(new URL("../../../tasks/evidence/R1-L06b-linux-benchmark_all.txt", import.meta.url), "utf8");
  const evidence = log.split("\n").find(line => line.includes("18446744073709551587 user"));
  expect(evidence).toContain("0 real decode_video");
  const warnings: string[] = [];
  const timings = stageTimings(warnings);
  parseBenchmarkAll(`${evidence}
bench: 1 user 2 sys 1200 real decode_video 0:0
bench: 1 user 2 sys ${wrapped} real decode_video 0:0
bench: 1 user 2 sys 3100 real encode_video 0:0
bench: 1 user 2 sys ${wrapped} real flush_video 0:0`, timings.onTiming, timings.onBenchmark);
  parseBenchmarkAll(`bench: 1 user 2 sys 9007199254740992 real decode_video 0:0
bench: 1 user 2 sys 400 real decode_video 0:0
bench: 1 user 2 sys 900 real flush_video 0:0`, timings.onTiming, timings.onBenchmark);
  expect(timings.result()).toMatchObject({ decode: 2, encode: 4 });
  expect(warnings).toEqual(["stagesMs.decode 跳过 2 行回绕读数", "stagesMs.encode 跳过 1 行回绕读数"]);
});

it("所有视频行回绕时预处理和封装不能把阶段变成有效，零读数仍有效", () => {
  const warnings: string[] = [];
  const timings = stageTimings(warnings);
  timings.onTiming("decode", 5);
  parseBenchmarkAll(`bench: 1 user 2 sys ${wrapped} real decode_video 0:0
bench: 1 user 2 sys ${wrapped} real encode_video 0:0
bench: 1 user 2 sys ${wrapped} real flush_video 0:0`, timings.onTiming, timings.onBenchmark);
  timings.onTiming("encode", 7);
  expect(timings.result()).toMatchObject({ decode: null, encode: null, compose: "未测" });
  parseBenchmarkAll("bench: 1 user 2 sys 0 real decode_video 0:0", timings.onTiming, timings.onBenchmark);
  expect(timings.result()).toMatchObject({ decode: 5, encode: null });
  expect(warnings).toEqual(["stagesMs.decode 跳过 1 行回绕读数", "stagesMs.encode 跳过 2 行回绕读数"]);
});

it("安全整数上限按行判断，累计超过上限也只在最后取整", () => {
  const warnings: string[] = [];
  const timings = stageTimings(warnings);
  parseBenchmarkAll(`bench: 1 user 2 sys 9007199254740991 real decode_video 0:0
bench: 1 user 2 sys 508 real decode_video 0:0`, timings.onTiming, timings.onBenchmark);
  expect(timings.result().decode).toBe(9007199254741);
  expect(warnings).toEqual([]);
});

it("只累计视频 real 列，先合并预处理和封装耗时再取整，回绕告警不重复", () => {
  const warnings: string[] = [];
  const timings = stageTimings(warnings);
  timings.onTiming("decode", 0.3);
  parseBenchmarkAll(`bench: 1 user 2 sys 300\treal   decode_video 0:0
bench: 1 user 2 sys ${wrapped} real decode_audio 1:0
bench: 1 user 2 sys 7000 real encode_audio 1:0
bench: 1 user 2 sys ${wrapped} real encode_video 0:0
bench: 1 user 2 sys 400 real flush_video 0:0`, timings.onTiming, timings.onBenchmark);
  timings.onTiming("encode", 0.2);
  expect(timings.result()).toMatchObject({ decode: 1, encode: 1 });
  timings.onTiming("decode", Number.NaN);
  timings.onTiming("encode", -1);
  expect(timings.result()).toMatchObject({ decode: null, encode: null });
  expect(warnings).toEqual([
    "stagesMs.encode 跳过 1 行回绕读数",
    "stagesMs.decode 计时无效：非有限数",
    "stagesMs.encode 计时无效：负数",
  ]);
});

it("普通毫秒回调不会收到已回绕的数，负号不能被当成分隔符丢弃", () => {
  const report = vi.fn();
  parseBenchmarkAll(`bench: 1 user 2 sys ${wrapped} real encode_video 0:0
bench: 1 user 2 sys 1500 real flush_video 0:0`, report);
  expect(report.mock.calls).toEqual([["encode", 1.5]]);
  const warnings: string[] = [];
  const timings = stageTimings(warnings);
  parseBenchmarkAll("bench: 1 user 2 sys -10 real decode_video 0:0", timings.onTiming, timings.onBenchmark);
  expect(timings.result().decode).toBeNull();
  expect(warnings).toEqual(["stagesMs.decode 计时无效：负数"]);
});
