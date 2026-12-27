# Cloudflare Containers 渲染宿主

调用方 → Worker → 按 `render_id` 命名的 Durable Object（DO）→ 容器内的 Node 服务。容器自己下载签名素材、上传产物并向作业指定的地址回调。Worker 和 DO 不保存清单、密钥或签名地址到 DO 存储。

## 调度与并发

`wrangler.jsonc` 顶层配置生产，`env.staging` 单独配置预发。两套环境都使用公测策略 `scheduling_policy: "durable_object"`。默认策略已弃用，应用建好后不能更改策略。首次成功部署容器前务必核对策略。预发 Worker 已应用 `v1`（`RenderContainer`），保留原迁移，追加 `v2`（`RenderSlots`）。两个类都使用 SQLite 存储。

- `containers[].images.base.dockerfile` 指向仓库根的 `../../Dockerfile`。宿主启动时传入 `ctx.container.images.base`，镜像更新只影响新启动的容器。
- 在相应环境的 `vars` 设置 `INSTANCE_TYPE`，可选 `lite`、`basic`、`standard-1`、`standard-2`、`standard-3`、`standard-4`。按 R1-L06b 基准默认选 `standard-3`。旧别名 `dev`、`standard` 和其他非法值都会触发固定警告并回退到 `standard-3`。发布前核对实际 CPU、内存和账号配额。
- 在同一处设置 `MAX_INSTANCES` 为正整数的字符串，生产为 `"4"`，预发为 `"2"`。缺失或无效时停止发放，申请返回 503。不要在 `containers[]` 中填写 `instance_type` 或 `max_instances`。降低上限不会终止已有作业。
- 每个环境通过独立的 `SLOTS` 绑定访问名为 `global` 的协调对象。启动前按 `render_id` 申请名额，满额直接返回 429，不排队、不启动容器。销毁或确认进程已退出后归还。协调者用每次启动的随机标识区分同名实例，重复归还无副作用。
- 申请时预留 60 秒冷启动和 10 秒转发时间。收到 202 后将过期时间校准为作业截止时间加 90 秒宽限，409 不续期。复用运行中的容器转发前，先把名额续到新作业可能的最晚结束时间，续不上返回 503（协调者不可用）或 429，不转发；转发后按结果校准，失败时记录警告并保留收单响应。续租最多等 10 秒，只改仍存在且标识相同的租约（`/renew`），带递增的 revision，迟到的旧续租不覆盖新结果，回收后才到的续租也不会重新占用名额。进入关停时把租约补到强制回收时间，升级前按旧宽限算的租约也能覆盖。下次申请时清除过期项，避免丢失归还造成永久占用。闹钟延迟可能使实例在名额过期后仍短暂运行，并发控制不能保证账单上限。

## 请求与费用

- `GET /healthz` 只返回 Worker 的 `{"ok":true}`。它不会唤起容器，也不能证明镜像能启动。
- `POST /run` 先校验 `x-render-key`。Worker 使用 `nodejs_compat` 提供的 `node:crypto` 比较等长摘要。密钥缺失或错误返回 401，正文超过 1 MiB 返回 413，无效 JSON 或不符合 `^[A-Za-z0-9_-]{1,64}$` 的 `render_id` 返回 400。这些情况都不会访问 DO。其他路径或方法返回 404。
- Worker 保留原请求头和正文字节，按名称路由。容器执行其余校验，监听 8080，`MAX_JOBS=1`，允许出网，未开启 `ALLOW_HTTP`。同一作业运行期间的重复请求由 Node 返回 409。完成后再次提交可能重新执行，调用方仍需去重。202 只表示收单，最终结果看回调。
- 冷启动轮询端口最多 60 秒，超时销毁并返回 503。转发等待响应头最多 10 秒，响应丢失也可能已收单，先核对回调和作业状态。宿主不自动重发。
- DO 在启动前设置回收闹钟，收单后每 30 秒检查 `busy`。空闲即销毁，忙或暂时无法确认则继续。拒单或转发中断也保留回收检查。探测间隔和闹钟调度延迟都会影响空转时间。
- `JOB_TIMEOUT_MS` 是各环境独立的宿主时限，设为正整数毫秒，默认 1800000。从 202 起算，重复提交返回 409 不延长。到期发 SIGTERM，再过 90000 毫秒强制销毁仍运行的容器。宽限覆盖 Node 等子进程退出、清理目录和终态回调的最坏耗时（回调重试约 61 秒），改回调重试节奏时要同步核对。DO 持久化截止时间与强制回收时间，重建后按原时间继续。作业消息中的 `timeout_ms` 由 Node 单独执行，应为回调和清理留出时间。

