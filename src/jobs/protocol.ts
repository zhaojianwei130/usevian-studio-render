import { Buffer } from "node:buffer";
// 宿主确认未启动后，给最后一次查询和超时通知留出时间。
export const startReserveMs = 8_000;
export const startClockSkewMs = 30_000;

const idPattern = /^[A-Za-z0-9_-]{1,64}$/;

interface BaseJob {
  job_id: string;
  render_id: string;
  asset_urls: Record<string, string>;
  callback_url: string;
  callback_token: string;
  timeout_ms: number;
}

export interface TranscodeOptions {
  width: number;
  height: number;
  fit: "crop" | "blur_fill" | "pad";
  fps?: number;
  trim_ms?: number;
  video_max_kbps: number;
  crf: number;
  audio_kbps: number;
  max_bytes?: number;
  cover_at_ms?: number;
}

type OutputUrls = { video: string; cover?: string };

export type Job = BaseJob & (
  | { kind: "probe" }
  | { kind: "compose"; manifest_url: string; output_urls: OutputUrls }
  | { kind: "still"; manifest_url: string; output_urls: { image: string }; still: { format: "png"; at_ms: number } }
  | { kind: "transcode"; transcode: TranscodeOptions; output_urls: OutputUrls }
);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(field + " 无效");
}

function onlyKeys(value: Record<string, unknown>, keys: string[], field: string) {
  check(Object.keys(value).every(key => keys.includes(key)), field);
}

function parseTranscode(value: unknown, needsCover: boolean): TranscodeOptions {
  check(object(value), "transcode");
  onlyKeys(value, ["width", "height", "fit", "fps", "trim_ms", "video_max_kbps", "crf",
    "audio_kbps", "max_bytes", "cover_at_ms"], "transcode");
  function integer(n: unknown, key: string, min = 1, max = Number.MAX_SAFE_INTEGER): asserts n is number {
    check(typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max, "transcode." + key);
  }
  const { width, height, fit, fps, trim_ms, video_max_kbps, crf, audio_kbps, max_bytes, cover_at_ms } = value;
  integer(width, "width", 128, 4096);
  integer(height, "height", 128, 4096);
  check(width % 2 === 0 && height % 2 === 0, "转码宽高");
  check(fit === "crop" || fit === "blur_fill" || fit === "pad", "transcode.fit");
  if (fps !== undefined) check(typeof fps === "number" && Number.isFinite(fps) && fps > 0, "transcode.fps");
  if (trim_ms !== undefined) integer(trim_ms, "trim_ms");
  // FFmpeg 的 bufsize 以比特计，须能容纳两倍最大码率（有符号 32 位）。
  integer(video_max_kbps, "video_max_kbps", 1, Math.floor(0x7fffffff / 2000));
  integer(crf, "crf", 18, 30);
  integer(audio_kbps, "audio_kbps", 64, 320);
  if (max_bytes !== undefined) integer(max_bytes, "max_bytes");
  if (needsCover || cover_at_ms !== undefined) integer(cover_at_ms, "cover_at_ms", 0);
  return { width, height, fit, fps, trim_ms, video_max_kbps, crf, audio_kbps, max_bytes, cover_at_ms };
}

