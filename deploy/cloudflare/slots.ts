// SPDX-License-Identifier: AGPL-3.0-only
import type { Env, SlotsContext } from "./types.d.ts";

export interface Slot {
  renderId: string;
  token: string;
}

type Lease = { token: string; expiresAt: number };

// 只通过内部绑定调用。作业请求、密钥和签名地址都不转发给协调者。
export async function updateSlot(env: Env, slot: Slot, expiresAt?: number): Promise<boolean> {
  const stub = env.SLOTS.get(env.SLOTS.idFromName("global"));
  const action = expiresAt === undefined ? "release" : "acquire";
  const response = await stub.fetch(new Request("https://slots.internal/" + action, {
    method: "POST", body: JSON.stringify({ ...slot, expiresAt }),
  }));
  if (action === "acquire" && response.status === 429) return false;
  if (response.status !== 204) throw new Error("名额协调失败");
  return true;
}

export class RenderSlots {
  private readonly ctx: SlotsContext;
  private readonly limit: number;

  constructor(ctx: SlotsContext, env: Pick<Env, "MAX_INSTANCES">) {
    this.ctx = ctx;
    this.limit = Number(env.MAX_INSTANCES);
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || (pathname !== "/acquire" && pathname !== "/release")) {
      return new Response(null, { status: 404 });
    }
    const { renderId, token, expiresAt } = await request.json() as Slot & { expiresAt: number };
    const { limit } = this;
    // 配置出错时停止发放，仍允许清理已有名额。
    if (pathname === "/acquire" && (!Number.isSafeInteger(limit) || limit <= 0)) {
      return new Response(null, { status: 503 });
    }

    // 不在内存缓存计数。事务重试时重新读取，避免并发申请同时拿到最后一个名额。
    const status = await this.ctx.storage.transaction(async txn => {
      const slots = await txn.get<Map<string, Lease>>("slots") ?? new Map<string, Lease>();
      if (pathname === "/release") {
        // 同一标识可以重新启动，旧进程迟到的归还不能释放新进程的名额。
        if (slots.get(renderId)?.token !== token) return 204;
        slots.delete(renderId);
      } else {
        const now = Date.now();
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return 503;
        const previousSize = slots.size;
        for (const [id, slot] of slots) {
          if (slot.expiresAt <= now) slots.delete(id);
        }
        if (!slots.has(renderId) && slots.size >= limit) {
          if (previousSize !== slots.size) await txn.put("slots", slots);
          return 429;
        }
        slots.set(renderId, { token, expiresAt });
      }
      await txn.put("slots", slots);
      return 204;
    });
    return new Response(null, { status });
  }
}
