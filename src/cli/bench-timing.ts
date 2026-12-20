// SPDX-License-Identifier: AGPL-3.0-only
import type { Job } from "../executor/types.ts";

type Stage = Parameters<NonNullable<Job["onTiming"]>>[0];
type VideoStage = Parameters<NonNullable<Job["onBenchmark"]>>[0];
type Readings = { us?: bigint; skipped: number; warningIndex?: number; pendingMs?: number };

export function stageTimings(warnings: string[]) {
  const values: Record<Stage, number | null | "未测"> = {
    decode: "未测", compose: "未测", encode: "未测", mix: "未测", cover: "未测",
  };
  const video: Record<VideoStage, Readings> = { decode: { skipped: 0 }, encode: { skipped: 0 } };

  function onTiming(stage: Stage, ms: number) {
    // 同一行紧接着还会通知毫秒观察者。精确值已入账，只跳过这一次，保留预处理和封装耗时。
    if (stage === "decode" || stage === "encode") {
      const rows = video[stage];
      const paired = rows.pendingMs === ms;
      rows.pendingMs = undefined;
      if (paired) return;
    }
    const previous = values[stage];
    if (previous === null) return;
    const total = (previous === "未测" ? 0 : previous) + ms;
    if (!Number.isFinite(ms) || ms < 0 || total > Number.MAX_SAFE_INTEGER / 1000) {
      values[stage] = null;
      const reason = !Number.isFinite(ms) ? "非有限数" : ms < 0 ? "负数" : "微秒数超出安全整数范围，疑似回绕";
      warnings.push(`stagesMs.${stage} 计时无效：${reason}`);
      return;
    }
    values[stage] = total;
  }

  // 各段分别返回日志。按行检查回绕，安全的单行读数之和仍可能超过安全整数。
  function onBenchmark(stage: VideoStage, us: bigint | null) {
    const rows = video[stage];
    if (us === null) {
      rows.skipped++;
      rows.warningIndex ??= warnings.length;
      warnings[rows.warningIndex] = `stagesMs.${stage} 跳过 ${rows.skipped} 行回绕读数`;
    } else {
      rows.us = (rows.us ?? 0n) + us;
      rows.pendingMs = Number(us) / 1000;
    }
  }

  return {
    onTiming,
    onBenchmark,
    result() {
      return Object.fromEntries(Object.entries(values).map(([stage, ms]) => {
        if (ms !== null && (stage === "decode" || stage === "encode")) {
          const { us, skipped } = video[stage];
          // 图片预处理、封装也上报毫秒值，不能用它们掩盖视频计时行全部丢失。
          if (us === undefined && skipped) return [stage, null];
          if (us !== undefined) {
            const extra = ms === "未测" ? 0 : ms;
            return [stage, Number(us / 1000n) + Math.round(extra + Number(us % 1000n) / 1000)];
          }
        }
        return [stage, typeof ms === "number" ? Math.round(ms) : ms];
      }));
    },
  };
}