export function parseJob(value: unknown, allowHttp: boolean): Job {
  function url(raw: unknown, field: string): string {
    check(typeof raw === "string" && /^https?:\/\//i.test(raw) && URL.canParse(raw), field);
    const parsed = new URL(raw);
    check((parsed.protocol === "https:" || allowHttp && parsed.protocol === "http:")
      && !parsed.username && !parsed.password && !raw.includes("#"), field);
    return parsed.href;
  }

  check(object(value), "请求体");
  const { job_id, render_id, kind, callback_token, asset_urls, output_urls, timeout_ms = 900_000 } = value;
  check(typeof job_id === "string" && job_id.trim(), "job_id");
  check(typeof render_id === "string" && idPattern.test(render_id), "render_id");
  check(kind === "compose" || kind === "probe" || kind === "still" || kind === "transcode", "kind");
  check(typeof timeout_ms === "number" && Number.isInteger(timeout_ms)
    && timeout_ms > 0 && timeout_ms <= 1_800_000, "timeout_ms");
  check(typeof callback_token === "string" && Buffer.byteLength(callback_token) >= 32, "callback_token");
  const callback_url = url(value.callback_url, "callback_url");
  check(object(asset_urls), "asset_urls");
  const assets: Record<string, string> = Object.create(null);
  for (const [id, address] of Object.entries(asset_urls)) {
    check(idPattern.test(id), "资产 id");
    assets[id] = url(address, "asset_urls");
  }
  const base = { job_id, render_id, callback_url, callback_token, timeout_ms, asset_urls: assets };
  if (kind === "probe") {
    check(Object.keys(assets).length === 1 && value.manifest_url === undefined
      && (output_urls === undefined || object(output_urls) && !Object.keys(output_urls).length), "probe 参数");
    return { ...base, kind };
  }
  check(object(output_urls), "output_urls");
  if (kind === "still") {
    onlyKeys(value, ["job_id", "render_id", "kind", "callback_url", "callback_token", "timeout_ms",
      "asset_urls", "manifest_url", "output_urls", "still"], "静态图作业");
    onlyKeys(output_urls, ["image"], "output_urls");
    const image = url(output_urls.image, "output_urls.image");
    const manifest_url = url(value.manifest_url, "manifest_url");
    check(object(value.still), "still");
    onlyKeys(value.still, ["format", "at_ms"], "still");
    const { format, at_ms = 0 } = value.still;
    check(format === "png", "still.format");
    check(typeof at_ms === "number" && Number.isSafeInteger(at_ms) && at_ms >= 0, "still.at_ms");
    return { ...base, kind, manifest_url, output_urls: { image }, still: { format, at_ms } };
  }
  const video = url(output_urls.video, "output_urls.video");
  const cover = output_urls.cover === undefined ? undefined : url(output_urls.cover, "output_urls.cover");
  distinctOutputs(video, cover);
  if (kind === "transcode") {
    onlyKeys(value, ["job_id", "render_id", "kind", "callback_url", "callback_token", "timeout_ms",
      "asset_urls", "output_urls", "transcode"], "转码作业");
    check(Object.keys(assets).length === 1 && Object.hasOwn(assets, "source"), "asset_urls.source");
    onlyKeys(output_urls, ["video", "cover"], "output_urls");
    const transcode = parseTranscode(value.transcode, cover !== undefined);
    return { ...base, kind, transcode, output_urls: { video, cover } };
  }
  const manifest_url = url(value.manifest_url, "manifest_url");
  for (const address of Object.values(output_urls)) url(address, "output_urls");
  return { ...base, kind, manifest_url, output_urls: { video, cover } };
}

// 视频和封面写到同一个上传地址时，后传的封面会覆盖成片，回调却仍按视频报成功。
// 按实际请求目标比较：空查询分隔符等写法不同、请求路径相同的地址也算重复。
function distinctOutputs(video: string, cover: string | undefined) {
  const target = (raw: string) => { const u = new URL(raw); return u.origin + u.pathname + u.search; };
  check(cover === undefined || target(cover) !== target(video), "output_urls 不能重复");
}

// 只使用固定文案，避免把网络错误、子进程参数或执行器异常里的凭据带出容器。
const failures = {
  download_failed: ["素材或清单下载失败", true],
  asset_too_large: ["下载文件超过大小限制", false],
  timeout: ["作业超时", true],
  invalid_manifest: ["清单无效", false],
  unsupported_feature: ["暂不支持此合成功能", false],
  compose_failed: ["合成或媒体探测失败", false],
  source_invalid: ["源文件不是可解码的视频", false],
  too_large: ["成片超过大小上限", false],
  upload_failed: ["产物上传失败", true],
  internal: ["服务内部错误或正在关闭", true],
} as const;

export class JobError extends Error {
  constructor(readonly code: keyof typeof failures) {
    super(failures[code][0]);
  }

  payload() {
    return { code: this.code, message: failures[this.code][0], retryable: failures[this.code][1] };
  }
}
