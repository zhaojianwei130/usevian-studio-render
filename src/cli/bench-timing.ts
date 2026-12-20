// SPDX-License-Identifier: AGPL-3.0-only
import type { Job } from "../executor/types.ts";

type Stage = Parameters<NonNullable<Job["onTiming"]>>[0];

// -benchmark_all 的 real 是微秒。转成毫秒后再累加会掩盖负数，
// 并且接近 2^64 的无符号读数早已丢失精度，不能再反推真实耗时。
export function stageTimings(warnings: string[]) {
  const values: Record<Stage, number | null | "未测"> = {
    decode: "未测", compose: "未测", encode: "未测", mix: "未测", cover: "未测",
  };
  return {
    onTiming(stage: Stage, ms: number) {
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
    },
    result() {
      return Object.fromEntries(Object.entries(values).map(([stage, ms]) =>
        [stage, typeof ms === "number" ? Math.round(ms) : ms]));
    },
  };
}
