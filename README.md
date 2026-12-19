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

## 作业接口

待补。
