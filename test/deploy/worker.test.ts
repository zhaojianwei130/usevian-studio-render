import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecution } from "../../src/server/server.ts";
import { JobError, parseJob, type Job } from "../../src/jobs/protocol.ts";
import { runJob } from "../../src/jobs/run.ts";
import { probeForCallback } from "../../src/executor/local.ts";
import type { Delivery, Terminal } from "../../src/jobs/callback.ts";
import type { Receipt } from "../../deploy/cloudflare/receipt.ts";
import worker, { RenderContainer, RenderSlots } from "../../deploy/cloudflare/worker.ts";
import { graceMs } from "../../deploy/cloudflare/container.ts";
import { attempt, callback, progressCallbackBudgetMs, terminalCallbackBudgetMs } from "../../src/jobs/callback.ts";
import { killGraceMs } from "../../src/lib/media-process.ts";
import type { ContainerPort, Env, RenderContext, SlotsContext } from "../../deploy/cloudflare/types.d.ts";

// 冷启动和超时用例跑完整 runJob，虚拟时钟只控制素材处理耗时。
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  mkdir: async () => {}, realpath: async (path: string) => path, rm: async () => {},
}));
vi.mock("../../src/jobs/transfer.ts", () => ({ download: async () => "摘要" }));
vi.mock("../../src/executor/local.ts", () => ({
  probeForCallback: vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 899_999));
    return { width: 128 };
  }),
}));

const key = "test-only";
const raw = '{ "render_id" : "R_1-a", "extra" : "保持原字节" }\n';

function request(body: BodyInit = raw, token = key) {
  return new Request("https://example.invalid/run", {
    method: "POST",
    headers: { "x-render-key": token, "content-type": "application/json", "x-extra": "trace" },
    body,
    duplex: "half",
  } as RequestInit);
}

// 每次访问重建协调对象，只共享事务存储，验证名额不依赖对象内存。
function coordinator(max: string) {
  let state = new Map<string, unknown>();
  let alarm: number | null = null;
  let pending = Promise.resolve();
  const ctx: SlotsContext = {
    storage: {
      transaction(run) {
        const result = pending.then(async () => {
          const draft = structuredClone(state);
          let wake = alarm;
          const value = await run({
            async get<T>(key: string) { return structuredClone(draft.get(key)) as T | undefined; },
            async put(key, item) { draft.set(key, structuredClone(item)); },
            async delete(key) { return draft.delete(key); },
            async setAlarm(ms) { wake = ms; },
            async getAlarm() { return wake; },
            async list<T>({ prefix, limit }: { prefix: string; limit: number }) {
              return new Map([...draft.keys()].sort().filter(k => k.startsWith(prefix)).slice(0, limit)
                .map(k => [k, structuredClone(draft.get(k)) as T] as const));
            },
          });
          state = draft;
          alarm = wake;
          return value;
        });
        pending = result.then(() => {}, () => {});
        return result;
      },
    },
  };
  return {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn(() => new RenderSlots(ctx, { MAX_INSTANCES: max })),
    seedLease(renderId: string, token: string, expiresAt: number) {
      state.set("slots", new Map([[renderId, { token, expiresAt }]]));
    },
    lease: (id: string) => (state.get("slots") as Map<string, {
      token: string; expiresAt: number; generation?: number;
    }>)?.get(id),
    revoked: () => [...state.keys()].filter(k => k.startsWith("revoked:")).length,
    async collect() {
      if (alarm === null || alarm > Date.now()) throw new Error("尚未到清理时刻");
      alarm = null;
      await new RenderSlots(ctx, { MAX_INSTANCES: max }).alarm();
    },
  };
}

