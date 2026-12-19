import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { invalid } from "../manifest/errors.ts";
import { placement } from "../manifest/geometry.ts";
import { firstFrame, round, transitionProgress } from "../manifest/timeline.ts";
import { decoder } from "./decoder.ts";
import { graphics } from "./graphics.ts";
import type { Render } from "./local.ts";
import type { Job } from "./types.ts";

async function openScene(r: Render, index: number) {
  const { manifest: m, timing, paths, signal } = r;
  const { width, height, fps, background } = m.canvas;
  const scene = m.scenes[index]!;
  const start = timing.starts_ms[index]!;
  const layer = scene.layers[0]!;
  if (layer.kind !== "media") throw new Error("需要媒体图层");
  const asset = m.assets[layer.asset]!;
  if (asset.type !== "image" && asset.type !== "video") throw new Error("需要图片或视频");
  const draw = graphics(r, [...scene.captions, ...scene.overlays], start, scene.duration_ms);
  const raw = { width, height, channels: 3 as const };
  const image = asset.type === "image" ? await readFile(paths[layer.asset]!, { signal }) : null;
  if (image && (await sharp(image).metadata()).format === "svg") {
    invalid(r.references.get(layer.asset)!, "asset_type_mismatch");
  }
  const video = image ? null : await decoder(r, layer, scene.duration_ms);
  let still: Buffer | undefined;
  let blurred: Buffer | undefined;

  const media = async (ms: number) => {
    if (still) return still;
    const data = await video?.at(ms);
    const source = () => data ? sharp(data.frame, { raw: data.raw }) : sharp(image!);
    const box = placement(m.canvas, asset, layer.fit, layer.motion, ms / scene.duration_ms);
    const x = round(box.left);
    const y = round(box.top);
    const w = Math.max(1, round(box.width));
    const h = Math.max(1, round(box.height));
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const region = {
      left: left - x, top: top - y,
      width: Math.min(width, x + w) - left, height: Math.min(height, y + h) - top,
    };
    const front = source().resize(w, h, { fit: "fill" }).extract(region);
    let frame: Buffer;
    if (region.width === width && region.height === height && layer.fit !== "blur_fill") {
      frame = await front.flatten({ background }).raw().toBuffer();
    } else {
      if (layer.fit === "blur_fill" && !blurred) {
        blurred = await source().resize(width, height, { fit: "cover" }).flatten({ background })
          .blur(0.03 * Math.min(width, height)).linear(0.8).raw().toBuffer();
      }
      const base = blurred ? sharp(blurred, { raw }) : sharp({ create: { ...raw, background } });
      const { data: input, info } = await front.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      frame = await base.composite([{ input, raw: info, left, top }]).removeAlpha().raw().toBuffer();
      if (video) blurred = undefined;
    }
    if (image && !layer.motion) still = frame;
    return frame;
  }
  return {
    end: firstFrame(start + scene.duration_ms, fps),
    async frame(k: number) {
      const ms = (k * 1000 - start * fps) / fps;
      return draw(await media(ms), k);
    },
    close: () => video?.close(),
  };
}

// 在 sRGB 通道上直接混合，不能让编码器先对两个场景分别做色度抽样。
function blend(a: Buffer, b: Buffer, p: number) {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(a[i]! * (1 - p) + b[i]! * p);
  return out;
}

export async function* frames(r: Render, progress: Job["onProgress"]) {
  const { manifest: m, timing, signal } = r;
  const { fps, width, height } = m.canvas;
  const badge = graphics(r, m.aigc.visible ? [m.aigc.visible] : [], 0, timing.total_ms);
  const active = new Map<number, Awaited<ReturnType<typeof openScene>>>();
  let next = 0;
  let previous = 0;
  try {
    for (let k = 0; k < timing.frames; k++) {
      signal.throwIfAborted();
      for (const [i, scene] of active) {
        if (k >= scene.end) {
          await scene.close();
          active.delete(i);
        }
      }
      if (next < m.scenes.length && k === firstFrame(timing.starts_ms[next]!, fps)) {
        active.set(next, await openScene(r, next));
        next++;
      }
      let output: Buffer | undefined;
      for (const [i, scene] of active) {
        const frame = await scene.frame(k);
        if (!output) output = frame;
        else {
          const p = transitionProgress(k, fps, timing.starts_ms[i]!, m.scenes[i]!.transition_in.duration_ms);
          if (p === null) throw new Error("转场与时间轴不一致");
          output = blend(output, frame, p);
        }
      }
      const frame = await badge(output!, k);
      if (frame.length !== width * height * 3) throw new Error("帧尺寸不符");
      yield frame;
      const percent = 10 + Math.floor(85 * (k + 1) / timing.frames);
      if (percent > previous) progress(percent);
      previous = percent;
    }
  } finally {
    for (const scene of active.values()) await scene.close();
  }
}
