import { join } from "node:path";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { invalid } from "../manifest/errors.ts";
import { pixels, placement } from "../manifest/geometry.ts";
import { firstFrame, round } from "../manifest/timeline.ts";
import { videoColors } from "./color.ts";
import { lookup, selectFrames, timestamps } from "./decoder.ts";
import { graphics } from "./graphics.ts";
import { playback, type Layer } from "./layers.ts";
import { masks } from "./masks.ts";
import { imageMaxPixels, localInput, type Render } from "./local.ts";
import { JobError } from "../jobs/protocol.ts";

export type Segment = { first: number; end: number; scenes: number[] };

// 在全局帧轴上切半开区间。相邻转场恰好相接时，场景可以没有独占帧。
export function segments({ manifest: m, timing }: Render) {
  const result: Segment[] = [];
  const { fps } = m.canvas;
  for (const [i, scene] of m.scenes.entries()) {
    const start = timing.starts_ms[i]!;
    const first = firstFrame(start, fps);
    const single = firstFrame(start + scene.transition_in.duration_ms, fps);
    const end = firstFrame(timing.starts_ms[i + 1] ?? timing.total_ms, fps);
    if (first < single) result.push({ first, end: single, scenes: [i - 1, i] });
    if (single < end) result.push({ first: single, end, scenes: [i] });
  }
  return result;
}

async function picture(r: Render, id: string, file: string) {
  const input = await readFile(r.paths[id]!, { signal: r.signal });
  // 解码前按头部尺寸拒绝超大位图，避免整幅像素和中间结果撑爆内存。Sharp 读头部时就会按上限报错。
  const tooLarge = (error: unknown): never => {
    if (error instanceof Error && /pixel limit/i.test(error.message)) throw new JobError("asset_too_large");
    throw error;
  };
  const image = sharp(input, { limitInputPixels: imageMaxPixels });
  const meta = await image.metadata().catch(tooLarge);
  if (meta.format === "svg") invalid(r.references.get(id)!, "asset_type_mismatch");
  if ((meta.width ?? 0) * (meta.height ?? 0) > imageMaxPixels) throw new JobError("asset_too_large");
  // 将不带扩展名的位图统一解码为本作业生成的 PNG，不向额外的解复用器开放素材。
  await image.toColourspace("srgb").png().toFile(file).catch(tooLarge);
  return { file, opaque: !meta.hasAlpha };
}