function setup(timeout?: string, slots = coordinator("4"), renderId = "R_1-a") {
  const monitor = Promise.withResolvers<void>();
  const state = new Map<string, unknown>();
  let alarmAt: number | undefined;
  const health = vi.fn(async () => Response.json({ ok: true, busy: 1 }));
  const run = vi.fn(async (_request: Request) => Response.json({ accepted: true }, { status: 202 }));
  const port: ContainerPort = {
    fetch: vi.fn<ContainerPort["fetch"]>(async (url, init) => {
      if (url === "http://localhost:8080/healthz") return health();
      if (url === "http://localhost:8080/run" && init instanceof Request) return run(init);
      throw new Error("没有对应的假端口");
    }),
  };
  const container = {
    images: { base: "test-image" },
    running: false,
    start: vi.fn(() => { container.running = true; }),
    monitor: vi.fn(() => monitor.promise),
    signal: vi.fn(),
    destroy: vi.fn(async () => { container.running = false; }),
    getTcpPort: vi.fn(() => port),
  };
  // 每次写都有独立编号，事务内的中断回滚草稿，提交后的中断只丢失确认。
  const points: string[] = [];
  let interrupt: ((point: string, index: number) => void | Promise<void>) | undefined;
  async function step(point: string) {
    points.push(point);
    await interrupt?.(point, points.length);
  }
  async function write(name: string, apply: () => void) {
    await step("前/" + name);
    apply();
    await step("后/" + name);
  }
  const ctx: RenderContext = {
    id: { name: renderId },
    container,
    storage: {
      async get<T>(name: string) { return structuredClone(state.get(name)) as T | undefined; },
      async put(name, value) {
        const copy = structuredClone(value);
        await write("写入/" + name, () => state.set(name, copy));
      },
      async delete(name) {
        const had = state.has(name);
        await write("删除/" + name, () => state.delete(name));
        return had;
      },
      async transaction(run) {
        const writes = new Map<string, unknown>();
        let alarm = alarmAt;
        const result = await run({
          async put(name, value) {
            const copy = structuredClone(value);
            await write("事务/" + name, () => writes.set(name, copy));
          },
          async setAlarm(ms) { await write("事务/闹钟", () => { alarm = ms; }); },
        });
        await step("提交前");
        for (const [name, value] of writes) state.set(name, structuredClone(value));
        alarmAt = alarm;
        await step("确认前");
        await step("确认后");
        return result;
      },
      async setAlarm(ms) { await write("闹钟", () => { alarmAt = ms; }); },
      async deleteAlarm() { await write("删除闹钟", () => { alarmAt = undefined; }); },
    },
  };
  const objects = new Map<string, RenderContainer>();
  const namespace = {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn((id: { name?: string }): RenderContainer => {
      const name = id.name!;
      if (!objects.has(name)) objects.set(name, new RenderContainer(ctx, env));
      return objects.get(name)!;
    }),
  };
  const env: Env = { RENDER_KEY: key, JOB_TIMEOUT_MS: timeout, RENDER: namespace, SLOTS: slots };
  const send = (req = request()) => worker.fetch(req, env);
  async function fireAlarm() {
    if (alarmAt === undefined) throw new Error("未设置闹钟");
    await vi.advanceTimersByTimeAsync(Math.max(0, alarmAt - Date.now()));
    alarmAt = undefined;
    // 模拟两次轮询之间对象被回收，不能依赖原实例的内存。
    const instance = new RenderContainer(ctx, env);
    objects.set(ctx.id.name!, instance);
    return instance.alarm();
  }
  const submit = () => send(request(JSON.stringify({ render_id: renderId })));
  return {
    submit, send, env, ctx, objects, container, health, run, namespace, monitor, fireAlarm, alarm: () => alarmAt,
    points, inject(fn?: typeof interrupt) { interrupt = fn; },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("入口只允许已鉴权且能定位作业的请求访问容器", () => {
  it("健康检查、错误路径和错误方法都不访问对象", async () => {
    const { send, namespace } = setup();
    const health = await send(new Request("https://example.invalid/healthz"));
    expect(await health.json()).toEqual({ ok: true });
    for (const path of ["/missing", "/run"]) {
      expect((await send(new Request("https://example.invalid" + path))).status).toBe(404);
    }
    expect(namespace.idFromName).not.toHaveBeenCalled();
  });

  it("先验密钥再读正文，空配置也拒绝访问", async () => {
    const { send, env, namespace, container } = setup();
    for (const token of ["", "test-onlY", "short"]) {
      const req = request("无效", token);
      if (!token) req.headers.delete("x-render-key");
      expect((await send(req)).status).toBe(401);
      expect(req.bodyUsed).toBe(false);
    }
    env.RENDER_KEY = " ";
    expect((await send()).status).toBe(401);
    expect(namespace.get).not.toHaveBeenCalled();
    expect(container.start).not.toHaveBeenCalled();
  });

  it("拒绝超过 1 MiB 的声明长度和实际分块，恰好等于上限可转发", async () => {
    const { send, namespace } = setup();
    const declared = request();
    declared.headers.set("content-length", "1048577");
    expect((await send(declared)).status).toBe(413);
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    expect((await send(request(stream))).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(namespace.get).not.toHaveBeenCalled();
    const body = '{"render_id":"x"}'.padEnd(1024 * 1024);
    expect((await send(request(body))).status).toBe(202);
  });

  it("无效 JSON、缺失、非字符串、越界或非法字符均拒绝", async () => {
    const { send, namespace } = setup();
    for (const body of ["{", "null", "{}", ...[1, "", "x/1", "中", "x".repeat(65)]
      .map(render_id => JSON.stringify({ render_id }))]) {
      expect((await send(request(body))).status).toBe(400);
    }
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it("并发同名请求只启动一次，原样透传字节、请求头、收单及冲突响应", async () => {
    const { send, objects, run, namespace, container } = setup();
    run.mockResolvedValueOnce(new Response("已接收", { status: 202 }))
      .mockResolvedValueOnce(new Response("冲突", { status: 409, headers: { "x-test": "id" } }));
    const [accepted, conflict] = await Promise.all([send(), send()]);
    expect(objects.size).toBe(1);
    expect(namespace.idFromName.mock.calls).toEqual([["R_1-a"], ["R_1-a"]]);
    expect(container.start).toHaveBeenCalledExactlyOnceWith({
      image: container.images.base, instance: "standard-3",
      env: { RENDER_KEY: key, PORT: "8080", MAX_JOBS: "1" }, enableInternet: true,
    });
    expect(container.getTcpPort).toHaveBeenCalledWith(8080);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [req] of run.mock.calls) {
      expect(req.method).toBe("POST");
      expect([...req.headers]).toEqual([...request().headers]);
      expect(await req.text()).toBe(raw);
    }
    expect([accepted.status, await accepted.text()]).toEqual([202, "已接收"]);
    expect([conflict.status, await conflict.text(), conflict.headers.get("x-test")])
      .toEqual([409, "冲突", "id"]);
  });
});

describe("容器的启动与回收", () => {
  it("先退避重试，端口就绪才提交", async () => {
    const { send, health, run } = setup();
    health.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(new Response(null, { status: 503 }));
    const result = send();
    await vi.advanceTimersByTimeAsync(299);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(202);
    expect(health).toHaveBeenCalledTimes(3);
  });

  it("端口一直挂起也在 60 秒时销毁并返回 503", async () => {
    const { send, health, run, container, alarm } = setup();
    health.mockImplementation(() => new Promise(() => {}));
    const result = send();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(container.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(503);
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(alarm()).toBeUndefined();
  });

  it("忙时续期，探测失败不误杀，空闲停止轮询", async () => {
    const { send, fireAlarm, health, alarm, container } = setup();
    await send();
    expect(alarm()).toBe(30_000);
    await fireAlarm();
    expect(alarm()).toBe(60_000);
    health.mockRejectedValueOnce(new Error());
    await fireAlarm();
    expect(alarm()).toBe(90_000);
    expect(container.destroy).not.toHaveBeenCalled();
    health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(alarm()).toBeUndefined();
  });

  it("重复提交不推迟截止时间，跨对象重建保留关停宽限期", async () => {
    const { send, fireAlarm, run, alarm, container } = setup("35000");
    await send();
    await fireAlarm();
    run.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await send()).status).toBe(409);
    expect(alarm()).toBe(35_000);
    await fireAlarm();
    expect(container.signal).toHaveBeenCalledExactlyOnceWith(15);
    expect(container.destroy).not.toHaveBeenCalled();
    expect(alarm()).toBe(35_000 + graceMs);
    expect((await send()).status).toBe(503);
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(alarm()).toBeUndefined();
  });

  it("默认时限为 30 分钟", async () => {
    const { send, fireAlarm, container } = setup();
    await send();
    for (let i = 1; i < 60; i++) await fireAlarm();
    expect(container.signal).not.toHaveBeenCalled();
    await fireAlarm();
    expect(Date.now()).toBe(1_800_000);
    expect(container.signal).toHaveBeenCalledWith(15);
  });

  it("容器拒绝作业后仍回收空闲实例", async () => {
    const { send, run, health, fireAlarm, container } = setup();
    run.mockResolvedValueOnce(new Response("参数错误", { status: 400 }));
    expect((await send()).status).toBe(400);
    health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
  });

  it("异常退出日志仅记录作业标识与固定原因", async () => {
    const { send, monitor } = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await send();
    monitor.reject(new Error("https://example.invalid/?secret=xxx " + raw));
    await Promise.resolve();
    expect(log).toHaveBeenCalledExactlyOnceWith({ render_id: "R_1-a", reason: "容器异常退出" });
  });
});

describe("收单结果不确定时不重放请求", () => {
  it("端口迟迟不回包仍保留回收检查，DO 重建后恢复监听", async () => {
    const { run, send, container, alarm, fireAlarm, health } = setup();
    run.mockImplementationOnce(() => new Promise(() => {}));
    const result = send();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await result).status).toBe(503);
    expect(alarm()).toBe(30_000);
    await fireAlarm();
    expect(container.monitor).toHaveBeenCalledTimes(2);
    expect(container.destroy).not.toHaveBeenCalled();
    health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await fireAlarm();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it("进程自行退出后停止闹钟，后续新作业重新启动", async () => {
    const { send, container, fireAlarm, alarm } = setup();
    await send();
    container.running = false;
    await fireAlarm();
    expect(alarm()).toBeUndefined();
    expect(container.destroy).not.toHaveBeenCalled();
    expect((await send()).status).toBe(202);
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(alarm()).toBe(60_000);
  });
});

describe("宿主按实例申请全局名额", () => {
  it("同名并发只启动一次，使用命名镜像和默认规格，原样透传收单与冲突", async () => {
    const { send, run, container } = setup();
    run.mockResolvedValueOnce(new Response("已接收", { status: 202 }))
      .mockResolvedValueOnce(new Response("冲突", { status: 409, headers: { "x-test": "id" } }));
    const [accepted, conflict] = await Promise.all([send(), send()]);
    expect(container.start).toHaveBeenCalledExactlyOnceWith({
      image: container.images.base, instance: "standard-3",
      env: { RENDER_KEY: key, PORT: "8080", MAX_JOBS: "1" }, enableInternet: true,
    });
    expect(container.getTcpPort).toHaveBeenCalledWith(8080);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [req] of run.mock.calls) {
      expect(req.method).toBe("POST");
      expect([...req.headers]).toEqual([...request().headers]);
      expect(await req.text()).toBe(raw);
    }
    expect([accepted.status, await accepted.text()]).toEqual([202, "已接收"]);
    expect([conflict.status, await conflict.text(), conflict.headers.get("x-test")])
      .toEqual([409, "冲突", "id"]);
  });

  it("显式选择 lite 时使用指定规格", async () => {
    const { send, env, container } = setup();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    env.INSTANCE_TYPE = "lite";
    expect((await send()).status).toBe(202);
    expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ instance: "lite" }));
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["basic", "standard-1", "standard-2", "standard-3", "standard-4"])(
    "显式选择 %s 时使用指定规格且不触发回退", async instance => {
      const { send, env, container } = setup();
      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      env.INSTANCE_TYPE = instance;
      expect((await send()).status).toBe(202);
      expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ instance }));
      expect(log).not.toHaveBeenCalled();
    },
  );

  it("非法规格回退且日志不回显配置值", async () => {
    const { send, env, container } = setup();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    env.INSTANCE_TYPE = "invalid";
    expect((await send()).status).toBe(202);
    expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ instance: "standard-3" }));
    expect(log).toHaveBeenCalledExactlyOnceWith({ reason: "INSTANCE_TYPE 无效，回退到 standard-3" });
  });

  it.each(["dev", "standard", "", "standard-0", "standard-5", " lite "])("拒绝白名单外的规格 %j，回退且日志不回显配置值", async instance => {
    const { send, env, container } = setup();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    env.INSTANCE_TYPE = instance;
    expect((await send()).status).toBe(202);
    expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ instance: "standard-3" }));
    expect(log).toHaveBeenCalledExactlyOnceWith({ reason: "INSTANCE_TYPE 无效，回退到 standard-3" });
  });

  it("多个作业争抢两个名额时只有两个启动，重建后空闲归还可再申请", async () => {
    const slots = coordinator("2");
    const jobs = ["A", "B", "C"].map(id => setup(undefined, slots, id));
    const statuses = await Promise.all(jobs.map(async job => (await job.submit()).status));
    expect([...statuses].sort()).toEqual([202, 202, 429]);
    expect(slots.idFromName.mock.calls.every(([name]) => name === "global")).toBe(true);
    const denied = jobs[statuses.indexOf(429)]!;
    expect(denied.container.start).not.toHaveBeenCalled();
    expect(denied.container.getTcpPort).not.toHaveBeenCalled();
    expect(denied.alarm()).toBeUndefined();
    const active = jobs[statuses.indexOf(202)]!;
    active.health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    await active.fireAlarm();
    expect(active.container.destroy).toHaveBeenCalledOnce();
    expect((await denied.submit()).status).toBe(202);
  });

  it("归还幂等，同名新实例不受旧实例重复归还影响", async () => {
    const slots = coordinator("1");
    const call = async (action: string, token: string, renderId = "A") => {
      const response = await slots.get().fetch(new Request("https://slots.internal/" + action, {
        method: "POST", body: JSON.stringify({ renderId, token, expiresAt: 10_000 }),
      }));
      return response.status;
    };
    expect(await call("acquire", "old")).toBe(204);
    expect(await call("acquire", "old")).toBe(204);
    expect(await call("release", "old")).toBe(204);
    expect(await call("release", "old")).toBe(204);
    expect(await call("acquire", "new")).toBe(204);
    expect(await call("release", "old")).toBe(204);
    expect(await call("acquire", "other", "B")).toBe(429);
  });

  it("冷启动后从收单起算时限，冲突不续期，丢失回收闹钟也能在宽限结束时释放", async () => {
    const slots = coordinator("1");
    const first = setup("5000", slots, "A");
    const second = setup("5000", slots, "B");
    first.health.mockRejectedValueOnce(new Error());
    const pending = first.submit();
    await vi.advanceTimersByTimeAsync(100);
    expect((await pending).status).toBe(202);
    await vi.advanceTimersByTimeAsync(1000);
    first.run.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await first.submit()).status).toBe(409);
    vi.setSystemTime(5_100 + graceMs - 1);
    expect((await second.submit()).status).toBe(429);
    vi.setSystemTime(5_100 + graceMs);
    expect((await second.submit()).status).toBe(202);
  });

  it("启动异常或健康检查超时立即归还名额", async () => {
    const slots = coordinator("1");
    const first = setup(undefined, slots, "A");
    first.container.start.mockImplementationOnce(() => { throw new Error(); });
    expect((await first.submit()).status).toBe(503);
    const second = setup(undefined, slots, "B");
    second.health.mockImplementation(() => new Promise(() => {}));
    const pending = second.submit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await pending).status).toBe(503);
    expect(second.container.destroy).toHaveBeenCalledOnce();
    expect((await first.submit()).status).toBe(202);
  });

  it("协调者已发放但响应丢失时不启动，重建后的兜底闹钟仍能归还", async () => {
    const slots = coordinator("1");
    const first = setup(undefined, slots, "A");
    const second = setup(undefined, slots, "B");
    const remote = slots.get();
    const fetch = remote.fetch.bind(remote);
    vi.spyOn(remote, "fetch").mockImplementationOnce(async req => {
      await fetch(req);
      throw new Error();
    });
    slots.get.mockReturnValueOnce(remote);
    expect((await first.submit()).status).toBe(503);
    expect(first.container.start).not.toHaveBeenCalled();
    expect((await second.submit()).status).toBe(429);
    await first.fireAlarm();
    expect((await second.submit()).status).toBe(202);
  });

  it("收单后协调者暂时不可用仍保留原响应和回收闹钟", async () => {
    const slots = coordinator("1");
    const { send, alarm, run } = setup(undefined, slots);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    slots.get.mockReturnValueOnce(slots.get()).mockImplementationOnce(() => { throw new Error(); });
    expect((await send()).status).toBe(202);
    expect(run).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    expect(alarm()).toBe(30_000);
  });

  it("复用运行中的容器收单前先续租，续不上就不转发，原租约到期后其他作业仍拿不到名额", async () => {
    const slots = coordinator("1");
    const first = setup("60000", slots, "A");
    const second = setup("60000", slots, "B");
    expect((await first.submit()).status).toBe(202);
    vi.setSystemTime(59_000);
    slots.get.mockImplementationOnce(() => { throw new Error(); });
    expect((await first.submit()).status).toBe(503);
    expect(first.run).toHaveBeenCalledOnce();
    expect((await first.submit()).status).toBe(202);
    // 旧租约在 60 秒加宽限时到期，新作业要到 119 秒才截止。
    vi.setSystemTime(60_000 + graceMs + 1);
    expect((await second.submit()).status).toBe(429);
    vi.setSystemTime(119_000 + graceMs);
    expect((await second.submit()).status).toBe(202);
  });

  it("时限配置调小后复用容器转发失败，预留也不短于在途作业的回收时间", async () => {
    const slots = coordinator("1");
    const first = setup("1800000", slots, "A");
    const second = setup("1800000", slots, "B");
    expect((await first.submit()).status).toBe(202);
    first.env.JOB_TIMEOUT_MS = "60000";
    vi.setSystemTime(1000);
    first.run.mockRejectedValueOnce(new Error("转发中断"));
    expect((await first.submit()).status).toBe(503);
    vi.setSystemTime(1_800_000 + graceMs - 1);
    expect((await second.submit()).status).toBe(429);
  });

  it("复用容器时续租迟迟不回包就不转发，不让转发和收单落在租期之外", async () => {
    const slots = coordinator("1");
    const first = setup(undefined, slots, "A");
    expect((await first.submit()).status).toBe(202);
    const remote = slots.get();
    vi.spyOn(remote, "fetch").mockImplementationOnce(() => new Promise(() => {}));
    slots.get.mockReturnValueOnce(remote);
    const pending = first.submit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(503);
    expect(first.run).toHaveBeenCalledOnce();
  });

  it("复用续租卡住时只等剩余的 100 毫秒，到期立即关停", async () => {
    const slots = coordinator("1");
    const first = setup("5000", slots, "A");
    expect((await first.submit()).status).toBe(202);
    vi.setSystemTime(4_900);
    const remote = slots.get();
    vi.spyOn(remote, "fetch").mockImplementationOnce(() => new Promise(() => {}));
    slots.get.mockReturnValueOnce(remote);
    const pending = first.submit();
    await vi.advanceTimersByTimeAsync(99);
    expect(first.container.signal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.container.signal).toHaveBeenCalledWith(15);
    expect((await pending).status).toBe(503);
    expect(first.run).toHaveBeenCalledOnce();
    expect(first.alarm()).toBe(5_000 + graceMs);
  });

  it("续租成功但回包时已越过原截止时间，排队的闹钟不会漏发或重发关停信号", async () => {
    const slots = coordinator("1");
    const first = setup("5000", slots, "A");
    expect((await first.submit()).status).toBe(202);
    vi.setSystemTime(4_900);
    const remote = slots.get();
    const fetch = remote.fetch.bind(remote);
    vi.spyOn(remote, "fetch").mockImplementationOnce(async req => {
      const result = await fetch(req);
      // 模拟事件循环恢复后先处理回包，超时定时器还没执行。
      vi.setSystemTime(9_800);
      return result;
    });
    slots.get.mockReturnValueOnce(remote);
    const instance = first.objects.get("A")!;
    const pending = instance.fetch(request());
    await instance.alarm();
    expect((await pending).status).toBe(503);
    expect(first.run).toHaveBeenCalledOnce();
    expect(first.container.signal).toHaveBeenCalledExactlyOnceWith(15);
    expect(first.alarm()).toBe(9_800 + graceMs);
  });

  it("续租只改仍存在且标识相同的租约，迟到的旧续租不覆盖新结果", async () => {
    const slots = coordinator("1");
    const call = async (action: string, token: string, expiresAt: number, revision?: number, renderId = "A") => {
      const response = await slots.get().fetch(new Request("https://slots.internal/" + action, {
        method: "POST", body: JSON.stringify({ renderId, token, expiresAt, revision }),
      }));
      return response.status;
    };
    expect(await call("acquire", "t", 10_000)).toBe(204);
    expect(await call("renew", "t", 100_000, 2)).toBe(204);
    expect(await call("renew", "t", 20_000, 1)).toBe(204);
    vi.setSystemTime(50_000);
    expect(await call("acquire", "other", 200_000, undefined, "B")).toBe(429);
    expect(await call("release", "t", 0)).toBe(204);
    // 容器回收、名额归还后才到的续租不能重新占用名额。
    expect(await call("renew", "t", 300_000, 3)).toBe(409);
    expect(await call("acquire", "other", 200_000, undefined, "B")).toBe(204);
  });

  it.each([409, 202])("收到 %i 后校准卡住，只等对应作业的剩余时限，关停并保留响应", async status => {
    const slots = coordinator("1");
    const first = setup("5000", slots, "A");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await first.submit()).status).toBe(202);
    vi.setSystemTime(4_900);
    const remote = slots.get();
    const fetch = remote.fetch.bind(remote);
    // 转发前续租正常，只有转发后的校准不回包。
    vi.spyOn(remote, "fetch").mockImplementationOnce(fetch).mockImplementationOnce(() => new Promise(() => {}));
    slots.get.mockReturnValueOnce(remote).mockReturnValueOnce(remote);
    first.run.mockResolvedValueOnce(new Response("原响应", { status, headers: { "x-test": "id" } }));
    const instance = first.objects.get("A")!;
    const pending = instance.fetch(request());
    const remaining = status === 409 ? 100 : 5_000;
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(first.container.signal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.container.signal).toHaveBeenCalledExactlyOnceWith(15);
    const response = await pending;
    expect([response.status, await response.text(), response.headers.get("x-test")]).toEqual([status, "原响应", "id"]);
    await instance.alarm();
    expect(first.container.signal).toHaveBeenCalledOnce();
    expect(first.alarm()).toBe(4_900 + remaining + graceMs);
  });

  it("复用容器收到冲突后，校准迟迟不回包也按时返回原响应", async () => {
    const slots = coordinator("1");
    const first = setup(undefined, slots, "A");
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await first.submit()).status).toBe(202);
    const remote = slots.get();
    const fetch = remote.fetch.bind(remote);
    vi.spyOn(remote, "fetch").mockImplementationOnce(fetch).mockImplementationOnce(() => new Promise(() => {}));
    slots.get.mockReturnValueOnce(remote).mockReturnValueOnce(remote);
    first.run.mockResolvedValueOnce(new Response(null, { status: 409 }));
    const pending = first.submit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(409);
    expect(log).toHaveBeenCalledOnce();
  });

  it("进入关停时把按旧宽限算的租约补到强制回收时间", async () => {
    const slots = coordinator("1");
    const first = setup("5000", slots, "A");
    const second = setup("5000", slots, "B");
    expect((await first.submit()).status).toBe(202);
    // 模拟升级前的版本：租约只覆盖截止时间加 30 秒。
    const slot = await first.ctx.storage.get<{ renderId: string; token: string }>("slot");
    await first.ctx.storage.put("slot", { renderId: "A", token: slot!.token });
    slots.seedLease("A", slot!.token, 5_000 + 30_000);
    expect(slots.lease("A")?.expiresAt).toBe(35_000);
    await first.fireAlarm();
    expect(first.container.signal).toHaveBeenCalledWith(15);
    expect(slots.lease("A")?.expiresAt).toBe(5_000 + graceMs);
    vi.setSystemTime(5_000 + graceMs - 1);
    expect((await second.submit()).status).toBe(429);
  });

  it("SIGTERM 后的强制销毁宽限覆盖终态回调最坏耗时、在途进度和子进程退出", () => {
    expect(graceMs).toBeGreaterThanOrEqual(terminalCallbackBudgetMs + progressCallbackBudgetMs + killGraceMs + 10_000);
  });

  it("上限无效或协调者不可用时不绕过并发控制", async () => {
    const slots = coordinator("0");
    const { send, container } = setup(undefined, slots);
    expect((await send()).status).toBe(503);
    slots.get.mockImplementationOnce(() => { throw new Error(); });
    expect((await send()).status).toBe(503);
    expect(container.start).not.toHaveBeenCalled();
  });
});

