import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ffmpegBin } from "../lib/ffmpeg-path.ts";
import { buildComposeInvocation, COMPOSE_TIMEOUT_MS } from "../lib/video-composer/composer.ts";
import { report } from "./compose.ts";
import { makeConfig } from "./fixtures.ts";

const run = promisify(execFile);
const time = "/usr/bin/time";
const env = { ...process.env, LC_ALL: "C" };

async function bench() {
  const dir = await mkdtemp(join(tmpdir(), "render-bench-"));
  try {
    const config = await makeConfig(dir, 5000, 2);
    const output = join(dir, "bench.mp4");
    // 先探测 GNU time 选项，不能因计量失败重跑整次编码。
    const timed = await run(time, ["-v", process.execPath, "-v"], { env }).then(
      result => result.stderr.includes("Maximum resident set size"), () => false,
    );
    const start = performance.now();
    const inv = buildComposeInvocation(config, output);
    const script = join(dir, "filter.txt");
    await writeFile(script, inv.filterComplex);
    const args = [...inv.inputArgs, "-filter_complex_script", script, ...inv.outputArgs];
    const { stderr } = await run(timed ? time : ffmpegBin(), timed ? ["-v", ffmpegBin(), ...args] : args,
      { env, timeout: COMPOSE_TIMEOUT_MS, maxBuffer: 50 * 1024 * 1024 });
    const elapsedMs = Math.round(performance.now() - start);
    const rss = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/)?.[1];
    console.log(JSON.stringify({
      ...await report(output, elapsedMs),
      shots: config.clips.length,
      nodeMaxRssKiB: process.resourceUsage().maxRSS,
      ffmpegMaxRssKiB: rss ? Number(rss) : "未测",
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

bench().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
