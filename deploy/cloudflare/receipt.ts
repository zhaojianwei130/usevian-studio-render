// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { bounded } from "./admission.ts";
import { attempt, attemptTimeoutMs, terminalCallbackBudgetMs,
  type Delivery, type Target, type Terminal } from "../../src/jobs/callback.ts";
import { JobError, startReserveMs } from "../../src/jobs/protocol.ts";
import type { Env, RenderContext } from "./types.d.ts";

export const addressMs = 25 * 60_000;
const retentionMs = 24 * 60 * 60_000;
const pollMs = 5_000;
const queryMs = 2_000;
// 调用方对同一 render_id 只认首个终态。成功已生效时，后到的 internal 会被忽略并返回 200。
// 等待是为了让仍在途的成功通知有时间先提交。
const internalWaitMs = Math.max(60_000, attemptTimeoutMs);
// 覆盖进程退出、目录清理、在途进度、轮询和容器六次终态通知。
export const graceMs = 90_000;
const credentialLimit = 32;

interface Credential {
  digest: string;
  expiresAt: number;
  rejected?: boolean;
}

export interface Receipt {
  jobDigest: string;
  render_id: string;
  forgetAt: number;
  // 最后一项是当前凭据。换新后不再切回历史地址，也不淘汰历史摘要。
  history: Credential[];
  target?: Omit<Target, "render_id">;
  execution?: { id: string; timeoutMs: number; fallbackAt?: number };
  result?: Terminal;
  retryAt?: number;
  delay?: number;
}

export function receipt({ job_id, render_id, ...target }: Target, start: number, timeoutMs: number) {
  const digest = createHash("sha256").update(JSON.stringify(target)).digest("hex");
  return {
    // 送达后只需核对重派的作业身份，不长期保存可变长度的原始 job_id。
    jobDigest: createHash("sha256").update(JSON.stringify(job_id)).digest("hex"),
    render_id, target: { job_id, ...target }, history: [{ digest, expiresAt: start + addressMs }],
    execution: { id: crypto.randomUUID(), timeoutMs }, forgetAt: start + retentionMs,
  };
}

export async function duplicate(ctx: RenderContext, saved: Receipt, incoming: Receipt) {
  const conflict = new Response(null, { status: 409 });
  if (saved.jobDigest !== incoming.jobDigest || saved.render_id !== incoming.render_id ||
      Date.now() >= saved.forgetAt) return conflict;
  const next = incoming.history[0]!;
  const previous = saved.history.find(item => item.digest === next.digest);
  if (previous) {
    if (previous !== saved.history.at(-1) || previous.rejected || previous.expiresAt <= Date.now() ||
        saved.target || !saved.result) return conflict;
  } else {
    if (saved.history.length >= credentialLimit) return conflict;
    next.expiresAt = Math.min(saved.forgetAt, next.expiresAt);
    saved.history.push(next);
  }
  // 换址只重置失败后的退避。首次补发前只有 retryAt，不能跳过或重新计算等待。
  saved.target = incoming.target;
  if (saved.delay !== undefined) {
    delete saved.delay;
    delete saved.retryAt;
  }
  await ctx.storage.transaction(async txn => {
    await txn.put("receipt", saved);
    await txn.setAlarm(Date.now());
  });
  return conflict;
}

type Report =
  | { status: "prepared" | "running" | "lost" }
  | { status: "sending" | Delivery; result: Terminal };

