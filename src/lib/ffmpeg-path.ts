/** 允许部署环境指定二进制路径，调用方直接将其交给 execFile。 */
export function ffmpegBin(): string {
  return process.env.FFMPEG_PATH || "ffmpeg";
}

export function ffprobeBin(): string {
  return process.env.FFPROBE_PATH || "ffprobe";
}
