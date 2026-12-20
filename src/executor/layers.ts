// SPDX-License-Identifier: AGPL-3.0-only
import type { Scene } from "../manifest/schema.ts";

export { validateManifest as validateComposition } from "../manifest/validate.ts";

export type Layer = Scene["layers"][number];

export function playback(layer: Layer) {
  return layer.kind === "avatar" ? { ...layer, speed: 1, motion: null } : layer;
}
