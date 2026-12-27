// SPDX-License-Identifier: AGPL-3.0-only
import type { Env, SlotsContext } from "./types.d.ts";

export interface Slot {
  renderId: string;
  token: string;
}

type Lease = { token: string; expiresAt: number; revision?: number };

// 只通过内部绑定调用。作业请求、密钥和签名地址都不转发给协调者。
// 给出 revision 时是续租：只改仍存在且标识相同的租约，不重新创建；迟到的旧续租按 revision 忽略。
export async function updateSlot(env: Env, slot: Slot, expiresAt?: number, revision?: number): Promise<boolean> {
  const stub = env.SLOTS.get(env.SLOTS.idFromName("global"));
  const action = expiresAt === undefined ? "release" : revision === undefined ? "acquire" : "renew";
  const response = await stub.fetch(new Request("https://slots.internal/" + action, {
    method: "POST", body: JSON.stringify({ ...slot, expiresAt, revision }),
  }));
  if (action === "acquire" && response.status === 429) return false;
  if (action === "renew" && response.status === 409) return false;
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
    if (request.method !== "POST" || !["/acquire", "/release", "/renew"].includes(pathname)) {
      return new Response(null, { status: 404 });
    }
    const { renderId, token, expiresAt, revision } = await request.json() as Slot & { expiresAt: number; revision: number };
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
      } else if (pathname === "/renew") {
        if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(revision)) return 503;
        const lease = slots.get(renderId);
        // 租约已归还或换了实例：续租请求可能在容器回收后才到，不能重新占用名额。
        if (lease?.token !== token) return 409;
        if ((lease.revision ?? 0) >= revision) return 204;
        slots.set(renderId, { token, expiresAt, revision });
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
