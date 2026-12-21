# R1-L11：Cloudflare Containers 宿主 Worker 与部署配置

## 背景

产品负责人决定把渲染服务部署到 Cloudflare Containers。现在仓库只有 `Dockerfile` 和 Node 服务（`src/server/server.ts`：`GET /healthz`、`POST /run`，`x-render-key` 鉴权，收下作业即回 202，之后异步执行并回调；每个进程同时最多 `MAX_JOBS` 个作业，默认 1）。缺一个宿主 Worker 把请求转进容器，以及 `wrangler` 配置。

本任务**只写代码和配置，不部署**。部署由总负责人执行。

## 你负责的路径

- `deploy/cloudflare/**`（新建）：宿主 Worker 源码、`wrangler.jsonc`、类型声明、说明文档
- `test/deploy/**`（新建）：宿主 Worker 的单元测试
- `tsconfig.json`：只在需要时把 `deploy/` 纳入类型检查（不要把它打进容器的 `dist/`）
- `NOTICE`：只追加，不删改
- `README.md`：只追加一节「部署到 Cloudflare」

## 不加依赖

不要用 `@cloudflare/containers` 或 `@cloudflare/workers-types` 包（运行环境没有网络，依赖由总负责人维护）。直接用 Durable Object 上的容器接口，自己写最小的类型声明，放在 `deploy/cloudflare/types.d.ts`，并注明「按 Cloudflare Containers 文档的 `ctx.container` 接口手写，部署前由总负责人核对」：

- `ctx.container.running: boolean`
- `ctx.container.start(options?: { env?: Record<string, string>; enableInternet?: boolean; entrypoint?: string[] }): void`
- `ctx.container.monitor(): Promise<void>`（容器退出时 resolve，异常退出时 reject）
- `ctx.container.destroy(error?: unknown): Promise<void>`
- `ctx.container.signal(signo: number): void`
- `ctx.container.getTcpPort(port: number): { fetch(url: string | URL, init?: RequestInit | Request): Promise<Response> }`
- `ctx.storage.setAlarm(ms)`、`alarm()` 处理函数

## 要做的

1. **宿主 Worker（`deploy/cloudflare/worker.ts`）**
   - `GET /healthz`：Worker 自身健康，不启动容器。
   - `POST /run`：
     1. 先在 Worker 里用常数时间比较校验 `x-render-key`（Worker 密钥 `RENDER_KEY`），不对就 401，**不启动容器**，避免未鉴权的请求产生费用。
     2. 读请求体（限制大小，例如 1 MiB，超出 413），只解析出 `render_id`（字符串、长度和字符集受限，不合法 400）；其余校验交给容器里的服务。
     3. 用 `RENDER.idFromName(render_id)` 找到这个作业的 Durable Object，把原请求（同样的头和体）转过去。同一个 `render_id` 重复提交落到同一个实例，由容器返回 409。
   - 其他路径 404。
2. **Durable Object `RenderContainer`（同文件或 `container.ts`）**
   - 收到 `/run`：容器没在跑就 `start`，传入环境变量 `RENDER_KEY`、`PORT=8080`、`MAX_JOBS=1`，`enableInternet: true`（要下载签名地址、上传、回调）。不要传 `ALLOW_HTTP`。
   - 等待端口就绪：对 `getTcpPort(8080)` 轮询 `/healthz`，有上限（例如 60 秒，指数退避），超时返回 503 并销毁容器。
   - 转发 `/run`，把容器的状态码和响应体原样返回。
   - 容器收下作业（202）后，设 alarm 每 30 秒查一次 `/healthz`：`busy > 0` 就继续；`busy = 0` 就 `destroy()` 容器并停止 alarm。作业有总时限（可配置，默认 30 分钟），超时发 SIGTERM，等 30 秒后 `destroy()`。目的是：作业跑完就不再计费，同时 DO 在作业期间保持活着。
   - `monitor()` 发现容器异常退出时记录日志（只记 `render_id` 和原因，不记清单内容和地址）。
3. **`deploy/cloudflare/wrangler.jsonc`**
   - `name`: `usevian-studio-render`；`main`: `worker.ts`；`compatibility_date` 用一个 2026 年下半年的日期。
   - `containers`: `[{ "class_name": "RenderContainer", "image": "../../Dockerfile", "max_instances": 4, "instance_type": "standard-3" }]`，注释写明「standard-3 = 2 vCPU，依据 R1-L06b 基准（2 vCPU、4 GiB）；实例规格名称部署前由总负责人核对」。
   - `durable_objects` 绑定 `RENDER` → `RenderContainer`；`migrations` 用 `new_sqlite_classes`。
   - `env.staging` 一份，名字 `usevian-studio-render-staging`，`max_instances` 2。
   - 不写任何密钥；`RENDER_KEY` 用 `wrangler secret put` 设置，在说明文档里写命令。
4. **说明文档 `deploy/cloudflare/README.md`**：架构（Worker → DO → 容器）、部署步骤、密钥、费用相关的设置（`max_instances`、空闲即销毁、作业时限）、怎么看日志、怎么回滚。
5. **测试 `test/deploy/`**：把 Worker 和 DO 的逻辑写成可注入依赖的纯函数，用假的 `ctx.container` 和假的 `fetch` 测：
   - 鉴权失败不启动容器；请求体过大 413；缺 `render_id` 400；
   - 同一 `render_id` 路由到同一实例；
   - 端口就绪轮询的超时；
   - alarm：忙时续期、空闲时销毁、超时先 SIGTERM 再销毁；
   - 转发保留状态码和响应体。

## 验收

```
pnpm typecheck
pnpm test
pnpm build
```

`pnpm build` 的产物里不能出现 `deploy/` 下的文件。交回说明里写明：`types.d.ts` 里哪些接口是按记忆写的、需要核对。
