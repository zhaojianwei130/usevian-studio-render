// SPDX-License-Identifier: AGPL-3.0-only
// 在入口统一起算。给 DO 回包和入口转发分别留一秒，排队、读正文也消耗同一预算。
export const dispatchHeader = "x-render-dispatched";
export const decisionMs = 38_000;

export function unavailable() {
  return new Response(null, { status: 503 });
}

export interface Admission {
  uncertain: boolean;
}

export function unknown() {
  return Response.json({ code: "admission_unknown" }, { status: 409 });
}

export async function respondBy(end: number, execute: (state: Admission) => Promise<Response>): Promise<Response> {
  if (Date.now() >= end) return unavailable();
  const state = { uncertain: false };
  try {
    return await bounded(end - Date.now(), () => execute(state));
  } catch {
    // 远端异常可能包含签名地址。
    return state.uncertain ? unknown() : unavailable();
  }
}

// 端口可能接受连接却不回包，超时必须覆盖读取健康响应体的过程。
export async function bounded<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ms);
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("端口超时")), { once: true });
      }),
      run(controller.signal),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
