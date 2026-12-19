import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { ease, pixels } from "../manifest/geometry.ts";
import type { Graphic } from "../manifest/schema.ts";
import { firstFrame, round } from "../manifest/timeline.ts";
import { invalid } from "../manifest/errors.ts";
import type { Render } from "./local.ts";

async function svg(render: Render, id: string) {
  const bytes = await readFile(render.paths[id]!, { signal: render.signal });
  const text = bytes.toString("utf8");
  // 仅接受规范的轮廓子集，不将外部资源、实体或文字交给栅格器。
  if (!/<svg\b/.test(text) || /<\s*(?!\/?(?:svg|path|g|rect|circle|ellipse)\b|\?xml\s)|\b(?:href|on\w+)\s*=|url\s*\(|@import|\0/i.test(text)) {
    invalid(render.references.get(id)!, "invalid_svg");
  }
  return bytes;
}

type Sprite = { input: Buffer; width: number; height: number; top: number; left: number };

// 只遍历贴片覆盖的区域，避免每个小角标都让整张画布做一次 RGBA 转换。
function paint(rgb: Buffer, stride: number, { input, left, top, width, height }: Sprite) {
  for (let y = 0; y < height && (top + y) * stride < rgb.length; y++) {
    let dest = (top + y) * stride + left * 3;
    for (let x = 0; x < width; x++, dest += 3) {
      const src = (y * width + x) * 4;
      const alpha = input[src + 3]! / 255;
      if (alpha === 0) continue;
      for (let c = 0; c < 3; c++) {
        rgb[dest + c] = Math.round(rgb[dest + c]! * (1 - alpha) + input[src + c]! * alpha);
      }
    }
  }
}

export function graphics(render: Render, items: Graphic[], offset: number, duration: number) {
  const canvas = render.manifest.canvas;
  const entries = items.map(g => {
    const rect = pixels(canvas, g.rect);
    const start = offset + g.start_ms;
    const first = firstFrame(start, canvas.fps);
    const end = firstFrame(offset + Math.min(g.end_ms, duration), canvas.fps);
    let cached: Sprite | undefined;
    return async (k: number): Promise<Sprite | undefined> => {
      if (k >= end) cached = undefined;
      if (k < first || k >= end || !rect.width || !rect.height) return;
      if (cached) return cached;
      const ms = (k * 1000 - start * canvas.fps) / canvas.fps;
      const u = ease("ease_out_cubic", Math.min(ms / 250, 1));
      const scale = g.enter === "pop" ? 0.6 + 0.4 * u : 1;
      const alpha = g.enter === "pop" ? Math.min(ms / 100, 1)
        : g.enter === "fade" || g.enter === "slide_up" ? u : 1;
      const dy = g.enter === "slide_up" ? 0.05 * canvas.height * (1 - u) : 0;
      if (alpha === 0) return;
      const asset = render.manifest.assets[g.svg]!;
      if (asset.type !== "svg") throw new Error("需要矢量资产");
      const ratio = scale * Math.min(rect.width / asset.width, rect.height / asset.height);
      const width = Math.max(1, round(asset.width * ratio));
      const height = Math.max(1, round(asset.height * ratio));
      const left = rect.left + round((rect.width - width) / 2);
      const top = rect.top + round((rect.height - height) / 2 + dy);
      if (top >= canvas.height) return;
      const source = await svg(render, g.svg);
      const input = await sharp(source, { density: Math.min(100000, Math.max(1, Math.ceil(72 * ratio))) })
        .resize(width, height, { fit: "fill" }).ensureAlpha().raw().toBuffer();
      if (alpha < 1) {
        for (let i = 3; i < input.length; i += 4) input[i] = round(input[i]! * alpha);
      }
      const overlay = { input, width, height, top, left };
      if (!g.enter || g.enter === "none" || ms >= 250) cached = overlay;
      return overlay;
    };
  });
  return async (frame: Buffer, k: number) => {
    let output: Buffer | undefined;
    for (const entry of entries) {
      const layer = await entry(k);
      if (layer) {
        output ??= Buffer.from(frame);
        paint(output, canvas.width * 3, layer);
      }
    }
    return output ?? frame;
  };
}
