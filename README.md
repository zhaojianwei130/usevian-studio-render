# Usevian Studio 渲染服务

根据本地合成配置和已准备好的素材生成 MP4，并提供封面、字幕和剪映草稿导出模块。

派生自 [ClipForge](https://github.com/xixihhhh/clipforge) v0.13.0（提交 `5f4634c`），原作者 xixihhhh，Copyright (C) 2026 xixihhhh。代码采用 [AGPL-3.0-only](LICENSE)，修改记录见 [NOTICE](NOTICE)。随包的 Noto Sans CJK SC 字体适用 [OFL 1.1](public/fonts/OFL.txt)。

## 构建与测试

使用 Node.js 24、pnpm 10 和支持 libx264、AAC、drawtext、subtitles、loudnorm 的 FFmpeg。将 ffmpeg 和 ffprobe 放在 PATH，或用 `FFMPEG_PATH`、`FFPROBE_PATH` 指定本地可执行文件。测试现场生成素材。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## 命令行合成

把以下内容保存为 `config.json`，将素材路径换成本次作业的本地绝对路径。

```json
{
  "projectId": "example",
  "clips": [
    {
      "type": "video",
      "filePath": "/work/job/source.mp4",
      "hasAudio": true,
      "duration": 5,
      "transition": "direct_concat"
    }
  ],
  "output": { "resolution": "1080p", "aspectRatio": "9:16" }
}
```

```sh
node dist/cli/compose.js config.json /work/job/output.mp4
```

输入遵循 [ComposeConfig](src/lib/video-composer/composer.ts)。为兼容原有滤镜和时间轴，该接口的时长、起止位置仍以秒表示，支持小数。调用 `composeVideo(config, outputPath)` 时必须传入绝对输出路径，已有同名文件会被覆盖。仅使用来自可信调用方的配置，为每个作业准备独立目录。传入剪映草稿的 `draftId`、`nowMicros` 可固定草稿标识和时间。

默认字体为本包的 `public/fonts/subtitle.otf`，可用 `fontFile` 指定绝对路径，`subtitle.fontFile` 优先。省略 `aigc` 或设为 `false` 时不添加标识元数据。传入 `"aigc": { "serviceProvider": "服务方名称" }` 可写入服务方和项目编号。可见角标需另行在 `overlays` 里配置 `style: "badge"`。

成功后最后一行 JSON 报告合成耗时 `elapsedMs`、文件大小 `sizeBytes`、宽高 `width` 和 `height`、帧率 `fps`、时长 `durationMs` 及采样率 `sampleRateHz`。无音轨时采样率为 `null`。

## 基准

```sh
node dist/cli/bench.js
docker build -t usevian-studio-render .
docker run --rm --network none usevian-studio-render
```

基准在临时目录生成图片、有声视频、无声视频和两段正弦波，按六镜头合成 30 秒的 1080×1920 视频，结束时清理文件。耗时不含生成素材和探测成片。峰值内存以 KiB 表示，`nodeMaxRssKiB` 来自 Node 进程，`ffmpegMaxRssKiB` 由 GNU `/usr/bin/time -v` 测量，工具不可用时标为「未测」。镜像构建可用 `--build-arg APT_MIRROR=镜像域名` 指定 Debian 镜像。

清单执行器使用独立基准，构建后运行：

```sh
node dist/cli/bench-manifest.js
COMPOSE_CONCURRENCY=1 X264_PRESET=veryfast node dist/cli/bench-manifest.js
node dist/cli/bench-manifest.js --matrix
COMPOSE_CONCURRENCY=4 node dist/cli/bench-manifest.js --seconds 60
```

该基准用本地 lavfi 和 SVG 轮廓生成六场景清单，包含运镜图片、横屏模糊填充、竖屏覆盖、淡化、字幕、弹出贴片、配音、音乐闪避和 AIGC 标识。输出为 1080×1920、30 fps、CRF 18 的 30 秒 MP4 和 JPEG 封面，探测后清理。`--seconds` 支持 30（默认，六场景）和 60（十二场景）。单次运行输出一行 JSON。

`--matrix` 按并发 1、2、4 顺序扫描，每档运行两次，覆盖外部设置的 `COMPOSE_CONCURRENCY`。每轮启动独立的基准进程，输出一行带 `trial` 的 JSON，省略成片探测详情。最后一行 `medians` 按并发汇总两次耗时和树峰值的中位数，耗时四舍五入至整数毫秒，任一轮缺少内存读数则该档内存标为「未测」。

- `elapsedMs` 是执行器从读取清单到交付视频和封面的实际耗时，不含生成素材和成片探测。单次运行可用 `ffprobe` 字段核对 30 秒版的 900 帧和 48 kHz 下 1,440,000 个采样，60 秒版对应 1,800 帧和 2,880,000 个采样。
- `stagesMs` 以毫秒计。解码含素材探测等待和 FFmpeg 解码，合成按 FFmpeg 的 `bench` 滤镜统计，编码含编码器刷新、音频归一化和最终封装。解码和编码使用 `-benchmark_all` 的 real 读数。混音和封面分别计时。并行分段与流水线各阶段存在重叠，累计值不能相加推算总耗时。
- 阶段无读数时为「未测」。收到负数、非有限数或累计微秒数超出安全整数范围时，该阶段输出 `null`，`warnings` 记录阶段和原因。
- `nodeMaxRssKiB` 是 Node 进程生命周期内的峰值常驻内存。`cpus` 为逻辑 CPU 数。
- 执行器运行期间每 100 ms 采样一次（Linux 读取 `/proc`，macOS 调用 `ps` 并排除采样命令本身）。`treeMaxRssKiB` 是该轮 Node 及全部后代同次 RSS 之和的峰值，`treeMaxProcs` 是该峰值时的进程数。`ffmpegMaxRssKiB` 单独取各次 FFmpeg 子进程 RSS 合计的峰值，不含 ffprobe。
- 无可用样本的指标标为「未测」，采样中断原因写入 `warnings`。短命进程和瞬时峰值可能漏采，共享页可能重复计入 RSS，选容器规格时还应核对实际容器内存用量。

## 作业接口

构建后运行 `node dist/server/main.js` 或 `pnpm start`。镜像默认启动服务，需通过环境注入 `RENDER_KEY`。若要运行上面的镜像基准，请用 `docker run --rm --network none --entrypoint node usevian-studio-render dist/cli/bench.js`。

| 环境变量 | 默认值与用途 |
| --- | --- |
| `RENDER_KEY` | 必填，调用方用 `X-Render-Key` 提交 |
| `PORT` | 8080 |
| `MAX_JOBS` | 1，含等待终态回调的作业 |
| `WORK_ROOT` | `/tmp/jobs`，每个作业独占一个 `render_id` 子目录，结束清理，已有目录不接管 |
| `MAX_ASSET_BYTES` | 2147483648，清单与每份素材分别限额 |
| `ALLOW_HTTP` | 仅本地测试设为 `1`，默认要求所有地址使用 HTTPS，均不跟随重定向 |

`GET /healthz` 返回 `{"ok":true,"version":"0.1.0","busy":0}`，版本取自构建时的包信息。向 `POST /run` 发送 JSON（上限 1 MiB），例如以下探测作业。示例地址和令牌仅为占位符，实际应使用本次作业的签名地址和独立随机令牌（至少 32 字节）。

```json
{
  "job_id": "job_1",
  "render_id": "r_1",
  "kind": "probe",
  "asset_urls": { "as_1": "https://storage.example/source" },
  "callback_url": "https://studio.example/internal/render",
  "callback_token": "replace-with-a-random-per-job-token",
  "timeout_ms": 900000
}
```

- `render_id` 和资产 id 匹配 `^[A-Za-z0-9_-]{1,64}$`。超时为正整数毫秒，缺省 15 分钟，最多 30 分钟。
- `probe` 仅接收一个资产，无清单和上传。用 ffprobe 探测本地媒体，无音轨时音频编码及采样率为 `null`。
- `compose` 还需 `manifest_url` 和 `output_urls`。其中 `video` 为必填的 MP4 上传地址，`cover` 为可选的 JPEG 上传地址。清单和素材分别 GET 一次，产物按实际长度和类型 PUT。仅上传有对应地址的产物。
- `still` 根据单场清单和指定时间输出一张带 AIGC 元数据的 PNG。
- `transcode` 从已有成片导出其他平台规格。只下载 `asset_urls.source`，不接收清单，上传方式同 `compose`。
- 接受时返回 `202 {"accepted":true}`。校验错误返回 400 和 `bad_request`，鉴权失败 401，同一作业正在执行 409，满载 429，关停中 503。收到 SIGTERM 时中止在途执行，以可重试的 `internal` 通知，等待终态通知结束后退出。

### 静态图作业

```json
{
  "job_id": "job_2",
  "render_id": "r_2",
  "kind": "still",
  "manifest_url": "https://storage.example/manifest",
  "asset_urls": {
    "as_1": "https://storage.example/picture",
    "mark": "https://storage.example/mark"
  },
  "output_urls": { "image": "https://storage.example/image.png" },
  "still": { "format": "png", "at_ms": 0 },
  "callback_url": "https://studio.example/internal/render",
  "callback_token": "replace-with-a-random-per-job-token",
  "timeout_ms": 900000
}
```

公共字段沿用 `compose`。`manifest_url`、`asset_urls`、`output_urls` 和 `still` 必填。输出地址只允许 `image`，`still.format` 只能为 `png`。`still.at_ms` 为非负安全整数毫秒，默认 0。缺少必填字段、出现未知字段或请求值越界时返回 400 `bad_request`。

Studio 提供单场、无转场、无动画的静态清单。多场或 `at_ms` 大于等于清单总时长时回调 `invalid_manifest`。取第 `floor(at_ms × fps / 1000)` 帧，按成片的图层、字幕、贴片和 `aigc.visible` 角标合成，忽略音轨，无须下载音频素材。

按画布原尺寸输出 8 位 RGB、sRGB、无透明通道的 PNG。唯一的文本块为 `AIGC` iTXt，内容是 `aigc.metadata` 的 UTF-8 JSON，压缩标志和方法均为 0，语言标签和译名为空，不写时间块。上传前从最终文件重新读取原文。元数据为空或读回失败时回调不可重试的 `compose_failed`，不上传。其他失败码沿用 `compose`。

以 PUT 上传到 `output_urls.image`，带 `Content-Type: image/png` 和实际的 `Content-Length`。`/done` 的 `outputs` 只有 `image`，含 `bytes` 和 `sha256`。`probe` 报告 `width`、`height`、`bytes` 和从 PNG 读回的 `comment` 原文，其余媒体字段为 `null`，计时字段沿用 `compose`。

### 转码作业

```json
{
  "job_id": "job_2", "render_id": "r_2", "kind": "transcode",
  "asset_urls": { "source": "https://storage.example/source" },
  "output_urls": { "video": "https://storage.example/video", "cover": "https://storage.example/cover" },
  "callback_url": "https://studio.example/internal/render",
  "callback_token": "replace-with-a-random-per-job-token",
  "timeout_ms": 900000,
  "transcode": {
    "width": 1080, "height": 1920, "fit": "crop", "fps": 30, "trim_ms": 60000,
    "video_max_kbps": 6000, "crf": 20, "audio_kbps": 128,
    "max_bytes": 524288000, "cover_at_ms": 1000
  }
}
```

转码请求拒绝未知字段，`asset_urls` 只能含 `source`，`output_urls` 必填 `video`、可选 `cover`。转码参数如下，除帧率外的数值均为安全整数。

| 参数 | 约束与行为 |
| --- | --- |
| `width`、`height` | 各为 128 至 4096 的偶数 |
| `fit` | `crop` 居中裁切，`blur_fill` 以放大模糊的原画面为背景、完整前景居中，`pad` 等比缩放加黑边 |
| `fps` | 可选正数，只降不升，缺省保留源帧率 |
| `trim_ms` | 可选正整数，仅超长时从开头截取，最后 300 毫秒音频淡出，短于 300 毫秒时全段淡出，画面至少保留一帧 |
| `video_max_kbps` | 正整数，最高 1073741，FFmpeg 的 `maxrate` 取该值，`bufsize` 取两倍 |
| `crf`、`audio_kbps` | 分别为 18 至 30、64 至 320 |
| `max_bytes` | 可选正整数，限制最终 MP4 字节数 |
| `cover_at_ms` | 非负整数，提供 `cover` 时必填。从最终成片取该时刻所在帧，超出末尾取最后一帧，输出同尺寸 JPEG |

MP4 采用 H.264 High、`yuv420p`、恒定帧率和 `+faststart`，音轨为 48 kHz 双声道 AAC，缺音轨时补静音。只保留源容器的 `comment` 原文（含 AIGC 元数据），丢弃其余来源标签。转码不会重新排版字幕或标识。**居中裁切可能裁掉已压入画面的角标，Studio 应在派发前检查**。需要调整布局时从工程重新编译清单并提交 `compose`。

首版超限时，以首版实测时长计算目标视频码率（kbps），取 `floor(max_bytes × 8 × 0.95 ÷ 时长毫秒 − audio_kbps)`，且不超过 `video_max_kbps`。目标低于 500 kbps 直接失败，否则从源文件重做一次两遍编码。预算不足或重编仍超限均回调 `too_large`，源文件不是可解码视频时回调 `source_invalid`，两者均不可重试。转码沿用 `compose` 进度阶段和 `compose_ms` 计时字段。

### 作业回调

服务向回调基地址追加以下路径，POST JSON 中均含 `job_id` 和 `render_id`。

| 路径 | 内容 |
| --- | --- |
| `/progress` | `stage` 为 `download`、`compose` 或 `upload`，另含 `percent`。合成进度最多每两秒一次，失败不重试 |
| `/done` | `kind`、已上传产物的 `outputs`（各含 `bytes`、`sha256`，探测作业为空对象）、`probe`（宽高、帧率、毫秒时长、视频和音频编码、采样率、字节数、容器 `comment`、色彩标签与 HDR 标记）、`timings`（`download_ms`、`compose_ms`、`upload_ms`、`total_ms`） |
| `/failed` | `code`、`message` 和 `retryable`，仅 `download_failed`、`upload_failed`、`timeout`、`internal` 可重试 |

仅 `probe` 作业的 `/done` 回调包含 `probe.sha256`。它是按下载的源文件原始字节计算的 SHA-256，表示为 64 位小写十六进制字符串。下载中断或超限时只回报失败，不返回摘要。`compose`、`still` 和 `transcode` 的产物摘要均在 `outputs` 中。

以下是探测一段 PQ 视频的 `/done` 回调示例。

```json
{
  "job_id": "job_1", "render_id": "r_1", "kind": "probe", "outputs": {},
  "probe": {
    "width": 1920, "height": 1080, "fps": 30, "duration_ms": 2000,
    "video_codec": "hevc", "audio_codec": "aac", "audio_sample_rate": 48000, "bytes": 2410530,
    "sha256": "5b2c9d3fe11807a6b9c43d569fcb8af03a2d14b9ce628a578df4c38ab62d08e1",
    "comment": null,
    "color": { "primaries": "bt2020", "transfer": "smpte2084", "matrix": "bt2020nc", "range": "tv" },
    "hdr": true
  },
  "timings": { "download_ms": 210, "compose_ms": 0, "upload_ms": 0, "total_ms": 262 }
}
```

`probe` 作业报告源素材，`compose` 和 `transcode` 作业报告最终上传的成片。三种作业均从对应文件的容器读取可选字段 `probe.comment`。标签名不区分大小写，缺失时返回 `null`。标签值按原文返回，包括首尾空白和换行。AIGC 元数据以 JSON 字符串返回。超过 64 KiB（65,536 个 UTF-8 字节）时，回调只保留上限内的完整字符前缀，文件中的标签不受影响。截断后 Studio 与原始元数据的逐字比对会按预期失败。

首个视频流的原色、传输、矩阵、范围取自 ffprobe，缺失或 `unknown` 的字段为 `null`。仅 `smpte2084`（PQ）和 `arib-std-b67`（HLG）令 `hdr` 为 `true`。无视频流时 `color` 为 `null`、`hdr` 为 `false`。清单合成的成片返回以下字段。

```json
{
  "color": { "primaries": "bt709", "transfer": "bt709", "matrix": "bt709", "range": "tv" },
  "hdr": false
}
```

验签时将 `X-Studio-Timestamp` 的毫秒时间戳、一个英文句点和原始请求体字节依次拼接，以 `callback_token` 为密钥计算 HMAC-SHA256，十六进制结果与 `X-Studio-Signature` 比较。每次通知限时 5 秒，终态通知重试间隔为 1、2、4、8、16 秒。直接运行 Node 的 `/run` 遇到网络异常或任何非 2xx 响应都会重试。仅宿主管理的作业受凭据有效期限制，并将 408、425、429 以外的 4xx 视为永久拒绝。

调用方对同一 `render_id` 只认首个终态。成功已生效后，调用方会忽略后到的失败通知并返回 HTTP 200。宿主确认容器已退出且未取得结果时，通常等 60 秒再补发 `internal`，让调用方先处理在途的成功通知。凭据即将过期时会提前补发。若容器在上传完成后、成功通知发出前崩溃，宿主按 `internal` 处理，调用方用新的 `render_id` 重试。

通过 [Cloudflare 宿主](deploy/cloudflare/README.md) 派发时，入口最多等待 40 秒。202 表示持久受理，429 或明确未受理的 503 可用原标识重派。409 表示重复，带 `admission_unknown` 的 409 表示提交结果未知，须保留原标识核对，不能直接换标识另起作业。首次受理对应的派发起去重 24 小时，换新凭据可补发原终态。每套凭据最多使用 25 分钟。执行开始后独享 `timeout_ms`，冷启动、排队、清理及回调另计。连续三轮各执行 900 秒时总耗时可能接近或超过 50 分钟。直接运行 Node 服务没有宿主持久补偿。

`dist/server/main.js` 启动时已注册 `src/executor` 的真实合成执行器；嵌入使用时可通过 [registerComposeExecutor](src/jobs/executor.ts) 替换实现。执行器须响应 `signal`，产物返回 `outputDir` 内普通文件的绝对路径。未注册时合成报告 `unsupported_feature`。执行器可通过异常的 `code` 报告 `invalid_manifest` 或 `unsupported_feature`，其他执行器错误和媒体探测失败归为 `compose_failed`。

## 支持的清单功能

从 `src/executor/index.ts` 导入 `composeExecutor`，按 [执行器接口](src/executor/types.ts) 传入本次作业的本地绝对路径、取消信号和进度回调。清单和素材位于同一作业目录内，`outputDir` 是其下的独立输出目录。成功返回 `video.mp4` 和 `cover.jpg` 的绝对路径。执行器只做本地合成，作业服务负责下载、上传和回调。

执行器按全局帧号切分场景独占段和相邻转场段，先分段编码，再用 concat 复制视频流并统一封装音轨。`COMPOSE_CONCURRENCY` 是单作业同时处理的最大分段数，默认为 `os.cpus().length`，可设为正整数。容器中可按 CPU 和内存配额调低该值。`X264_PRESET` 默认为 `veryfast`，只调整 x264 编码预设，分辨率、帧率和 CRF 取自清单。

- 按 [v1 Schema](schema/manifest.schema.json) 和 [时间轴规范](spec/时间轴与文字层规范.md) 校验。画布宽高均为 160 至 4096 的偶数，支持背景色，固定 30 fps，默认最长 180 秒。
- 每场景支持 1 至 8 个图层，按 `layers[]` 从下到上合成。每层的 `rect` 按四条边分别取整，内容裁到矩形内。包含模式的留白透出下层，未覆盖处显示画布背景色。字幕、贴片依次叠在所有图层上，整个场景参与转场，全局 AIGC 标识最后叠加。
- 媒体层支持图片、视频、覆盖、包含、模糊填充、剪裁、变速、关键帧及四种缓动。数字人层使用视频，支持覆盖、包含以及 `none`、`circle`（内切椭圆）、`rounded`（短边的 8% 为半径）遮罩，固定原速且无运镜。所有视频层按各自的 `volume_db` 混入原声，`null` 静音，转场重叠期间两个场景的原声线性交叉。
- 支持硬切（`none`）、淡化（`fade`）、向左滑动（`slide_left`）、向上滑动（`slide_up`）、从左向右擦除（`wipe`）和居中缩放淡入（`zoom`）。转场按全局帧时间线性推进，缩放时后一场景从 120% 缩至原大。
- 合成和转场使用 8 位 sRGB。位图按内嵌 ICC 转换，缺配置时按 sRGB 读取。视频按流的矩阵、范围、原色和传输标签处理，缺项按 BT.709、有限范围补足。PQ 和 HLG 使用 FFmpeg 的 `zscale` 和 `tonemap` 做 Hable 色调映射，转为 BT.709 SDR。缺少上述滤镜时拒绝 HDR 输入，返回 `unsupported_feature`。
- 成片采用 H.264 `yuv420p` 和 BT.709 有限范围，码流和 MP4 容器均标明原色、传输、矩阵与范围。JPEG 封面嵌入 sRGB ICC。
- 字幕、贴片和全局 AIGC 标识使用已转轮廓的 SVG。贴片支持直接出现、淡入、弹出和上滑。提供 AIGC 元数据时，MP4 的 `comment` 写入该对象的 JSON。
- 支持配音、音效和带循环、淡出、配音闪避的音乐。按指定响度和 CRF 输出 H.264 视频与 48 kHz AAC 音频，纯静音也保留完整音轨。
- 封面按 `extras.cover_at_ms` 时刻所在帧生成质量 85 的 JPEG，超过末尾时取最后一帧。字段为 `null` 时取成片中点与 1 秒中较早者。忽略 `srt` 和 `jianying`，由 Studio 生成。
- 清单错误抛出 `invalid_manifest`，消息包含首条错误码和字段路径。非空 `chroma` 和空图层数组返回 `unsupported_feature`。预检和获取文字警告可调用 [`validateComposition`](src/executor/layers.ts)。它与 `validateManifest` 使用同一套校验。
- 构建后运行 `node dist/cli/bench-pip.js` 生成并探测 15 秒画中画成片。加 `--seconds 30 --compare` 可在相同素材上依次测量单层和增加椭圆数字人层的耗时。基准结束后自动清理临时目录。

## 部署到 Cloudflare

[宿主 Worker 与部署说明](deploy/cloudflare/README.md) 包含 staging 和生产配置、密钥设置、费用控制、专项测试、日志与回滚。Worker 在启动容器前鉴权，按 `render_id` 路由到 Durable Object，作业结束后由闹钟检查并销毁空闲容器。`GET /healthz` 只检查 Worker 自身。