export function videoGraph(r: Render, dir: string) {
  const { manifest: m, timing } = r;
  const { fps, width, height, background } = m.canvas;
  const colors = videoColors(r.signal);
  const sprites = graphics(r, dir);
  const images = new Map<string, ReturnType<typeof picture>>();
  const maskFile = masks(dir);
  const videos = new Map<Layer, ReturnType<typeof timestamps>>();

  return async (part: Segment, signal: AbortSignal) => {
    const args: string[] = [], filters: string[] = [];
    const count = part.end - part.first;
    let inputs = 0;
    function input(file: string, options: string[]) {
      args.push(...options, "-threads", "1", "-i", file);
      return `[${inputs++}:v:0]`;
    }
    const png = (file: string) => input(file, ["-f", "image2", "-pattern_type", "none", "-framerate", String(fps)]);
    function filter(chain: string) {
      const label = `[v${filters.length}]`;
      filters.push(chain + label);
      return label;
    }
    function repeat(source: string) {
      return filter(`${source}tpad=stop_mode=clone:stop=${count},settb=1/${fps},setpts=N,fps=${fps},trim=end_frame=${count}`);
    }
    function solid() {
      return filter(`color=c=${background}:s=${width}x${height}:r=${fps},format=rgb24,trim=end_frame=${count}${r.onTiming ? ",bench=start" : ""}`);
    }

    async function draw(base: string, items: Parameters<typeof sprites>[0], start: number) {
      for await (const { file, left, top, from, to } of sprites(items, start, part.first, part.end)) {
        signal.throwIfAborted();
        base = filter(`${base}${png(file)}overlay=x=${left}:y=${top}:format=rgb:enable='between(n,${from},${to})'`);
      }
      return base;
    }

    async function tile(item: Layer, duration: number, ms: number[], rect: ReturnType<typeof pixels>, bottom: boolean) {
      const { width: rw, height: rh } = rect;
      const layer = playback(item);
      const { asset: id, fit, motion } = layer;
      const asset = m.assets[id]!;
      let source: string, opaque: boolean;
      let scaleColor = "";
      const before = performance.now();
      if (asset.type === "image") {
        if (!images.has(id)) images.set(id, picture(r, id, join(dir, `image-${images.size}.png`)));
        const image = await images.get(id)!;
        opaque = image.opaque;
        source = png(image.file);
        if (motion && fit !== "blur_fill") source = repeat(source);
      } else if (asset.type === "video") {
        if (!videos.has(item)) videos.set(item, timestamps(r.paths[id]!, layer, duration, signal));
        const video = await videos.get(item)!;
        opaque = video.opaque;
        source = filter(input(r.paths[id]!, [...localInput, "-noautorotate"]) + selectFrames(video.times, layer, ms, fps));
        const conversion = await colors(video, r.references.get(id)!);
        if (conversion.before) source = filter(source + conversion.before);
        scaleColor = conversion.scale;
      } else throw new Error("需要图片或视频");
      r.onTiming?.("decode", performance.now() - before);
      if (r.onTiming) source = filter(source + "bench=start");

      // FFmpeg 7.1 实测白块宽度和左边界：scale(eval=frame) 和 overlay 坐标的 n
      // 都从 1 开始，前置 trim、tpad、fps 也不变。每段首帧对应 boxes[0]，
      // 即全局 part.first（含非整帧转场余量），尺寸和位置必须查同一行。
      const boxes = (motion ? ms : [0]).map(t => placement(rect, asset, fit, motion, t / duration));
      const frame = "n-1";
      const w = lookup(frame, boxes.map(b => Math.max(1, round(b.width))));
      const h = lookup(frame, boxes.map(b => Math.max(1, round(b.height))));
      const scale = `scale=w='${w}':h='${h}':eval=${motion ? "frame" : "init"}:flags=lanczos${scaleColor},setsar=1`;
      let base: string;
      // 先裁成与矩形等大的图块。运镜不能越界，包含模式的留白必须透出下层。
      let transparent = !opaque;
      if (fit === "cover" && !motion) {
        const box = boxes[0]!;
        base = filter(`${source}${scale},format=${opaque ? "rgb24" : "rgba"},crop=${rw}:${rh}:${-round(box.left)}:${-round(box.top)}`);
      } else {
        let back: string;
        if (fit === "blur_fill") {
          const box = placement(rect, asset, "cover");
          const sigma = Math.min(width, height) * 0.03;
          const split = `[bg${filters.length}]`;
          source = filter(`${source}split${split}`);
          // 先剔除不会落入矩形的源像素。每边留出 Lanczos 核的余量，
          // 对齐色度采样后仍按画布尺寸计算 σ。
          const dx = Math.max(0, Math.floor((-box.left * asset.width / box.width - 4) / 4) * 4);
          const dy = Math.max(0, Math.floor((-box.top * asset.height / box.height - 4) / 4) * 4);
          const bw = round(box.width * (asset.width - 2 * dx) / asset.width);
          const bh = round(box.height * (asset.height - 2 * dy) / asset.height);
          back = filter(`${split}crop=iw-${2 * dx}:ih-${2 * dy}:${dx}:${dy}:exact=1,` +
            `scale=${bw}:${bh}:flags=lanczos${scaleColor},setsar=1,format=${opaque ? "gbrp" : "gbrap"},crop=${rw}:${rh}`);
          back = filter(`${back}gblur=sigma=${sigma}:steps=3,lutrgb=r=val*0.8:g=val*0.8:b=val*0.8,format=${opaque ? "rgb24" : "rgba"}`);
          if (asset.type === "image" && motion) {
            source = repeat(source);
            back = repeat(back);
          }
        } else if (bottom) {
          back = solid();
          transparent = false;
        } else {
          back = filter(`color=c=black@0:s=${rw}x${rh}:r=${fps},format=rgba,trim=end_frame=${count}`);
          transparent = true;
        }
        const x = lookup(frame, boxes.map(b => round(b.left)));
        const y = lookup(frame, boxes.map(b => round(b.top)));
        const front = filter(`${source}${scale},format=rgba`);
        base = filter(`${back}${front}overlay=x='${x}':y='${y}':format=rgb:shortest=1,format=${transparent ? "rgba" : "rgb24"}`);
      }

      if (item.kind === "avatar" && item.mask !== "none") {
        let alpha = png(await maskFile(item.mask, rw, rh));
        if (transparent) {
          // 包含模式的留白和素材自带的透明度都要与遮罩相乘。
          const copy = `[alpha${filters.length}]`;
          base = filter(`${base}split${copy}`);
          const coverage = filter(copy + "alphaextract");
          alpha = filter(`${coverage}${alpha}blend=all_mode=multiply`);
        }
        base = filter(`${base}${alpha}alphamerge,format=rgba`);
        transparent = true;
      }
      if (asset.type === "image" && !motion) base = repeat(base);
      return { base, transparent };
    }

    async function scene(index: number) {
      const s = m.scenes[index]!;
      const start = timing.starts_ms[index]!;
      const ms = Array.from({ length: count }, (_, k) => ((part.first + k) * 1000 - start * fps) / fps);
      let base: string | undefined;
      for (const layer of s.layers) {
        signal.throwIfAborted();
        const rect = pixels(m.canvas, layer.rect);
        if (!rect.width || !rect.height) continue;
        const full = !base && rect.width === width && rect.height === height;
        const masked = layer.kind === "avatar" && layer.mask !== "none";
        const block = await tile(layer, s.duration_ms, ms, rect, full && !masked);
        // 保留全屏不透明底层的直通路径，避免每帧重复叠加画布底色。
        base = full && !block.transparent ? block.base
          : filter(`${base ?? solid()}${block.base}overlay=x=${rect.left}:y=${rect.top}:format=rgb:shortest=1`);
      }
      return draw(base ?? solid(), [...s.captions, ...s.overlays], start);
    }

    function transition(a: string, b: string, next: number) {
      const { type, duration_ms: duration } = m.scenes[next]!.transition_in;
      const offset = part.first * 1000 - timing.starts_ms[next]! * fps;
      const total = duration * fps;
      // FFmpeg 7.1 实测 crop 的 n 从 0 起，scale 和 overlay 从 1 起。
      // 按全局帧时间查表，避免把非整帧起点的首帧进度重置为零。
      const positions = (coordinate: (elapsed: number) => number, frame = "n-1") =>
        lookup(frame, Array.from({ length: count }, (_, k) => coordinate(offset + k * 1000)));

      if (type === "slide_left" || type === "slide_up") {
        // 320×180、200ms 时，内置 slideleft 在 p=1/6 分界为 266，规范为 267，
        // slideup 在 p=1/3 为 119，规范为 120。两幅画面共用同一条取整后的边。
        const horizontal = type === "slide_left";
        const size = horizontal ? width : height;
        const shift = positions(t => -round(-t * size / total), "n");
        const crop = horizontal ? `'${shift}':0` : `0:'${shift}'`;
        const rgb = (input: string) => filter(input + "format=rgb24");
        return filter(`${rgb(a)}${rgb(b)}${horizontal ? "hstack" : "vstack"},crop=${width}:${height}:${crop}`);
      }
      if (type === "wipe") {
        // wiperight 在 p=0 就显示第 0 列。严格按 x < pW 保留 B 的前 ceil(pW) 列：
        // 先向右移出画布裁掉其余列，再反向等距移回，保证取样坐标不变。
        const shift = positions(t => width - Math.ceil(t * width / total));
        const clipped = filter(`${solid()}${b}overlay=x='${shift}':format=rgb:shortest=1`);
        return filter(`${a}${clipped}overlay=x='-(${shift})':format=rgb:shortest=1`);
      }
      if (type === "zoom") {
        // 以中心放大后每侧外扩 (1-p) / 10 倍边长，按规范第 6 节分别取整两条边。
        function axis(size: number) {
          const margin = (t: number) => (total - t) * size / (10 * total);
          return {
            origin: positions(t => round(-margin(t))),
            length: positions(t => round(size + margin(t)) - round(-margin(t))),
          };
        }
        const x = axis(width), y = axis(height);
        const scaled = filter(`${b}scale=w='${x.length}':h='${y.length}':eval=frame:flags=lanczos,setsar=1,format=rgba`);
        b = filter(`${solid()}${scaled}overlay=x='${x.origin}':y='${y.origin}':format=rgb:shortest=1`);
      }
      // 帧号和毫秒都能在 1/(1000×fps) 时基精确表示。用负偏移保留
      // 首帧距非整帧转场起点的余量，两路在色度抽样之前按 sRGB 淡化。
      const rgb = (input: string) => filter(input + `format=gbrp,settb=1/${1000 * fps}`);
      return filter(`${rgb(a)}${rgb(b)}xfade=transition=fade:duration=${duration}ms:` +
        `offset=-${Math.round(offset * 1000 / fps)}us,format=rgb24`);
    }

    let result = await scene(part.scenes[0]!);
    const next = part.scenes[1];
    if (next !== undefined) result = transition(result, await scene(next), next);
    if (m.aigc.visible) result = await draw(result, [m.aigc.visible], 0);
    // 编码器的色彩选项只写标签，像素必须在色度抽样时按相同的矩阵与范围转换。
    // 7.1 的 libx264 实测仅给输出参数时原色和传输仍为 unknown，需同步标记滤镜输出帧。
    // 4:2:0 每个色度样本只平均本组像素，避免双三次滤波跨过分屏边界串色。
    filters.push(result + "scale=out_color_matrix=bt709:out_range=tv:flags=area,format=yuv420p," +
      "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv" +
      (r.onTiming ? ",bench=stop" : "") + "[out]");
    return { args, script: filters.join(";\n") };
  };
}