// 端口只暂存请求，收到宿主持久受理后的指令才开始。每次闹钟都重建宿主。
function managed(slots = coordinator("4"), realExecution = false) {
  const host = setup(undefined, slots);
  const job = {
    job_id: "作业", render_id: host.ctx.id.name!, kind: "probe", timeout_ms: 900_000,
    callback_url: "https://example.invalid/cb?signature=private", callback_token: "x".repeat(32),
    asset_urls: { source: "https://example.invalid/movie?private" },
  };
  const send = () => host.send(request(JSON.stringify(job)));
  const result: Terminal = { event: "done", data: { kind: "probe", outputs: {}, timings: { total_ms: 123 } } };
  const start = vi.fn(async (): Promise<Terminal> => result);
  const delivery = vi.fn(async (_job: Job, _result: Terminal, until: number): Promise<Delivery> =>
    Date.now() < until ? "sent" : "exhausted");
  const machine = createExecution(new Map(), realExecution
    ? (job, until) => runJob(job, { workRoot: "/tmp/jobs", maxAssetBytes: 1024 }, new AbortController().signal, until)
    : start, delivery);
  const prepare = vi.fn(async (req: Request) => {
    const parsed = parseJob(await req.json(), false);
    return new Response(null, { status: machine.prepare(parsed, req.headers) });
  });
  const commands: { path: string; headers: Headers; status?: string }[] = [];
  const port: ContainerPort = {
    async fetch(url, init) {
      const path = new URL(url).pathname;
      const headers = new Headers(init?.headers);
      const log: (typeof commands)[number] = { path, headers };
      commands.push(log);
      if (!host.container.running) throw new Error("进程已退出");
      if (path === "/healthz") return host.health();
      if (path === "/prepare") return prepare(init as Request);
      if (path === "/run") return host.run(init as Request);
      const report = machine.command(path, headers);
      if (!report) return new Response(null, { status: 409 });
      log.status = report.status;
      return Response.json(report);
    },
  };
  host.container.getTcpPort.mockReturnValue(port);
  const notify = vi.spyOn(globalThis, "fetch").mockClear().mockResolvedValue(new Response(null, { status: 204 }));
  return { ...host, job, send, result, prepare, start, delivery, notify, commands, port, machine };
}

