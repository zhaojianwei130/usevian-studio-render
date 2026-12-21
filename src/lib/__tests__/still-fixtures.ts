// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ffmpegBin } from "../ffmpeg-path.ts";
import { fixture, scene } from "./manifest-fixtures.ts";

export async function stillAssets(dir: string) {
  const red = join(dir, "red"), mark = join(dir, "mark");
  await promisify(execFile)(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180", "-frames:v", "1",
    "-f", "image2", "-c:v", "png", "-update", "1", red,
  ]);
  await writeFile(mark, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">' +
    '<rect width="100" height="100" fill="white"/></svg>');
  return { red, mark };
}

export function stillManifest() {
  const m = fixture(320, 180);
  const single = scene("red", 1000);
  m.scenes = [single];
  const mark = { svg: "mark", start_ms: 0, end_ms: 1000, rect: { x: 0, y: 0, w: 0.125, h: 0.25 } };
  m.aigc = { visible: mark, metadata: { provider: "服务方", content_id: "图1", label: "人工智能生成" } };
  single.captions.push({ ...mark, rect: { ...mark.rect, x: 0.5 } });
  single.overlays.push({ ...mark, enter: "none", start_ms: 500, rect: { ...mark.rect, y: 0.5 } });
  return m;
}
