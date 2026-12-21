# R1-L11b：宿主改用 Durable Object 调度策略

## 背景

R1-L11 的配置用的是默认调度策略。部署时 wrangler 警告：默认策略已弃用。总负责人读了 Cloudflare 文档（2026-12-21），要点如下，本任务按这些改：

- 配置：`containers[].scheduling_policy = "durable_object"`（公测）。策略在应用建好后**不能修改**，所以必须在第一次成功部署前改好。
- 镜像：配置里用 `containers[].images` 声明命名镜像，例如 `"images": { "base": { "dockerfile": "../../Dockerfile" } }`；代码里通过只读的 `ctx.container.images.base` 取到。
- `ctx.container.start(options)`：在这个策略下 **options 必填**，且 `image` 必填（传 `ctx.container.images.base`）；`instance` 指定规格（`"standard-3"`，或 `{ vcpu, memoryMib, diskMb }`），不传默认是 `"lite"`；`env`、`enableInternet` 照旧（`enableInternet` 默认 false，我们要 true）。
- `instance_type`、`max_instances` 在这个策略下**不能写在配置里**。并发上限要在代码里自己做。
- `getTcpPort().fetch`、`monitor()`、`destroy()`、`signal()`、`running` 签名不变。注意：`running` 在启动中就为 true，不代表就绪（现有的 `/healthz` 轮询已经覆盖）；DO 重启后 `monitor()` 不会延续，`running` 为 true 时要重新调用（现有构造函数里已经这样做）。
- 镜像更新只对新启动的实例生效。我们每个作业启动新容器、做完销毁，正好符合。

## 你负责的路径

- `deploy/cloudflare/**`
- `test/deploy/**`

## 要做的

1. `wrangler.jsonc`（顶层和 `env.staging`）：加 `scheduling_policy: "durable_object"` 和 `images.base`；删掉 `instance_type`、`max_instances`；保留注释说明依据。
2. `types.d.ts`：`start` 的参数加 `image`（必填）、`instance`；`ctx.container.images` 只读映射。
3. `container.ts`：`start({ image: ctx.container.images.base, instance: <规格>, env, enableInternet: true })`。规格从变量 `INSTANCE_TYPE` 读，默认 `"standard-3"`，只接受上面列出的命名规格，非法值退回默认并记日志。
4. **并发上限**：新增一个协调用的 Durable Object（例如 `RenderSlots`，固定名字 `global`），记录正在运行的 `render_id` 集合，上限从变量 `MAX_INSTANCES` 读（生产 4、预发 2）。
   - `RenderContainer` 启动容器前向它申请名额；满了就直接返回 429，不启动容器（渲染服务原本满载就返回 429，Studio 那边已按可重试处理）。
   - 清理（`cleanup`）时归还名额；归还要幂等。
   - 防泄漏：每个名额带过期时间（作业时限 + 宽限），协调者在申请时顺带清理过期名额。
   - 配置里给它加 DO 绑定和迁移（`new_sqlite_classes`）。注意 `RenderContainer` 的迁移标签 `v1` 已在预发部署过一次 Worker，新类用新标签 `v2`。
5. 测试：`start` 参数；非法规格；名额申请、满额 429 且不启动容器、归还幂等、过期清理；原有 15 项不改断言。
6. `deploy/cloudflare/README.md` 更新：策略、规格、并发上限的设置方法。

## 验收

```
pnpm typecheck
pnpm exec tsc -p test/deploy/tsconfig.json
pnpm exec vitest run --config test/deploy/vitest.config.ts
pnpm build
```