describe("宿主回收与异常退出", () => {
  it("正常送达后主动销毁，即使监视器先于销毁确认报错也不误报", async () => {
    const h = managed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.container.destroy.mockImplementationOnce(async () => {
      h.container.running = false;
      h.monitor.reject(new Error("主动销毁"));
      await Promise.resolve();
    });
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.commands.at(-1)).toMatchObject({ path: "/status", status: "sent" });
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(h.notify).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("运行中异常退出仍记录错误，等待后补发失败通知并按退避重试", async () => {
    const h = managed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.start.mockReturnValueOnce(new Promise(() => {}));
    h.notify.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await h.send()).status).toBe(202);
    await h.objects.get(h.job.render_id)!.alarm();
    expect(h.start).toHaveBeenCalledOnce();
    h.container.running = false;
    h.monitor.reject(new Error(h.job.callback_url));
    await Promise.resolve();
    expect(log).toHaveBeenCalledExactlyOnceWith({ render_id: h.job.render_id, reason: "容器异常退出" });
    await h.fireAlarm();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.alarm()).toBe(Date.now() + 60_000);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.alarm()).toBe(Date.now() + 10_000);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledTimes(2);
    for (const [input] of h.notify.mock.calls) {
      const req = input as Request;
      expect(req.url).toBe(h.job.callback_url.replace("/cb", "/cb/failed"));
      expect(await req.json()).toMatchObject({ code: "internal", retryable: true, render_id: h.job.render_id });
    }
  });

  it("同一宿主回收后再收单，旧监视器迟到也只记录新作业的异常退出", async () => {
    const h = managed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await h.send()).status).toBe(202);
    const instance = h.objects.get(h.job.render_id)!;
    await instance.alarm();
    vi.setSystemTime(h.alarm()!);
    await instance.alarm();
    expect(h.container.destroy).toHaveBeenCalledOnce();
    // 同一标识要等去重期结束才会重新受理。新进程有独立的暂存区和监视器。
    vi.setSystemTime(h.alarm()!);
    await instance.alarm();
    const next = Promise.withResolvers<void>();
    h.container.monitor.mockReturnValueOnce(next.promise);
    const execution = createExecution(new Map(), h.start, h.delivery);
    vi.spyOn(h.machine, "prepare").mockImplementation(execution.prepare);
    vi.spyOn(h.machine, "command").mockImplementation(execution.command);
    h.start.mockReturnValueOnce(new Promise(() => {}));
    h.job.job_id = "下一份作业";
    expect((await h.send()).status).toBe(202);
    expect(h.objects.get(h.job.render_id)).toBe(instance);
    await instance.alarm();
    expect(h.container.start).toHaveBeenCalledTimes(2);
    expect(h.start).toHaveBeenCalledTimes(2);
    expect(h.commands.at(-1)).toMatchObject({ path: "/advance", status: "running" });
    h.monitor.reject(new Error("上一轮销毁"));
    await Promise.resolve();
    expect(log).not.toHaveBeenCalled();
    h.container.running = false;
    next.reject(new Error("新进程退出"));
    await Promise.resolve();
    expect(log).toHaveBeenCalledExactlyOnceWith({ render_id: h.job.render_id, reason: "容器异常退出" });
  });

  it("已有终态但销毁失败，随后自行退出仍记录错误", async () => {
    const h = managed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.container.destroy.mockRejectedValueOnce(new Error("销毁未确认"));
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(h.container.running).toBe(true);
    h.container.running = false;
    h.monitor.reject(new Error("进程退出"));
    await Promise.resolve();
    expect(log).toHaveBeenCalledExactlyOnceWith({ render_id: h.job.render_id, reason: "容器异常退出" });
  });

  it("尚无终态时强制销毁与异常退出同时发生，仍记录错误并安排失败补发", async () => {
    const h = managed();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await h.send()).status).toBe(202);
    const instance = h.objects.get(h.job.render_id)!;
    // 执行标识丢失时必须先销毁，再生成兜底失败，不能拿后写的失败掩盖退出。
    vi.spyOn(h.port, "fetch").mockResolvedValueOnce(new Response(null, { status: 409 }));
    h.container.destroy.mockImplementationOnce(async () => {
      h.container.running = false;
      h.monitor.reject(new Error("进程退出"));
    });
    await instance.alarm();
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith({ render_id: h.job.render_id, reason: "容器异常退出" });
    expect(h.alarm()).toBe(Date.now() + 60_000);
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe("持久受理与终态补偿", () => {
  // Node 允许 error，workerd 的 Request 和绑定 fetch 在请求到达服务之前就会拒绝它。
  // 同时保留默认的 follow，避免只模拟一种合法取值而漏掉误跟随。
  class WorkerRequest extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      if (this.redirect !== "manual" && this.redirect !== "follow") throw new TypeError("Invalid redirect value");
    }
  }

  it("按 workerd 构造端口请求，第一次闹钟就能启动", async () => {
    const h = managed();
    const port = h.port.fetch.bind(h.port);
    vi.spyOn(h.port, "fetch").mockImplementation(async (url, init) => {
      const req = init instanceof Request ? init : new WorkerRequest(url, init);
      return port(url, req);
    });
    vi.stubGlobal("Request", WorkerRequest);
    try {
      expect((await h.send()).status).toBe(202);
      await h.fireAlarm();
      expect(h.commands.slice(-2).map(c => c.path)).toEqual(["/status", "/advance"]);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("容器耗尽后按 workerd 构造补发请求，遇到 302 不跟随，退避后重发原终态", async () => {
    const h = managed();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.delivery.mockResolvedValue("exhausted");
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    expect(h.start).toHaveBeenCalledOnce();
    await h.fireAlarm();
    expect(h.delivery).toHaveBeenCalledOnce();
    expect(h.commands.at(-1)).toMatchObject({ path: "/status", status: "exhausted" });
    const saved = (await h.ctx.storage.get<Receipt>("receipt"))!;
    expect(saved.execution).toBeUndefined();
    expect(saved.result).toEqual(h.result);
    expect(saved.retryAt).toBe(Date.now() + 10_000);
    expect(h.alarm()).toBe(saved.retryAt);
    expect(h.notify).not.toHaveBeenCalled();

    // 只在补发阶段模拟 workerd，避免端口构造失败掩盖补发回归。
    vi.stubGlobal("Request", WorkerRequest);
    try {
      // 对照修复前的选项。凭据有效，但构造请求就失败，根本到不了全局 fetch。
      expect(await attempt(h.job, h.result.event, h.result.data, saved.history[0]!.expiresAt, "error")).toBe("exhausted");
      expect(h.notify).not.toHaveBeenCalled();
      h.notify.mockResolvedValueOnce(new Response(null, {
        status: 302, headers: { Location: "https://other.invalid/redirect" },
      }));
      await h.fireAlarm();
      expect(h.notify).toHaveBeenCalledOnce();
      expect((h.notify.mock.calls[0]![0] as Request).redirect).toBe("manual");
      expect(log.mock.calls).toEqual([[{ render_id: h.job.render_id, reason: "宿主补发失败" }]]);
      expect(h.alarm()).toBe(Date.now() + 20_000);
      await h.fireAlarm();
      expect(h.notify).toHaveBeenCalledTimes(2);
      for (const [input, init] of h.notify.mock.calls) {
        const req = input as Request;
        expect(init?.redirect ?? req.redirect).toBe("manual");
        expect(req.url).toBe(h.job.callback_url.replace("/cb", "/cb/done"));
        expect(await req.json()).toMatchObject(h.result.data);
      }
      expect((await h.ctx.storage.get<Receipt>("receipt"))!.target).toBeUndefined();
      expect(log).toHaveBeenCalledOnce();
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("查询异常只记录标识和固定原因，下次闹钟仍可启动", async () => {
    const h = managed();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    await h.send();
    vi.spyOn(h.port, "fetch").mockRejectedValueOnce(new Error(h.job.callback_url));
    await h.fireAlarm();
    expect(log.mock.calls).toEqual([[{ render_id: h.job.render_id, reason: "/status 请求失败" }]]);
    expect(h.start).not.toHaveBeenCalled();
    expect(h.alarm()).toBe(Date.now() + 5_000);
    await h.fireAlarm();
    expect(h.start).toHaveBeenCalledOnce();
  });

  it("强杀后宿主重建仍用原令牌签名补发一次失败", async () => {
    const h = managed();
    h.start.mockReturnValueOnce(new Promise(() => {}));
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    h.container.running = false;
    await h.fireAlarm();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.alarm()).toBe(Date.now() + 60_000);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    const req = h.notify.mock.calls[0]![0] as Request;
    expect(req.url).toBe(h.job.callback_url.replace("/cb", "/cb/failed"));
    const body = await req.text();
    const { createHmac } = await import("node:crypto");
    expect(req.headers.get("X-Studio-Signature")).toBe(createHmac("sha256", h.job.callback_token)
      .update(req.headers.get("X-Studio-Timestamp") + "." + body).digest("hex"));
    expect(JSON.parse(body)).toMatchObject({ code: "internal", retryable: true, render_id: h.job.render_id });
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.alarm()).toBeUndefined();
  });

  it("正常送达不补发，重建后重派只重发原终态", async () => {
    const h = managed();
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.delivery).toHaveBeenCalledOnce();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.container.running).toBe(false);
    h.objects.clear();
    expect((await h.send()).status).toBe(409);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject(h.result.data);
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.prepare).toHaveBeenCalledOnce();
    expect(h.container.start).toHaveBeenCalledOnce();
  });

  it("容器重试耗尽，宿主重建后按退避补送原成功结果", async () => {
    const h = managed();
    h.delivery.mockResolvedValue("exhausted");
    h.notify.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.container.running).toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
    const first = h.alarm()! - Date.now();
    expect(first).toBeGreaterThan(0);
    await h.fireAlarm();
    expect(h.alarm()! - Date.now()).toBeGreaterThan(first);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledTimes(2);
    for (const [req] of h.notify.mock.calls) {
      expect(await (req as Request).json()).toMatchObject(h.result.data);
    }
    expect(JSON.stringify(await h.ctx.storage.get("receipt"))).not.toContain("private");
    expect(JSON.stringify(await h.ctx.storage.get("receipt"))).not.toContain(h.job.callback_token);
  });

  it("结果持久化后容器死亡也不能把成功改成失败", async () => {
    const h = managed();
    h.delivery.mockReturnValueOnce(new Promise(() => {}));
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    h.container.running = false;
    await h.fireAlarm();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject(h.result.data);
  });

  it("永久拒绝后停止补发并清除凭据", async () => {
    const h = managed();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.notify.mockResolvedValue(new Response(null, { status: 410 }));
    await h.send();
    h.container.running = false;
    await h.fireAlarm();
    await h.fireAlarm();
    expect(JSON.stringify(await h.ctx.storage.get("receipt"))).not.toContain("private");
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([[{ render_id: h.job.render_id, reason: "宿主补发被拒绝" }]]);
    expect(h.alarm()).toBeUndefined();
  });

  it("从派发算满二十五分钟停止补发并回收去重记录", async () => {
    const h = managed();
    h.notify.mockResolvedValue(new Response(null, { status: 429 }));
    await h.send();
    h.container.running = false;
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    vi.setSystemTime(1_500_000);
    await new RenderContainer(h.ctx, h.env).alarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(JSON.stringify(await h.ctx.storage.get("receipt"))).not.toContain("private");
    await h.fireAlarm();
    expect(await h.ctx.storage.get("receipt")).toBeUndefined();
    expect(h.alarm()).toBeUndefined();
  });

  it("冷启动超过四十秒返回可重试且不执行，预热后重派只执行一次", async () => {
    const h = managed(coordinator("1"), true);
    vi.mocked(probeForCallback).mockClear();
    h.health.mockImplementation(() => new Promise(() => {}));
    const response = vi.fn();
    const pending = h.send().then(r => response(r.status));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(response).toHaveBeenCalledWith(503);
    await pending;
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
    expect(probeForCallback).not.toHaveBeenCalled();
    h.health.mockResolvedValue(Response.json({ busy: 0 }));
    expect((await h.send()).status).toBe(202);
    h.objects.clear();
    expect((await h.send()).status).toBe(409);
    await h.fireAlarm();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(probeForCallback).toHaveBeenCalledOnce();
    expect(h.delivery).toHaveBeenCalledOnce();
    expect(h.delivery.mock.calls[0]![1].event).toBe("done");
    expect(h.container.start).toHaveBeenCalledOnce();
  });

  it("转发超时后迟到的暂存响应不能启动作业", async () => {
    const h = managed();
    const pending = Promise.withResolvers<Response>();
    h.prepare.mockReturnValueOnce(pending.promise);
    const status = vi.fn();
    void h.send().then(r => status(r.status));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(status).toHaveBeenCalledWith(503);
    pending.resolve(new Response(null, { status: 202 }));
    await h.fireAlarm();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("名额申请卡住四十秒后迟到的许可不能启动容器", async () => {
    const h = managed();
    const grant = Promise.withResolvers<Response>();
    const remote = h.env.SLOTS.get({ name: "global" });
    vi.spyOn(remote, "fetch").mockReturnValueOnce(grant.promise);
    vi.mocked(h.env.SLOTS.get).mockReturnValueOnce(remote);
    const status = vi.fn();
    void h.send().then(r => status(r.status));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(status).toHaveBeenCalledWith(503);
    grant.resolve(new Response(null, { status: 204 }));
    await h.fireAlarm();
    expect(h.container.start).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it("受理事务内写入超过预算回滚，重派只启动一次", async () => {
    const h = managed();
    const transaction = h.ctx.storage.transaction.bind(h.ctx.storage);
    vi.spyOn(h.ctx.storage, "transaction").mockImplementationOnce(run => transaction(async txn => {
      return run({
        put: txn.put,
        async setAlarm(ms) {
          await txn.setAlarm(ms);
          vi.setSystemTime(40_000);
        },
      });
    }));
    expect((await h.send()).status).toBe(503);
    expect(await h.ctx.storage.get("receipt")).toBeUndefined();
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    expect(h.start).toHaveBeenCalledOnce();
  });

  it("接近九百秒时已确认送达的结果不再补发", async () => {
    const h = managed();
    const sent = Promise.withResolvers<Delivery>();
    h.delivery.mockReturnValueOnce(sent.promise);
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.commands.at(-1)?.status).toBe("sending");
    vi.setSystemTime(892_000);
    sent.resolve("sent");
    await h.fireAlarm();
    expect(h.commands.at(-1)?.status).toBe("sent");
    expect(h.delivery).toHaveBeenCalledOnce();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.container.running).toBe(false);
  });

  it("第八百九十二秒不抢跑，执行超时且容器耗尽后补送超时终态", async () => {
    const h = managed(coordinator("1"), true);
    vi.mocked(probeForCallback).mockImplementationOnce(async (_, signal) =>
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
    h.delivery.mockResolvedValueOnce("exhausted");
    await h.send();
    await h.fireAlarm();
    await vi.advanceTimersByTimeAsync(892_000);
    expect(h.notify).toHaveBeenCalledOnce();
    expect((h.notify.mock.calls[0]![0] as Request).url).toContain("/progress");
    h.notify.mockClear();
    await h.fireAlarm();
    expect(h.container.running).toBe(true);
    expect(h.delivery).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.delivery.mock.calls[0]![1]).toMatchObject({ event: "failed", data: { code: "timeout" } });
    await h.fireAlarm();
    expect(h.container.running).toBe(false);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "timeout", retryable: true });
  });

  it("原地址过期后重派不续命，换新凭据仍能取得原终态", async () => {
    const h = managed();
    await h.send();
    await h.fireAlarm();
    expect(h.delivery).toHaveBeenCalledOnce();
    await h.fireAlarm();
    vi.setSystemTime(1_500_000);
    expect((await h.send()).status).toBe(409);
    expect(h.alarm()).toBe(86_400_000);
    expect(h.notify).not.toHaveBeenCalled();
    h.job.callback_token = "y".repeat(32);
    expect((await h.send()).status).toBe(409);
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject(h.result.data);
    expect(h.start).toHaveBeenCalledOnce();
  });

  it("实例已被替换且没有原暂存作业时销毁后等待再回报内部失败", async () => {
    const h = managed();
    h.start.mockReturnValueOnce(new Promise(() => {}));
    await h.send();
    await h.fireAlarm();
    h.container.getTcpPort.mockReturnValue({ async fetch() { return new Response(null, { status: 409 }); } });
    await h.fireAlarm();
    expect(h.container.running).toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
    await h.fireAlarm();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "internal" });
    expect(h.start).toHaveBeenCalledOnce();
  });
});

