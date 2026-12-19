import { invalid } from "./errors.ts";
import { parseStructure, type Asset, type Graphic } from "./schema.ts";
import { span, timeline, visibleFrames } from "./timeline.ts";

export function validateManifest(value: unknown, maxMs = 180_000) {
  const manifest = parseStructure(value);
  const { scenes, assets, canvas, audio, aigc } = manifest;
  const timing = timeline(scenes, canvas.fps, maxMs);
  const warnings: { code: string; path: string }[] = [];
  const references = new Map<string, string>();

  function asset(id: string, path: string, ...types: Asset["type"][]) {
    const entry = assets[id];
    if (!entry) invalid(path, "missing_asset");
    if (!types.includes(entry.type)) invalid(path, "asset_type_mismatch");
    if (!references.has(id)) references.set(id, path);
    return entry;
  }
  function checkRect({ x, y, w, h }: Graphic["rect"], path: string) {
    if (x + w > 1 + 1e-6 || y + h > 1 + 1e-6) invalid(path + ".rect", "invalid_rect");
  }
  function graphic(g: Graphic, path: string, offset: number, length: number) {
    asset(g.svg, path + ".svg", "svg");
    checkRect(g.rect, path);
    const result = span(length, g.start_ms, g.end_ms, path);
    for (const code of result.warnings) warnings.push({ code, path });
    if (result.span && !visibleFrames(offset + g.start_ms, offset + result.span[1], canvas.fps)) {
      warnings.push({ code: "span_invisible", path });
    }
  }

  for (const [i, s] of scenes.entries()) {
    const path = `scenes[${i}]`;
    for (const [j, l] of s.layers.entries()) {
      const at = `${path}.layers[${j}]`;
      const src = l.kind === "media" ? asset(l.asset, at + ".asset", "image", "video")
        : asset(l.asset, at + ".asset", "video");
      checkRect(l.rect, at);
      if (src.type === "video" && (l.in_ms >= l.out_ms || l.out_ms > src.duration_ms)) {
        invalid(at, "invalid_trim");
      }
    }
    for (const key of ["captions", "overlays"] as const) {
      s[key].forEach((g, j) => graphic(g, `${path}.${key}[${j}]`, timing.starts_ms[i]!, s.duration_ms));
    }
  }
  for (const key of ["voice", "music", "sfx"] as const) {
    audio[key].forEach((item, i) => asset(item.asset, `audio.${key}[${i}].asset`, "audio"));
  }
  if (aigc.visible) graphic(aigc.visible, "aigc.visible", 0, timing.total_ms);

  // 优先报告无效清单，只有完整通过语义检查的清单才做能力判断。
  for (const [i, s] of scenes.entries()) {
    const path = `scenes[${i}]`;
    if (!["none", "fade"].includes(s.transition_in.type)) invalid(path + ".transition_in.type", "unsupported_feature");
    if (!s.layers.length) invalid(path + ".layers", "unsupported_feature");
    for (const [j, l] of s.layers.entries()) {
      const at = `${path}.layers[${j}]`;
      if (l.kind === "avatar") invalid(at + ".kind", "unsupported_feature");
      if (j > 0) invalid(at, "unsupported_feature");
      const { x, y, w, h } = l.rect;
      if (x !== 0 || y !== 0 || w !== 1 || h !== 1) invalid(at + ".rect", "unsupported_feature");
    }
  }
  return { manifest, timing, warnings, references };
}

