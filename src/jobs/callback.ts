import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Job } from "./protocol.ts";

type Event = "progress" | "done" | "failed";

const attemptTimeoutMs = 5000;
const terminalDelays = [0, 1000, 2000, 4000, 8000, 16000];
// 宿主在 SIGTERM 后只等固定宽限就强制销毁（deploy/cloudflare/container.ts 的 graceMs），
// 两边的时间预算都从这里算，改重试节奏时宽限要跟着覆盖。
export const progressCallbackBudgetMs = attemptTimeoutMs;
export const terminalCallbackBudgetMs =
  terminalDelays.reduce((sum, delay) => sum + delay, 0) + terminalDelays.length * attemptTimeoutMs;

export function signedCallback(job: Job, event: Event, data: object) {
  const endpoint = new URL(job.callback_url);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/" + event;
  const body = Buffer.from(JSON.stringify({ job_id: job.job_id, render_id: job.render_id, ...data }));
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", job.callback_token)
    .update(timestamp + ".").update(body).digest("hex");
  return new Request(endpoint, {
    method: "POST", body, redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Studio-Timestamp": timestamp,
      "X-Studio-Signature": signature,
    },
  });
}

export async function callback(job: Job, event: Event, data: object) {
  const delays = event === "progress" ? [0] : terminalDelays;
  for (const delay of delays) {
    if (delay) await sleep(delay);
    try {
      // 终态通知在作业超时或关闭后仍须送达，单独限制每次尝试的等待时间。
      const response = await fetch(signedCallback(job, event, data), { signal: AbortSignal.timeout(attemptTimeoutMs) });
      void response.body?.cancel().catch(() => {});
      if (response.ok) return;
    } catch {
      // 网络异常与非 2xx 一样处理，不打印含地址的原始错误。
    }
  }
  console.warn("回调失败", job.render_id, event);
}
