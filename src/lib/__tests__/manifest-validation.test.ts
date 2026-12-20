import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseStructure, type Manifest } from "../../manifest/schema.ts";
import { validateManifest } from "../../manifest/validate.ts";
import { fixture, full } from "./manifest-fixtures.ts";

function rejects(change: (m: Manifest) => void, reason: string, path: string) {
  const m = fixture();
  change(m);
  expect(() => validateManifest(m)).toThrow(expect.objectContaining({
    code: reason === "unsupported_feature" ? reason : "invalid_manifest",
    message: `${reason} @ ${path}`,
  }));
}

it("对照仓库 Schema 验证必填字段与封闭对象", () => {
  type Schema = { required?: string[]; properties?: Record<string, Schema>; items?: Schema; oneOf?: Schema[] };
  const schema: Schema = JSON.parse(readFileSync("schema/manifest.schema.json", "utf8"));
  const m = fixture();
  function visit(s: Schema, value: unknown) {
    if (s.items && Array.isArray(value)) return value.forEach(item => visit(s.items!, item));
    if (s.oneOf) return visit(s.oneOf[0]!, value);
    if (!s.required) return;
    const obj = value as Record<string, unknown>;
    obj.extra = 1;
    expect(() => parseStructure(m)).toThrow("unknown_field");
    delete obj.extra;
    for (const key of s.required) {
      const saved = obj[key];
      delete obj[key];
      expect(() => parseStructure(m)).toThrow();
      obj[key] = saved;
      visit(s.properties![key]!, saved);
    }
  }
  visit(schema, m);
  expect(parseStructure(m)).toEqual(m);
});

it("先校验结构和语义，再判断能力", () => {
  rejects(m => { m.canvas.width = 161; }, "invalid_structure", "canvas.width");
  rejects(m => { m.scenes[0]!.transition_in.type = "fade"; }, "first_scene_transition", "scenes[0].transition_in.type");
  rejects(m => { m.scenes[1]!.transition_in.duration_ms = 501; }, "transition_too_long", "scenes[1].transition_in.duration_ms");
  rejects(m => { m.scenes[0]!.layers[0]!.asset = "constructor"; }, "missing_asset", "scenes[0].layers[0].asset");
  rejects(m => { m.scenes[0]!.layers[0]!.asset = "tone"; }, "asset_type_mismatch", "scenes[0].layers[0].asset");
  rejects(m => { m.scenes[1]!.layers[0]!.out_ms++; }, "invalid_trim", "scenes[1].layers[0]");
  rejects(m => { m.scenes[1]!.layers[0]!.rect.w = 1.1; }, "invalid_rect", "scenes[1].layers[0].rect");
  rejects(m => { m.audio.voice.push({ asset: "tone", gain_db: 0, start_ms: -1 }); }, "negative_time", "audio.voice[0].start_ms");
});

it("不可见警告按全局帧边界计算，保留位置", () => {
  const m = fixture();
  m.scenes[0]!.duration_ms = 1010;
  m.scenes[1]!.captions = [[0, 20], [900, 1200], [1000, 1100]].map(([a, b]) => ({
    start_ms: a!, end_ms: b!, svg: "mark", rect: full,
  }));
  expect(validateManifest(m).warnings).toEqual(["span_invisible", "span_truncated", "span_out_of_scene"]
    .map((code, i) => ({ code, path: `scenes[1].captions[${i}]` })));
});

for (const type of ["slide_left", "slide_up", "zoom", "wipe"] as const) {
  it("接受并保留进入转场 " + type, () => {
    const m = fixture();
    m.scenes[1]!.transition_in.type = type;
    expect(validateManifest(m).manifest.scenes[1]!.transition_in).toEqual({ type, duration_ms: 400 });
  });
}

it("空图层仍不支持，超过八层违反清单结构", () => {
  rejects(m => { m.scenes[0]!.layers = []; }, "unsupported_feature", "scenes[0].layers");
  rejects(m => { m.scenes[0]!.layers = Array(9).fill(m.scenes[1]!.layers[0]!); }, "invalid_structure", "scenes[0].layers");
});

it("接受最多八个媒体图层并保留非全屏矩形", () => {
  const m = fixture();
  const layers = m.scenes[0]!.layers;
  layers[0]!.rect.w = 0.7;
  layers.push(...Array(7).fill(m.scenes[1]!.layers[0]!));
  expect(validateManifest(m).manifest.scenes[0]!.layers).toEqual(layers);
});

it.each(["none", "circle", "rounded"] as const)("接受未启用色键的数字人遮罩 %s", mask => {
  const m = fixture();
  m.scenes[1]!.layers = [{
    kind: "avatar", asset: "blue", rect: full, in_ms: 0, out_ms: 800,
    volume_db: null, mask, chroma: null, fit: "contain",
  }];
  expect(validateManifest(m).manifest.scenes[1]!.layers).toEqual(m.scenes[1]!.layers);
});