describe("第三轮预热和终态回收", () => {
  it.each(["端口不通", "暂存失败"])("%s时重建重派不延长首次预热，满六十秒归还后重新申请", async fault => {
    const slots = coordinator("1");
    const h = managed(slots);
    if (fault === "端口不通") h.health.mockImplementation(() => new Promise(() => {}));
    else h.prepare.mockRejectedValue(new Error("暂存失败"));
    const first = h.send();
    await vi.advanceTimersByTimeAsync(40_000);
    expect((await first).status).toBe(503);
    const original = slots.lease(h.job.render_id);
    expect(original).toBeDefined();
    h.objects.clear();
    const retry = h.send();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(h.alarm()).toBe(60_000);
    const renewed = slots.lease(h.job.render_id)!;
    expect(renewed.token).toBe(original!.token);
    expect(renewed.expiresAt).toBe(original!.expiresAt);
    expect(original!.generation).toBe(1);
    expect(renewed.generation).toBe(2);
    expect(h.container.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    if (h.alarm() !== undefined) await h.fireAlarm();
    expect((await retry).status).toBe(503);
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(h.start).not.toHaveBeenCalled();
    expect(slots.lease(h.job.render_id)).toBeUndefined();
    h.health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    h.prepare.mockImplementationOnce(async req =>
      new Response(null, { status: h.machine.prepare(parseJob(await req.json(), false), req.headers) }));
    expect((await h.send()).status).toBe(202);
    expect(slots.lease(h.job.render_id)!.token).not.toBe(original!.token);
  });

  it("到期重派先于闹钟也必须销毁再申请", async () => {
    const h = managed();
    h.prepare.mockRejectedValueOnce(new Error("暂存失败"));
    expect((await h.send()).status).toBe(503);
    vi.setSystemTime(60_000);
    h.objects.clear();
    expect((await h.send()).status).toBe(202);
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(h.container.start).toHaveBeenCalledTimes(2);
  });

  it("升级后旧标识撤销超过四十秒仍挡住无期限迟到申请", async () => {
    const slots = coordinator("1");
    const h = managed(slots);
    const old = { renderId: h.job.render_id, token: "旧标识" };
    await h.ctx.storage.put("slot", old);
    slots.seedLease(old.renderId, old.token, 1_920_000);
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    await h.fireAlarm();
    vi.setSystemTime(45_001);
    await slots.collect();
    expect(slots.revoked()).toBe(1);
    const late = await slots.get().fetch(new Request("https://slots.internal/acquire", {
      method: "POST", body: JSON.stringify({ ...old, expiresAt: 1_920_000 }),
    }));
    expect(late.status).toBe(429);
    expect(slots.lease(old.renderId)).toBeUndefined();
    vi.setSystemTime(3_600_000);
    await slots.collect();
    expect(slots.revoked()).toBe(0);
  });

  it("成功通知发出后容器随即退出，接收方延迟处理仍保留成功", async () => {
    const slots = coordinator("1");
    const h = managed(slots);
    h.delivery.mockImplementation((job, result, until) => callback(job, result.event, result.data, until));
    // 接收方以实际提交顺序判重。成功请求已到达，但处理比宿主首次查询慢，失败请求可立即提交。
    let accepted: unknown;
    h.notify.mockImplementation(async input => {
      const req = input as Request;
      const body = await req.json();
      if (new URL(req.url).pathname === "/cb/done") {
        setTimeout(() => { accepted ??= body; }, 20_000);
        return new Promise<Response>(() => {}); // 容器退出，收不到回包。
      }
      accepted ??= body;
      return new Response(null, { status: 204 });
    });
    await h.send();
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect((await h.ctx.storage.get<Receipt>("receipt"))!.result).toBeUndefined();
    h.container.running = false;
    await h.fireAlarm();
    expect(accepted).toBeUndefined();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(slots.lease(h.job.render_id)).toBeUndefined();
    const due = Date.now() + 60_000;
    expect((await h.ctx.storage.get<Receipt>("receipt"))!.retryAt).toBe(due);
    await vi.advanceTimersByTimeAsync(10_000);
    h.objects.clear();
    h.job.callback_token = "b".repeat(32);
    expect((await h.send()).status).toBe(409);
    await h.fireAlarm();
    expect(h.alarm()).toBe(due);
    expect(h.notify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
    await new RenderContainer(h.ctx, h.env).alarm();
    expect(h.alarm()).toBe(due);
    expect(h.notify).toHaveBeenCalledOnce();
    expect(accepted).toMatchObject({ render_id: h.job.render_id, ...h.result.data });
    await h.fireAlarm();
    expect(Date.now()).toBe(due);
    expect(h.notify.mock.calls.map(([input]) => new URL((input as Request).url).pathname))
      .toEqual(["/cb/done", "/cb/failed"]);
    expect(accepted).toMatchObject({ render_id: h.job.render_id, ...h.result.data });
  });

  it("等待期内凭据将过期，提前到剩余一次请求时间补发内部失败", async () => {
    const h = managed();
    await h.send();
    h.container.running = false;
    vi.setSystemTime(1_460_000);
    await h.fireAlarm();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.alarm()).toBe(1_495_000);
    await h.fireAlarm();
    expect(Date.now()).toBe(1_495_000);
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "internal" });
  });

  it("丢失执行标识且销毁失败时不得提前补发内部失败", async () => {
    const h = managed();
    await h.send();
    h.container.getTcpPort.mockReturnValue({ async fetch() { return new Response(null, { status: 409 }); } });
    h.container.destroy.mockRejectedValueOnce(new Error("销毁未确认"));
    await expect(h.fireAlarm()).rejects.toThrow("销毁未确认");
    expect(h.notify).not.toHaveBeenCalled();
    expect((await h.ctx.storage.get<Receipt>("receipt"))!.result).toBeUndefined();
    await h.fireAlarm();
    expect(h.container.running).toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "internal" });
  });

  it("永久拒绝的回执带回原终态且宿主不补发", async () => {
    const h = managed();
    h.delivery.mockResolvedValueOnce("rejected");
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    const saved = await h.ctx.storage.get<Receipt>("receipt");
    expect(saved!.result).toEqual(h.result);
    expect(saved!.history[0]!.rejected).toBe(true);
    expect(saved!.target).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.alarm()).toBe(86_400_000);
  });

  it("容器时钟快二十秒，作业正常启动并送达成功", async () => {
    const h = managed();
    h.delivery.mockImplementation((job, result, until) => callback(job, result.event, result.data, until));
    const fetch = h.port.fetch.bind(h.port);
    vi.spyOn(h.port, "fetch").mockImplementation(async (url, init) => {
      // 从暂存起模拟容器快钟，宿主计算受理和轮询时间时仍用自己的时钟。
      const hostTime = Date.now();
      vi.setSystemTime(hostTime + 20_000);
      try {
        return await fetch(url, init);
      } finally {
        vi.setSystemTime(hostTime);
      }
    });
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.commands.find(c => c.path === "/advance")!.headers.has("x-render-by")).toBe(false);
    await h.fireAlarm();
    expect(h.commands.at(-1)).toMatchObject({ path: "/status", status: "sent" });
    expect(h.notify).toHaveBeenCalledOnce();
    const request = h.notify.mock.calls[0]![0] as Request;
    expect(new URL(request.url).pathname).toBe("/cb/done");
    expect(await request.json()).toMatchObject({ render_id: h.job.render_id, ...h.result.data });
  });

  it("容器时钟慢二十秒，宿主确认未启动时迟到的启动指令仍被拒绝", async () => {
    const h = managed();
    await h.send();
    vi.setSystemTime(1_490_000);
    const fetch = h.port.fetch.bind(h.port);
    let late: Headers | undefined;
    let lateStatus: string | undefined;
    vi.spyOn(h.port, "fetch").mockImplementation(async (url, init) => {
      if (new URL(url).pathname === "/advance") {
        late = new Headers(init?.headers);
        throw new Error("指令滞留");
      }
      const response = await fetch(url, init);
      if (late) {
        // 宿主已查到暂存，指令才到达容器。只在容器处理该指令时模拟慢钟。
        const hostTime = Date.now();
        vi.setSystemTime(hostTime - 20_000);
        lateStatus = h.machine.command("/advance", late)?.status;
        vi.setSystemTime(hostTime);
      }
      return response;
    });
    await h.fireAlarm();
    expect(late?.has("x-render-by")).toBe(false);
    expect(h.alarm()).toBe(1_492_000);
    await h.fireAlarm();
    expect(lateStatus).toBe("prepared");
    expect(h.start).not.toHaveBeenCalled();
    expect(Date.now()).toBe(1_492_000);
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "timeout" });
  });

  it("窗口关闭前发出的暂存查询跨界返回须再次核实", async () => {
    const h = managed();
    await h.send();
    vi.setSystemTime(1_491_000);
    const fetch = h.port.fetch.bind(h.port);
    vi.spyOn(h.port, "fetch").mockImplementationOnce(async (url, init) => {
      const response = await fetch(url, init);
      vi.setSystemTime(1_492_000);
      return response;
    });
    await h.fireAlarm();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.alarm()).toBe(1_492_000);
    await h.fireAlarm();
    expect(h.commands.filter(c => c.path === "/status")).toHaveLength(2);
    expect(h.start).not.toHaveBeenCalled();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "timeout" });
  });

  it("启动指令丢失且窗口关闭仍暂存，立即通知超时并归还名额", async () => {
    const slots = coordinator("1");
    const h = managed(slots);
    await h.send();
    const fetch = h.port.fetch.bind(h.port);
    const port = vi.spyOn(h.port, "fetch").mockImplementation((url, init) => {
      if (new URL(url).pathname === "/advance") throw new Error("丢失");
      return fetch(url, init);
    });
    await h.fireAlarm();
    vi.setSystemTime(1_490_000);
    await h.fireAlarm();
    expect(port.mock.calls.filter(([url]) => new URL(url).pathname === "/advance")).toHaveLength(2);
    expect(h.alarm()).toBe(1_492_000);
    await h.fireAlarm();
    expect(h.commands.at(-1)).toMatchObject({ path: "/status", status: "prepared" });
    expect(h.start).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "timeout" });
    expect(Date.now()).toBeLessThan(1_500_000);
    expect(h.container.running).toBe(false);
    expect(slots.lease(h.job.render_id)).toBeUndefined();
  });
});