## 本地检查

在仓库根目录使用已安装的 Node 24 和 pnpm 10。

```sh
pnpm typecheck
pnpm exec tsc -p test/deploy/tsconfig.json
pnpm exec vitest run --config test/deploy/vitest.config.ts
pnpm test
pnpm build
```

根 Vitest 配置只收集 `src/**/*.test.ts`，需单独执行上面的宿主测试。专项测试使用假容器、假端口、模拟串行事务的内存存储和虚拟时钟。镜像构建只编译 `src/`。

## 总负责人部署步骤

1. 准备有 Containers 权限的 Cloudflare 账号、登录好的 Wrangler 和可构建仓库根 Dockerfile 的 Docker 环境。记录当前 Worker 部署 ID、镜像版本、配置和对应 Git 提交。先核对 [手写类型](types.d.ts) 的容器 API、DO 命名及闹钟接口，以及 Wrangler 对实例规格、镜像构建上下文、环境绑定和 SQLite 类迁移的支持。下列命令在仓库根目录执行，由总负责人在有网络的发布环境核对并运行。
2. 先在 staging 检查打包、写入独立的高熵密钥并部署。按提示输入密钥，不放入命令行参数、仓库、日志或普通变量。若首次写密钥要求创建 Worker，先完成空服务初始化，确认密钥生效再开放调用。每次更换密钥都要同步调用方，并考虑仍在使用旧密钥的容器。

```sh
cd deploy/cloudflare
wrangler deploy --dry-run --env staging
wrangler secret put RENDER_KEY --env staging
wrangler deploy --env staging
wrangler tail --env staging
```

3. 验证 staging 的健康检查和未鉴权请求均不启动容器。用授权测试作业核实 202、运行中重复提交 409、产物和回调，再确认空闲销毁、超时关停、重建后继续回收。预发同时运行两个不同标识的作业时，第三个新标识应返回 429，待实例回收后再提交应能启动。核对实例数和运行时长后再发布生产。下面命令仍在 `deploy/cloudflare/` 执行，生产使用独立密钥。

```sh
wrangler deploy --dry-run
wrangler secret put RENDER_KEY
wrangler deploy
wrangler tail
```

## 日志与回滚

在对应环境使用 `wrangler tail` 或在 Cloudflare 控制台查看 Worker 和容器日志、活跃实例和运行时间。容器异常退出时宿主仅输出 `render_id` 和固定原因。不要记录请求头、正文、签名 URL、原始异常或回调令牌。监视器依赖运行中的对象，作业最终结果仍以回调及产物核验为准。

回滚前暂停新作业，核对在途作业和回调，记录当前版本。先在 staging 验证目标版本能与现有 DO 存储、绑定和镜像配合。可用 `wrangler deployments list --env staging` 查看部署，确认兼容后用 `wrangler rollback <版本ID> --env staging` 回退 Worker。生产去掉 `--env staging` 并使用生产版本 ID。不要假定 Worker 回滚会同步恢复容器镜像、密钥或撤销 DO 迁移。若版本回滚受限或镜像不匹配，保留已应用迁移和现有 DO 数据，基于上个可用版本重新构建兼容镜像与 Worker，再按上述流程发布。验证真实作业、回调和回收后恢复流量。
