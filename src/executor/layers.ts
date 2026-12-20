// SPDX-License-Identifier: AGPL-3.0-only
import { invalid, ManifestError } from "../manifest/errors.ts";
import { parseStructure, type Scene } from "../manifest/schema.ts";
import { validateManifest } from "../manifest/validate.ts";

export type Layer = Scene["layers"][number];

export function playback(layer: Layer) {
  return layer.kind === "avatar" ? { ...layer, speed: 1, motion: null } : layer;
}

export function validateComposition(raw: unknown) {
  // 旧接口先检查整份原始清单的结构、引用、矩形和裁剪，最后才判断能力。
  // 仅接管它明确拒绝的图层能力，不能吞掉其他错误或跳过后续场景的检查。
  try {
    return validateManifest(raw);
  } catch (error) {
    if (!(error instanceof ManifestError) || error.code !== "unsupported_feature"
      || !/^scenes\[\d+\]\.layers\[\d+\](?:\.(?:kind|rect))?$/.test(error.path)) throw error;
  }

  const manifest = parseStructure(raw);
  const references = new Map<string, string>();
  const scenes = manifest.scenes.map((scene, i) => {
    for (const [j, layer] of scene.layers.entries()) {
      const path = `scenes[${i}].layers[${j}]`;
      if (layer.kind === "avatar" && layer.chroma !== null) invalid(path + ".chroma", "unsupported_feature");
      if (!references.has(layer.asset)) references.set(layer.asset, path + ".asset");
    }
    // 仅在获取时间轴、文字警告和其他轨道引用时投影到旧接口支持的单层。
    // 保留空层和转场原值，让旧接口继续检查；渲染始终用原始图层。
    const layers = scene.layers.slice(0, 1).map(layer => ({
      kind: "media", asset: layer.asset, rect: { x: 0, y: 0, w: 1, h: 1 }, fit: layer.fit,
      in_ms: layer.in_ms, out_ms: layer.out_ms, speed: playback(layer).speed, volume_db: layer.volume_db,
    }));
    return { ...scene, layers };
  });
  const plan = validateManifest({ ...manifest, scenes });
  for (const [id, path] of plan.references) if (!references.has(id)) references.set(id, path);
  return { ...plan, manifest, references };
}