describe("第二轮故障恢复", () => {
  it("冷启动三十五秒后执行到时限前一毫秒仍成功", async () => {
    const h = managed(coordinator("1"), true);
    h.env.JOB_TIMEOUT_MS = "1000";
    h.health.mockImplementationOnce(async () => {
      vi.setSystemTime(35_000);
      return Response.json({ busy: 0 });
    });
    vi.mocked(probeForCallback).mockClear();
    expect((await h.send()).status).toBe(202);
    await h.fireAlarm();
    expect(Date.now()).toBe(35_000);
    await vi.advanceTimersByTimeAsync(899_998);
    await h.fireAlarm();
    expect(h.container.running).toBe(true);
    expect(h.delivery).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = { event: "done", data: { kind: "probe", probe: { width: 128 }, timings: { total_ms: 899_999 } } };
    expect(h.delivery.mock.calls[0]![1]).toMatchObject(result);
    await h.fireAlarm();
    expect(await h.ctx.storage.get("receipt")).toMatchObject({ result });
    expect(probeForCallback).toHaveBeenCalledOnce();
    expect(h.delivery).toHaveBeenCalledOnce();
  });

  it("兜底前结果已完成，只读查询恢复原终态", async () => {
    const h = managed();
    await h.send();
    await h.fireAlarm();
    vi.setSystemTime(1_100_000);
    vi.spyOn(h.port, "fetch").mockRejectedValueOnce(new Error("查询中断"));
    await h.fireAlarm();
    expect(h.container.running).toBe(true);
    expect(h.notify).not.toHaveBeenCalled();
    vi.setSystemTime(1_492_000);
    const index = h.commands.length;
    await h.fireAlarm();
    expect(h.commands[index]).toMatchObject({ path: "/status", status: "sent" });
    expect(await h.ctx.storage.get("receipt")).toMatchObject({ result: h.result });
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.commands.filter(c => c.path === "/advance")).toHaveLength(1);
  });

  it("临期查询暂存不得触发执行", async () => {
    const h = managed();
    await h.send();
    vi.setSystemTime(1_492_000);
    await h.fireAlarm();
    expect(h.commands.at(-1)).toMatchObject({ path: "/status", status: "prepared" });
    expect(h.start).not.toHaveBeenCalled();
    expect(await (h.notify.mock.calls[0]![0] as Request).json()).toMatchObject({ code: "timeout" });
  });

  it("凭据先到期也不抢占长作业", async () => {
    const h = managed();
    h.job.timeout_ms = 1_800_000;
    const done = Promise.withResolvers<Terminal>();
    h.start.mockReturnValueOnce(done.promise);
    await h.send();
    await h.fireAlarm();
    vi.setSystemTime(1_500_000);
    await h.fireAlarm();
    expect(h.container.running).toBe(true);
    expect(JSON.stringify(await h.ctx.storage.get("receipt"))).not.toContain("private");
    vi.setSystemTime(1_800_000);
    done.resolve(h.result);
    await h.fireAlarm();
    expect(await h.ctx.storage.get("receipt")).toMatchObject({ result: h.result });
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.container.running).toBe(false);
  });

  it.each(["提交前", "确认前"])("%s延迟越过双层等待只报未知", async point => {
    const h = managed();
    const gate = Promise.withResolvers<void>();
    h.inject(name => name === point ? gate.promise : undefined);
    const pending = h.send();
    await vi.advanceTimersByTimeAsync(41_000);
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "admission_unknown" });
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect((await h.send()).status).toBe(409);
    await h.fireAlarm();
    expect(h.start).toHaveBeenCalledOnce();
  });

  it("入口丢失对象确认只报未知", async () => {
    const h = managed();
    const object = new RenderContainer(h.ctx, h.env);
    const submit = object.fetch.bind(object);
    vi.spyOn(object, "fetch").mockImplementationOnce(async req => {
      await submit(req);
      return new Promise<Response>(() => {});
    });
    h.objects.set(h.job.render_id, object);
    const pending = h.send();
    await vi.advanceTimersByTimeAsync(40_000);
    expect((await pending).status).toBe(409);
    await h.fireAlarm();
    expect(h.start).toHaveBeenCalledOnce();
  });

  it("旧暂存迟到不能覆盖新代次", async () => {
    const h = managed();
    let late: Request | undefined;
    h.prepare.mockImplementationOnce(async req => {
      late = req;
      throw new Error("连接中断");
    });
    expect((await h.send()).status).toBe(503);
    h.objects.clear();
    expect((await h.send()).status).toBe(202);
    expect((await h.prepare(late!)).status).toBe(409);
    await h.fireAlarm();
    const headers = h.commands.find(c => c.path === "/advance")!.headers;
    expect(headers.get("x-render-attempt")).not.toBe(late!.headers.get("x-render-attempt"));
    expect(h.start).toHaveBeenCalledOnce();
  });

  it("旧记录核实忙闲后再答复", async () => {
    const h = managed();
    h.container.running = true;
    await h.ctx.storage.put("job", { deadline: 100_000 });
    h.health.mockRejectedValueOnce(new Error("无法确认"));
    expect(await (await h.send()).json()).toEqual({ code: "admission_unknown" });
    expect((await h.send()).status).toBe(409);
    expect(h.container.destroy).not.toHaveBeenCalled();
    h.health.mockResolvedValueOnce(Response.json({ busy: 0 }));
    expect((await h.send()).status).toBe(503);
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(await h.ctx.storage.get("job")).toBeUndefined();
    expect((await h.send()).status).toBe(202);
  });

  it("旧镜像空闲立即归还名额", async () => {
    const h = managed();
    h.prepare.mockResolvedValueOnce(new Response(null, { status: 404 }));
    h.health.mockImplementation(async () => Response.json({ busy: 0 }));
    expect((await h.send()).status).toBe(503);
    expect(h.container.destroy).toHaveBeenCalledOnce();
    expect(await h.ctx.storage.get("slot")).toBeUndefined();
    expect(h.alarm()).toBeUndefined();
    expect((await h.send()).status).toBe(202);
    expect(h.container.start).toHaveBeenCalledTimes(2);
  });

  it("预热复用标识且撤销先于申请仍生效", async () => {
    const h = managed();
    h.prepare.mockRejectedValueOnce(new Error("暂存中断"));
    await h.send();
    const slot = await h.ctx.storage.get<{ token: string }>("slot");
    h.inject(name => { if (name === "后/写入/slot") throw new Error("重建"); });
    expect((await h.send()).status).toBe(503);
    expect(await h.ctx.storage.get("slot")).toMatchObject({ token: slot!.token });
    h.inject();
    await h.fireAlarm();
    const remote = h.env.SLOTS.get({ name: "global" });
    const call = (action: string, token: string) => remote.fetch(new Request("https://slots.internal/" + action, {
      method: "POST", body: JSON.stringify({ renderId: h.job.render_id, token, expiresAt: Date.now() + 60_000 }),
    }));
    expect((await call("acquire", slot!.token)).status).toBe(429);
    expect((await call("release", "迟到")).status).toBe(204);
    expect((await call("acquire", "迟到")).status).toBe(429);
  });

  it("撤销记录分批清空后仍拒绝过期申请", async () => {
    const slots = coordinator("1");
    const call = (action: string, index: number) => slots.get().fetch(new Request("https://slots.internal/" + action, {
      method: "POST", body: JSON.stringify({
        renderId: "A", token: String(index), generation: 1, expiresAt: 90_000, by: 40_000,
      }),
    }));
    for (let i = 0; i < 65; i++) await call("release", i);
    expect(slots.revoked()).toBe(65);
    vi.setSystemTime(40_000);
    await slots.collect();
    expect(slots.revoked()).toBe(1);
    await slots.collect();
    expect(slots.revoked()).toBe(0);
    expect((await call("acquire", 1)).status).toBe(429);
  });

  it("退避换址立即补原终态", async () => {
    const h = managed();
    h.delivery.mockResolvedValueOnce("exhausted");
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.alarm()).toBeGreaterThan(Date.now());
    h.job.callback_url = "https://example.invalid/new";
    h.job.callback_token = "b".repeat(32);
    expect((await h.send()).status).toBe(409);
    expect(h.alarm()).toBe(Date.now());
    await h.fireAlarm();
    const req = h.notify.mock.calls[0]![0] as Request;
    expect(req.url).toBe(h.job.callback_url + "/done");
    expect(await req.json()).toMatchObject(h.result.data);
    expect(h.start).toHaveBeenCalledOnce();
  });

  it.each([204, 410])("旧凭据收到 %i 后轮换不可复活", async status => {
    const h = managed();
    const old = h.job.callback_token;
    h.notify.mockResolvedValueOnce(new Response(null, { status }));
    await h.send();
    h.container.running = false;
    await h.fireAlarm();
    await h.fireAlarm();
    if (status === 204) vi.setSystemTime(1_500_000);
    h.job.callback_token = "b".repeat(32);
    await h.send();
    await h.fireAlarm();
    h.job.callback_token = old;
    await h.send();
    const r = await h.ctx.storage.get<Receipt>("receipt");
    expect(r!.history[0]!.expiresAt).toBe(1_500_000);
    expect(!!r!.history[0]!.rejected).toBe(status === 410);
    expect(r!.target).toBeUndefined();
    expect(h.alarm()).toBe(86_400_000);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it("摘要满额不淘汰旧拒绝", async () => {
    const h = managed();
    h.notify.mockImplementation(async () => new Response(null, { status: 410 }));
    await h.send();
    h.container.running = false;
    await h.fireAlarm();
    await h.fireAlarm();
    for (let i = 1; i <= 32; i++) {
      h.job.callback_token = String(i).padStart(32, "0");
      await h.send();
      if (i < 32) await h.fireAlarm();
    }
    const r = await h.ctx.storage.get<Receipt>("receipt");
    expect(r!.history).toHaveLength(32);
    expect(r!.history.every(c => c.rejected)).toBe(true);
    expect(r!.target).toBeUndefined();
  });

  it("回退前排空补发并等满二十四小时", async () => {
    const h = managed();
    h.delivery.mockResolvedValueOnce("exhausted");
    await h.send();
    await h.fireAlarm();
    await h.fireAlarm();
    expect(h.container.running).toBe(false);
    expect(await h.ctx.storage.get("slot")).toBeUndefined();
    // 没有活跃容器时仍有补发。此时旧宿主只认 job，会删掉唯一的恢复闹钟。
    expect(await h.ctx.storage.get("job")).toBeUndefined();
    expect((await h.ctx.storage.get<Receipt>("receipt"))!.target).toBeDefined();
    await h.fireAlarm();
    expect(h.notify).toHaveBeenCalledOnce();
    vi.setSystemTime(86_399_999);
    expect((await h.send()).status).toBe(409);
    const r = await h.ctx.storage.get<Receipt>("receipt");
    expect(Object.keys(r!).sort()).toEqual(["forgetAt", "history", "jobDigest", "render_id", "result"]);
    expect(h.alarm()).toBe(86_400_000);
    await h.fireAlarm();
    expect(await h.ctx.storage.get("receipt")).toBeUndefined();
    expect(h.alarm()).toBeUndefined();
    expect(h.container.start).toHaveBeenCalledOnce();
  });

  it("归还确认中断先清理再分配", async () => {
    const h = managed();
    h.prepare.mockRejectedValueOnce(new Error("暂存中断"));
    await h.send();
    const old = await h.ctx.storage.get<{ token: string }>("slot");
    h.inject(name => { if (name === "前/删除/slot") throw new Error("归还后中断"); });
    await expect(h.fireAlarm()).rejects.toThrow("归还后中断");
    h.inject();
    expect(await h.ctx.storage.get("slot")).toMatchObject({ token: old!.token, releasing: true });
    expect((await h.send()).status).toBe(503);
    expect(await h.ctx.storage.get("slot")).toBeUndefined();
    expect((await h.send()).status).toBe(202);
    expect((await h.ctx.storage.get<{ token: string }>("slot"))!.token).not.toBe(old!.token);
  });

  it("重复指令由真实状态机判重", async () => {
    const h = managed();
    await h.send();
    await h.fireAlarm();
    const headers = h.commands.find(c => c.path === "/advance")!.headers;
    const url = "http://localhost:8080/advance";
    // 迟到的副本仍在作业启动窗口内，只能由状态机判重。
    vi.setSystemTime(Date.now() + 20_000);
    await h.port.fetch(url, { headers });
    const wrong = new Headers(headers);
    wrong.set("x-render-attempt", "different");
    expect((await h.port.fetch(url, { headers: wrong })).status).toBe(409);
    expect(h.commands.filter(c => c.path === "/advance")).toHaveLength(3);
    expect(h.start).toHaveBeenCalledOnce();
  });

  it.each(["done", "failed"] as const)("读写隔离且逐次中断后只启动一次并送达正确的 %s 终态", async event => {
    const { storage } = setup().ctx;
    const value = { nested: { count: 1 } };
    await storage.put("copy", value);
    value.nested.count++;
    const read = await storage.get<typeof value>("copy");
    expect(read!.nested.count).toBe(1);
    read!.nested.count++;
    expect(await storage.get("copy")).toEqual({ nested: { count: 1 } });

    function scenario() {
      const h = managed();
      const expected: Terminal = event === "done" ? h.result
        : { event, data: new JobError("compose_failed").payload() };
      h.start.mockResolvedValue(expected);
      h.delivery.mockImplementation((job, result, until) => callback(job, result.event, result.data, until));
      return { ...h, expected };
    }
    const baseline = scenario();
    await baseline.send();
    await baseline.fireAlarm();
    await baseline.fireAlarm();
    await baseline.fireAlarm();
    const points = baseline.points.slice();
    for (let index = 1; index <= points.length; index++) {
      vi.setSystemTime(0);
      const h = scenario();
      let interrupted = false;
      h.inject((point, n) => {
        if (n !== index) return;
        interrupted = true;
        throw new Error(point);
      });
      const response = await h.send();
      if (!await h.ctx.storage.get("receipt")) {
        h.objects.clear();
        expect((await h.send()).status).toBe(202);
      } else {
        expect(response.status).not.toBe(503);
      }
      for (let i = 0; i < 8 && h.alarm() !== undefined; i++) {
        try {
          await h.fireAlarm();
        } catch (error) {
          expect((error as Error).message).toBe(points[index - 1]);
          // 模拟平台对抛错闹钟的重投，不依赖进程内对象。
          await new RenderContainer(h.ctx, h.env).alarm();
        }
      }
      expect(interrupted, points[index - 1]).toBe(true);
      const point = index + " " + points[index - 1];
      expect(h.start, point).toHaveBeenCalledOnce();
      expect(h.delivery, point).toHaveBeenCalledOnce();
      expect(h.notify, point).toHaveBeenCalledOnce();
      const message = h.notify.mock.calls[0]![0] as Request;
      expect(message.url, point).toBe(h.job.callback_url.replace("/cb", "/cb/" + event));
      expect(await message.json(), point).toEqual({
        job_id: h.job.job_id, render_id: h.job.render_id, ...h.expected.data,
      });
      expect(await h.ctx.storage.get("receipt")).toBeUndefined();
      expect(await h.ctx.storage.get("slot")).toBeUndefined();
      expect(h.container.running).toBe(false);
    }
  });
});
