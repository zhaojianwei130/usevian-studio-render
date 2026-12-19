/** 仅按调用方提供的服务方和内容编号写入 MP4 标准标签。 */
export interface AigcMetadataOpts {
  /** Content production ID (use projectId / compositionId) */
  contentId: string;
  /** 直接构造标签时，缺失的服务方与内容编号都标为未知。 */
  serviceProvider?: string;
}

/** Strip characters with special meaning inside shell double-quoted strings to prevent injection (values are interpolated into `-metadata k="..."`). */
function sanitize(v: string): string {
  return String(v ?? "").replace(/["$\\`\r\n]/g, "").trim();
}

/** The three GB 45438 metadata fields as [key, value] pairs (shared by the shell-string and argv builders). */
export function buildAigcMetadataFields(opts: AigcMetadataOpts): Array<[string, string]> {
  const provider = sanitize(opts.serviceProvider ?? "") || "unknown";
  const id = sanitize(opts.contentId).slice(0, 64) || "unknown";
  // Three required fields: AI-generated/synthesized tag (AIGC=1 / 内容=AI生成合成) + service provider + content production ID
  const triple = `AIGC=1; 内容=AI生成合成; 服务提供者=${provider}; 内容制作编号=${id}`;
  return [
    ["comment", triple],
    ["copyright", `AI-generated content by ${provider}`],
    ["description", `本视频含AI生成合成内容（服务提供者:${provider} 编号:${id}）`],
  ];
}

/** Builds the ffmpeg `-metadata` argument string for GB 45438 implicit labeling (appended to the compose command, before the output file path). */
export function buildAigcMetadataArgs(opts: AigcMetadataOpts): string {
  return buildAigcMetadataFields(opts).map(([k, v]) => `-metadata ${k}="${v}"`).join(" ");
}

/**
 * Same three fields as raw ffmpeg argv tokens (`["-metadata", "comment=...", ...]`) for the shell-free
 * execFile compose path: values are passed verbatim to ffmpeg (no shell), so no double-quote wrapping.
 */
export function buildAigcMetadataArgv(opts: AigcMetadataOpts): string[] {
  return buildAigcMetadataFields(opts).flatMap(([k, v]) => ["-metadata", `${k}=${v}`]);
}
