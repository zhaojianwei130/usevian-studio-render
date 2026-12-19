import { invalid } from "./errors.ts";

// 运行镜像只有 dist，按 v1 的封闭对象逐项解析，返回值类型与检查共用同一份定义。
type Parse<T> = (value: unknown, path: string) => T;
type Fields = Record<string, Parse<unknown>>;
type Parsed<F extends Fields> = { [K in keyof F]: ReturnType<F[K]> };

function record(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path);
  return value as Record<string, unknown>;
}

function object<F extends Fields>(fields: F): Parse<Parsed<F>> {
  return (value, path) => {
    const input = record(value, path || "$");
    const child = (key: string) => path ? path + "." + key : key;
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(fields, key)) {
        // 只把普通字段名放进回调，避免回显用户输入的任意字符串。
        invalid(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) ? child(key) : path || "$", "unknown_field");
      }
    }
    const result: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(fields)) {
      result[key] = parse(Object.hasOwn(input, key) ? input[key] : undefined, child(key));
    }
    return result as Parsed<F>;
  };
}

function list<T>(parse: Parse<T>, limit = Infinity): Parse<T[]> {
  return (v, p) => {
    if (!Array.isArray(v) || v.length > limit) invalid(p);
    if (p === "scenes" && !v.length) invalid(p, "no_scene");
    return v.map((item, i) => parse(item, `${p}[${i}]`));
  };
}

function nullable<T>(parse: Parse<T>): Parse<T | null> {
  return (v, p) => v === null ? null : parse(v, p);
}

function oneOf<const T extends string | number>(...items: T[]): Parse<T> {
  return (v, p) => items.includes(v as T) ? v as T : invalid(p, p === "version" ? "unsupported_version" : undefined);
}

const string: Parse<string> = (v, p) => typeof v === "string" ? v : invalid(p);
const bool: Parse<boolean> = (v, p) => typeof v === "boolean" ? v : invalid(p);
const id: Parse<string> = (v, p) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : invalid(p);
const color: Parse<string> = (v, p) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : invalid(p);

function number(min = -Infinity, max = Infinity, reason?: string): Parse<number> {
  return (v, p) => typeof v === "number" && Number.isFinite(v) && min <= v && v <= max ? v : invalid(p, reason);
}
const ms: Parse<number> = (v, p) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) invalid(p);
  if (v < 0) invalid(p, /\.(in|out)_ms$/.test(p) ? "invalid_trim" : "negative_time");
  return v;
};
const dimension: Parse<number> = (v, p) => ms(v, p) || invalid(p);
const even: Parse<number> = (v, p) => {
  const n = number(160, 4096)(v, p);
  return n % 2 === 0 ? n : invalid(p);
};
const dimensions = { width: dimension, height: dimension };
const assetTypes = {
  image: object({ type: oneOf("image"), ...dimensions }),
  video: object({ type: oneOf("video"), ...dimensions, duration_ms: ms }),
  audio: object({ type: oneOf("audio"), duration_ms: ms }),
  svg: object({ type: oneOf("svg"), ...dimensions }),
};
export type Asset = ReturnType<(typeof assetTypes)[keyof typeof assetTypes]>;
const assets: Parse<Record<string, Asset>> = (v, p) => {
  const result: Record<string, Asset> = Object.create(null);
  for (const [key, entry] of Object.entries(record(v, p))) {
    id(key, p);
    const path = p + "." + key;
    const type = oneOf("image", "video", "audio", "svg")(record(entry, path).type, path + ".type");
    result[key] = assetTypes[type](entry, path);
  }
  return result;
};

const origin = number(0, Infinity, "invalid_rect");
const extent = number(Number.MIN_VALUE, Infinity, "invalid_rect");
const rect = object({ x: origin, y: origin, w: extent, h: extent });
const point = object({ scale: number(1, 3), cx: number(0, 1), cy: number(0, 1) });
const motion = nullable(object({
  from: point, to: point,
  easing: oneOf("linear", "ease_in_cubic", "ease_out_cubic", "ease_in_out_cubic"),
}));
const common = { asset: id, rect, in_ms: ms, out_ms: ms, volume_db: nullable(number()) };
const media = object({
  kind: oneOf("media"), ...common, fit: oneOf("cover", "contain", "blur_fill"),
  speed: number(0.5, 2, "invalid_speed"),
  motion: (v, p) => v === undefined ? null : motion(v, p),
});
const avatar = object({
  kind: oneOf("avatar"), ...common, fit: oneOf("cover", "contain"),
  mask: oneOf("none", "circle", "rounded"),
  chroma: nullable(object({ color, similarity: number(), blend: number() })),
});
const layer = (v: unknown, p: string) => record(v, p).kind === "avatar" ? avatar(v, p) : media(v, p);
const caption = { start_ms: ms, end_ms: ms, svg: id, rect };
const scene = object({
  id, duration_ms: ms,
  transition_in: object({
    type: oneOf("none", "fade", "slide_left", "slide_up", "zoom", "wipe"), duration_ms: ms,
  }),
  layers: list(layer, 8), captions: list(object(caption), 200),
  overlays: list(object({ ...caption, enter: oneOf("none", "fade", "pop", "slide_up") }), 20),
});
const sound = { asset: id, start_ms: ms, gain_db: number() };
const parse = object({
  version: oneOf(1), id,
  canvas: object({ width: even, height: even, fps: oneOf(30), background: color }),
  assets, scenes: list(scene, 100),
  audio: object({
    voice: list(object(sound)),
    music: list(object({ ...sound, loop: bool, fade_out_ms: ms, duck_db: number() })),
    sfx: list(object(sound)),
  }),
  aigc: object({
    visible: nullable(object(caption)),
    metadata: nullable(object({ provider: string, content_id: string, label: string })),
  }),
  output: object({
    loudness_lufs: number(-24, -9), audio_sample_rate: oneOf(48000),
    video: object({ codec: oneOf("h264"), crf: number(15, 30) }),
  }),
  extras: object({ cover_at_ms: nullable(ms), srt: bool, jianying: bool }),
});

export type Manifest = ReturnType<typeof parse>;
export type Scene = ReturnType<typeof scene>;
export type Media = ReturnType<typeof media>;
export type Graphic = Scene["captions"][number] & Partial<Pick<Scene["overlays"][number], "enter">>;

export function parseStructure(value: unknown) {
  return parse(value, "");
}
