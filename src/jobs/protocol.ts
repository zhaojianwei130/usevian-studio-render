const idPattern = /^[A-Za-z0-9_-]{1,64}$/;

interface BaseJob {
  job_id: string;
  render_id: string;
  asset_urls: Record<string, string>;
  callback_url: string;
  callback_token: string;
  timeout_ms: number;
}

export type Job = BaseJob & (
  | { kind: "probe" }
  | { kind: "compose"; manifest_url: string; output_urls: { video: string; cover?: string } }
);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(field + " 无效");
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
  check(kind === "compose" || kind === "probe", "kind");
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
  const manifest_url = url(value.manifest_url, "manifest_url");
  check(object(output_urls), "output_urls");
  for (const address of Object.values(output_urls)) url(address, "output_urls");
  const video = url(output_urls.video, "output_urls.video");
  const cover = output_urls.cover === undefined ? undefined : url(output_urls.cover, "output_urls.cover");
  return { ...base, kind, manifest_url, output_urls: { video, cover } };
}

// 只使用固定文案，避免把网络错误、子进程参数或执行器异常里的凭据带出容器。
const failures = {
  download_failed: ["素材或清单下载失败", true],
  asset_too_large: ["下载文件超过大小限制", false],
  timeout: ["作业超时", true],
  invalid_manifest: ["清单无效", false],
  unsupported_feature: ["暂不支持此合成功能", false],
  compose_failed: ["合成或媒体探测失败", false],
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
