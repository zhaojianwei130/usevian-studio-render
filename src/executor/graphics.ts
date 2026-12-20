import { join } from "node:path";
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

// 一个作业内共享 PNG，入场动画只需为前 250 毫秒的不同状态栅格化。
export function graphics(render: Render, dir: string) {
  const canvas = render.manifest.canvas;
  const cache = new Map<string, Promise<string>>();
  async function raster(id: string, ratio: number, width: number, height: number, alpha: number) {
    const file = join(dir, `sprite-${cache.size}.png`);
    const source = await svg(render, id);
    const input = await sharp(source, { density: Math.min(100000, Math.max(1, Math.ceil(72 * ratio))) })
      .resize(width, height, { fit: "fill" }).ensureAlpha().raw().toBuffer();
    if (alpha < 1) {
      for (let i = 3; i < input.length; i += 4) input[i] = round(input[i]! * alpha);
    }
    await sharp(input, { raw: { width, height, channels: 4 } }).png().toFile(file);
    return file;
  }

  return async function* sprites(items: Graphic[], offset: number, first: number, end: number) {
    for (const g of items) {
      const rect = pixels(canvas, g.rect);
      if (!rect.width || !rect.height) continue;
      const start = offset + g.start_ms;
      const stop = Math.min(end, firstFrame(offset + g.end_ms, canvas.fps));
      for (let k = Math.max(first, firstFrame(start, canvas.fps)); k < stop; k++) {
        render.signal.throwIfAborted();
        const ms = (k * 1000 - start * canvas.fps) / canvas.fps;
        const u = ease("ease_out_cubic", Math.min(ms / 250, 1));
        const scale = g.enter === "pop" ? 0.6 + 0.4 * u : 1;
        const alpha = g.enter === "pop" ? Math.min(ms / 100, 1)
          : g.enter === "fade" || g.enter === "slide_up" ? u : 1;
        const dy = g.enter === "slide_up" ? 0.05 * canvas.height * (1 - u) : 0;
        if (alpha === 0) continue;
        const asset = render.manifest.assets[g.svg]!;
        if (asset.type !== "svg") throw new Error("需要矢量资产");
        const ratio = scale * Math.min(rect.width / asset.width, rect.height / asset.height);
        const width = Math.max(1, round(asset.width * ratio));
        const height = Math.max(1, round(asset.height * ratio));
        const left = rect.left + round((rect.width - width) / 2);
        const top = rect.top + round((rect.height - height) / 2 + dy);
        if (top >= canvas.height) continue;
        const key = JSON.stringify([g.svg, ratio, alpha]);
        if (!cache.has(key)) cache.set(key, raster(g.svg, ratio, width, height, alpha));
        const fixed = !g.enter || g.enter === "none" || ms >= 250;
        yield { file: await cache.get(key)!, left, top, from: k - first, to: (fixed ? stop - 1 : k) - first };
        if (fixed) break;
      }
    }
  };
}
