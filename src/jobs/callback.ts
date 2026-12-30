import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import type { Job } from "./protocol.ts";

export type Target = Pick<Job, "job_id" | "render_id" | "callback_url" | "callback_token">;
export type Terminal = { event: "done" | "failed"; data: object };
export type Delivery = "sent" | "rejected" | "exhausted";
type Event = "progress" | Terminal["event"];

export const attemptTimeoutMs = 5_000;
const terminalDelays = [0, 1000, 2000, 4000, 8000, 16000];
// 宿主在 SIGTERM 后只等固定宽限就强制销毁（deploy/cloudflare/container.ts 的 graceMs），
// 两边的时间预算都从这里算，改重试节奏时宽限要跟着覆盖。
export const progressCallbackBudgetMs = attemptTimeoutMs;
export const terminalCallbackBudgetMs =
  terminalDelays.reduce((sum, delay) => sum + delay, 0) + terminalDelays.length * attemptTimeoutMs;

// Node 默认拒绝重定向。宿主只能用 manual，3xx 仍按未送达处理，绝不跟随。
type Redirect = "error" | "manual";

export function signedCallback(job: Target, event: Event, data: object, redirect: Redirect = "error") {
  const endpoint = new URL(job.callback_url);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/" + event;
  const body = Buffer.from(JSON.stringify({ job_id: job.job_id, render_id: job.render_id, ...data }));
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", job.callback_token)
    .update(timestamp + ".").update(body).digest("hex");
  return new Request(endpoint, {
    method: "POST", body, redirect,
    headers: {
      "Content-Type": "application/json",
      "X-Studio-Timestamp": timestamp,
      "X-Studio-Signature": signature,
    },
  });
}

// 容器和宿主按相同的规则重新签名。限流、请求超时和过早请求仍可重试。
export async function attempt(job: Target, event: Event, data: object, until: number, redirect?: Redirect): Promise<Delivery> {
  const ms = Math.min(attemptTimeoutMs, until - Date.now());
  if (ms <= 0) return "exhausted";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const response = await fetch(signedCallback(job, event, data, redirect), { signal: controller.signal });
    void response.body?.cancel().catch(() => {});
    if (response.ok) return "sent";
    // 只有宿主管理的作业带凭据截止时间。直接 /run 没有宿主补偿，所有非 2xx 都按原节奏重试。
    if (Number.isFinite(until) && response.status >= 400 && response.status < 500 &&
        ![408, 425, 429].includes(response.status)) {
      return "rejected";
    }
  } catch {
    // 网络异常可能包含签名地址，不能原样记录。
  } finally {
    clearTimeout(timer);
  }
  return "exhausted";
}

export async function callback(job: Target, event: Event, data: object, until = Infinity): Promise<Delivery> {
  const delays = event === "progress" ? [0] : terminalDelays;
  for (const delay of delays) {
    if (Date.now() + delay >= until) break;
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const status = await attempt(job, event, data, until);
    if (status !== "exhausted") return status;
  }
  console.warn("回调失败", job.render_id, event);
  return "exhausted";
}
