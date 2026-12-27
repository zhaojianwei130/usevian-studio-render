import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { RenderContainer, RenderSlots } from "../../deploy/cloudflare/worker.ts";
import { graceMs } from "../../deploy/cloudflare/container.ts";
import { progressCallbackBudgetMs, terminalCallbackBudgetMs } from "../../src/jobs/callback.ts";
import { killGraceMs } from "../../src/lib/media-process.ts";
import type { ContainerPort, Env, RenderContext, SlotsContext } from "../../deploy/cloudflare/types.d.ts";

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
  const state = new Map<string, unknown>();
  let pending = Promise.resolve();
  const ctx: SlotsContext = {
    storage: {
      transaction(run) {
        const result = pending.then(() => run({
          async get<T>(key: string) { return structuredClone(state.get(key)) as T | undefined; },
          async put(key, value) { state.set(key, structuredClone(value)); },
        }));
        pending = result.then(() => {}, () => {});
        return result;
      },
    },
  };
  return {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn(() => new RenderSlots(ctx, { MAX_INSTANCES: max })),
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
  const ctx: RenderContext = {
    id: { name: renderId },
    container,
    storage: {
      async get<T>(name: string) { return state.get(name) as T | undefined; },
      async put(name, value) { state.set(name, value); },
      async delete(name) { return state.delete(name); },
      async setAlarm(ms) { alarmAt = ms; },
      async deleteAlarm() { alarmAt = undefined; },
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
    await vi.advanceTimersByTimeAsync(alarmAt - Date.now());
    alarmAt = undefined;
    // 模拟两次轮询之间对象被回收，不能依赖原实例的内存。
    const instance = new RenderContainer(ctx, env);
    objects.set(ctx.id.name!, instance);
    return instance.alarm();
  }
  const submit = () => send(request(JSON.stringify({ render_id: renderId })));
  return { submit, send, env, ctx, objects, container, health, run, namespace, monitor, fireAlarm, alarm: () => alarmAt };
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
    await slots.get().fetch(new Request("https://slots.internal/acquire", {
      method: "POST", body: JSON.stringify({ ...slot, expiresAt: 5_000 + 30_000 }),
    }));
    await first.fireAlarm();
    expect(first.container.signal).toHaveBeenCalledWith(15);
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
