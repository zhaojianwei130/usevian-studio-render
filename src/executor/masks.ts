// SPDX-License-Identifier: AGPL-3.0-only
import { join } from "node:path";
import sharp from "sharp";
import { round } from "../manifest/timeline.ts";

type Shape = "circle" | "rounded";

// 使用像素边界构造矢量轮廓，让栅格器按覆盖率抗锯齿。每种尺寸只生成一次灰度图。
export function masks(dir: string) {
  const cache = new Map<string, Promise<string>>();
  async function raster(shape: Shape, width: number, height: number, file: string) {
    const radius = round(Math.min(width, height) * 0.08);
    const path = shape === "circle"
      ? `<ellipse cx="${width / 2}" cy="${height / 2}" rx="${width / 2}" ry="${height / 2}"/>`
      : `<rect width="${width}" height="${height}" rx="${radius}"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${path}</svg>`;
    await sharp(Buffer.from(svg)).extractChannel("alpha").png().toFile(file);
    return file;
  }
  return (shape: Shape, width: number, height: number) => {
    const key = `${shape}-${width}-${height}`;
    if (!cache.has(key)) cache.set(key, raster(shape, width, height, join(dir, `mask-${key}.png`)));
    return cache.get(key)!;
  };
}
