import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { ffmpegBin } from "../ffmpeg-path.ts";

export async function makeJobVideo(dir: string, comment?: string) {
  // 下载后的文件只保留资产 id，探测不能依赖扩展名。
  const path = join(dir, "as_1");
  await promisify(execFile)(ffmpegBin(), [
    "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30",
    "-f", "lavfi", "-i", "sine=r=48000", "-t", "2", "-c:v", "libx264",
    "-c:a", "aac", ...(comment === undefined ? [] : ["-metadata", "comment=" + comment]),
    "-f", "mp4", path,
  ]);
  return path;
}

export const expectedVideo = {
  width: 160, height: 90, fps: 30, duration_ms: 2000,
  color: { primaries: null, transfer: null, matrix: null, range: null }, hdr: false,
  video_codec: "h264", audio_codec: "aac", audio_sample_rate: 48000,
};

export const token = "local-only-token".repeat(2);
export const query = "signature=secret-test-value";

export function probeRequest(base: string) {
  return {
    job_id: "作业-一", render_id: "r1", kind: "probe",
    asset_urls: { as_1: base + "/source?" + query },
    callback_url: base + "/cb/", callback_token: token,
  };
}