async function command(ctx: RenderContext, env: Env, r: Receipt, action: "/status" | "/advance"): Promise<Report | undefined> {
  // 原始异常可能带有地址和请求头。只记录指令和固定分类，失败仍由下一次闹钟核实。
  const warn = (reason: string) => console.warn({ render_id: r.render_id, reason: action + " " + reason });
  let reading = false;
  let signal: AbortSignal | undefined;
  try {
    return await bounded<Report | undefined>(queryMs, async abort => {
      signal = abort;
      // workerd 在发送前就会拒绝 redirect: "error"。手动处理也不能把内部头转发到重定向目标。
      const response = await ctx.container.getTcpPort(8080).fetch("http://localhost:8080" + action, {
        method: "POST", redirect: "manual", signal,
        headers: { "x-render-key": env.RENDER_KEY, "x-render-attempt": r.execution!.id },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (signal.aborted) return;
        warn(response.status === 409 ? "执行标识失效" : response.status === 401 ? "鉴权失败" : "响应状态异常");
        if (response.status === 409) return { status: "lost" };
        return;
      }
      reading = true;
      return await response.json() as Report;
    });
  } catch {
    warn(signal?.aborted ? "超时" : reading ? "读取响应失败" : "请求失败");
  }
}

function settle(r: Receipt, status: Delivery | "expired") {
  if (status === "exhausted") {
    r.delay = Math.min(60_000, (r.delay ?? 5_000) * 2);
    r.retryAt = Date.now() + r.delay;
  } else {
    delete r.target;
    delete r.delay;
    delete r.retryAt;
    if (status === "rejected") r.history.at(-1)!.rejected = true;
  }
}

// 返回下次必须核实的截止点。查询失败不代表容器死亡。
async function progress(ctx: RenderContext, env: Env, r: Receipt) {
  const execution = r.execution!;
  const { timeoutMs } = execution;
  const until = r.history[0]!.expiresAt;
  const startBy = until - startReserveMs;
  const save = () => ctx.storage.put("receipt", r);
  const queriedAt = Date.now();
  const report = ctx.container.running ? await command(ctx, env, r, "/status") : undefined;
  const alive = ctx.container.running && report?.status !== "lost";
  if (report?.status === "sending" && !r.result) {
    r.result = report.result;
    execution.fallbackAt = Math.min(until, Date.now() + terminalCallbackBudgetMs);
    await save();
  }
  if (report && "result" in report && report.status !== "sending") {
    r.result = report.result;
    // 容器只持有首份凭据，不能把它的回执记到重派的新地址上。
    if (r.history.length === 1) settle(r, report.status);
  } else if (r.result) {
    if (alive && Date.now() < execution.fallbackAt!) return execution.fallbackAt;
  } else if (alive && report?.status === "prepared") {
    // 窗口关闭前发出的查询可能早于最后一条启动指令生效，跨界回包须再查一次。
    if (queriedAt < startBy) {
      if (Date.now() >= startBy) return startBy;
      // 端口超时后指令仍可能迟到。按最晚可能启动的时刻预留完整执行和清理时间。
      execution.fallbackAt = startBy + timeoutMs + graceMs;
      await save();
      if (Date.now() < startBy) await command(ctx, env, r, "/advance");
      return startBy;
    }
    // 作业启动窗口已关闭，确认未执行就不再等假定的执行截止。
    r.result = { event: "failed", data: new JobError("timeout").payload() };
  } else {
    const end = Math.max(startBy, execution.fallbackAt ?? 0);
    if (alive && Date.now() < end) return end;
    // 确认进程已死后，随结果一次写入最早补发时间并结束执行，等待期间即可归还名额。
    if (ctx.container.running) await bounded(10_000, () => ctx.container.destroy());
    r.result = { event: "failed", data: new JobError("internal").payload() };
    const now = Date.now();
    const expiresAt = r.history.at(-1)!.expiresAt;
    // 凭据等不到窗口结束时，尽量留足一次完整请求的时间。
    r.retryAt = expiresAt <= now + internalWaitMs
      ? Math.max(now, expiresAt - attemptTimeoutMs)
      : now + internalWaitMs;
  }
  delete r.execution;
  await save();
}

export async function checkReceipt(ctx: RenderContext, env: Env, r: Receipt, release: () => Promise<void>) {
  const { storage } = ctx;
  // 先留恢复闹钟。中断后即使释放名额失败也能继续清理，不需要容器保活。
  await storage.setAlarm(Date.now() + pollMs);
  const expiresAt = r.history.at(-1)!.expiresAt;
  const next = r.execution && await progress(ctx, env, r);
  if (r.target && Date.now() >= expiresAt) {
    settle(r, "expired");
    await storage.put("receipt", r);
  }
  if (next !== undefined) {
    return storage.setAlarm(Math.min(Date.now() + pollMs, r.target ? expiresAt : Infinity, next));
  }
  if (r.target && r.result && (r.retryAt ?? 0) <= Date.now()) {
    const target = { render_id: r.render_id, ...r.target };
    const status = await attempt(target, r.result.event, r.result.data, expiresAt, "manual");
    // 宿主直接调用单次发送，不经过容器的回调日志。异常和响应都可能含签名地址。
    if (status !== "sent") {
      console.warn({ render_id: r.render_id, reason: status === "rejected" ? "宿主补发被拒绝" : "宿主补发失败" });
    }
    settle(r, status === "exhausted" && Date.now() >= expiresAt ? "expired" : status);
    await storage.put("receipt", r);
  }
  const released = await release().then(() => true, () => false);
  if (Date.now() >= r.forgetAt) {
    await storage.delete("revision");
    await storage.delete("receipt");
    if (released) await storage.deleteAlarm();
    return;
  }
  const wake = r.target ? Math.min(r.retryAt!, expiresAt) : r.forgetAt;
  await storage.setAlarm(released ? wake : Math.min(wake, Date.now() + pollMs));
}
