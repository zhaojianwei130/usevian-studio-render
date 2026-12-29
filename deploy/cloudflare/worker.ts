import { createHash, timingSafeEqual } from "node:crypto";
import { type Admission, decisionMs, dispatchHeader, respondBy, unavailable } from "./admission.ts";
import type { Env } from "./types.d.ts";

export { RenderSlots } from "./slots.ts";
export { RenderContainer } from "./container.ts";

const maxBytes = 1024 * 1024;

function authorized(request: Request, secret: string): boolean {
  if (!secret?.trim()) return false;
  // 先得到等长摘要，让原生常数时间比较也覆盖长度不同的密钥。
  const digest = (key: string) => createHash("sha256").update(key).digest();
  return timingSafeEqual(digest(secret), digest(request.headers.get("x-render-key") ?? ""));
}

async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  // 分块传输可能没有长度。只保留有上限的原始字节，避免重新序列化作业。
  const body = new Uint8Array(maxBytes);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body.subarray(0, offset);
      if (value.byteLength > maxBytes - offset) {
        void reader.cancel().catch(() => {});
        return null;
      }
      body.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export function route(request: Request, env: Env): Promise<Response> {
  const start = Date.now();
  return respondBy(start + 40_000, state => dispatch(request, env, start, state));
}

async function dispatch(request: Request, env: Env, start: number, state: Admission): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/healthz") return Response.json({ ok: true });
  if (request.method !== "POST" || pathname !== "/run") return new Response(null, { status: 404 });
  if (!authorized(request, env.RENDER_KEY)) return new Response(null, { status: 401 });

  let body, renderId;
  try {
    body = await readBody(request);
    if (!body) return new Response(null, { status: 413 });
    renderId = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))?.render_id;
    if (typeof renderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(renderId)) {
      return new Response(null, { status: 400 });
    }
  } catch {
    return new Response(null, { status: 400 });
  }

  if (Date.now() >= start + decisionMs) return unavailable();
  const stub = env.RENDER.get(env.RENDER.idFromName(renderId));
  const headers = new Headers(request.headers);
  // 不能接受外部指定的派发时间或内部指令。
  headers.set(dispatchHeader, String(start));
  headers.delete("x-render-attempt");
  headers.delete("x-render-until");
  headers.delete("x-render-by");
  headers.delete("x-render-generation");
  // 跨对象回包丢失时，入口无法证明远端事务回滚。
  state.uncertain = true;
  return stub.fetch(new Request(request.url, {
    method: "POST", headers, body, redirect: "manual",
  }));
}

export default { fetch: route };
