// SPDX-License-Identifier: AGPL-3.0-only
// node scripts/e2e-container.mjs。可用 WRANGLER_BIN 指定支持命名镜像的 Wrangler。
// node scripts/e2e-container.mjs --cleanup <UUID> 仅清理本机 Docker 中该次验收的资源。
// Docker Desktop 用 host.docker.internal，原生 Linux 可用 E2E_HOST 指定宿主机的 Docker 网桥地址。
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const cliArgs = process.argv.slice(2);
const cleanupOnly = cliArgs.length > 0;
// UUID 会用于 Docker 名称过滤和删除前的名称匹配，不能接受前缀或正则表达式。
if (cleanupOnly && (cliArgs.length !== 2 || cliArgs[0] !== "--cleanup" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cliArgs[1]))) {
  console.error("用法：node scripts/e2e-container.mjs [--cleanup <完整 UUID>]");
  process.exit(2);
}

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const deploy = join(root, "deploy/cloudflare");
const id = cleanupOnly ? cliArgs[1].toLowerCase() : randomUUID();
const secret = () => randomBytes(32).toString("hex");
const key = secret(), token = secret(), prefix = "/" + secret();
const stop = new AbortController();
const { signal } = stop;
const done = Promise.withResolvers();
const label = "usevian.render.e2e=" + id;
let stage, dir, child, closed, video, source;
const fail = reason => stop.abort(reason);
function mark(value) {
  stage = value;
  console.log("[容器验收]", stage);
}
// 收尾期间再次中断也要等清理完成，不能让进程直接退出。
for (const [name, reason] of [["SIGINT", "用户中断"], ["SIGTERM", "收到终止信号"]]) {
  process.on(name, () => {
    process.exitCode = 1;
    fail(reason);
  });
}

async function wranglerBin() {
  const dirs = [join(root, "node_modules/.bin"), join(deploy, "node_modules/.bin"), ...process.env.PATH.split(delimiter)];
  const path = process.env.WRANGLER_BIN || dirs.map(d => join(d, "wrangler")).find(existsSync);
  if (!path) throw new Error();
  const bin = await realpath(resolve(path));
  // 老版本只接受单个 image。降级会绕过正在验收的 ctx.container.images.base。
  const schema = resolve(bin, "../../config-schema.json");
  if (existsSync(schema)) {
    const app = JSON.parse(await readFile(schema, "utf8")).definitions?.ContainerApp;
    if (app?.required?.includes("image") && !app.properties.images) {
      fail("Wrangler 仅支持单镜像，请用 WRANGLER_BIN 指向支持 durable_object 和 images.base 的版本");
      signal.throwIfAborted();
    }
  }
  return bin;
}

async function manifest() {
  const { fixture, scene } = await import("../src/lib/__tests__/manifest-fixtures.ts");
  const m = fixture(320, 180);
  m.assets = { clip: { type: "video", width: 320, height: 180, duration_ms: 3000 } };
  m.scenes = [scene("clip", 3000, 0, { out_ms: 3000 })];
  m.extras = { cover_at_ms: null, srt: false, jianying: false };
  return Buffer.from(JSON.stringify(m));
}

async function receive(req, res) {
  // 网桥需要监听非回环地址。只响应本次随机路径，不接受任意文件名。
  const path = req.url.slice(prefix.length);
  if (!req.url.startsWith(prefix + "/")) return res.writeHead(404).end();
  if (req.method === "GET" && path === "/manifest") {
    mark("容器下载清单");
    return res.end(await manifest());
  }
  if (req.method === "GET" && path === "/clip") {
    mark("容器下载素材");
    return res.end(source);
  }
  const upload = req.method === "PUT" && path === "/video";
  if (!upload && !(req.method === "POST" && ["/cb/progress", "/cb/done", "/cb/failed"].includes(path))) {
    return res.writeHead(404).end();
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > (upload ? 16 * 1024 ** 2 : 1024 ** 2)) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (upload) {
    video = { bytes, sha256: createHash("sha256").update(body).digest("hex") };
    mark("已收成片，等待 done");
    return res.writeHead(200).end();
  }
  const timestamp = req.headers["x-studio-timestamp"];
  const signature = createHmac("sha256", token).update(timestamp + ".").update(body).digest("hex");
  if (!timestamp || req.headers["x-studio-signature"] !== signature) throw new Error();
  const data = JSON.parse(body);
  if (data.render_id !== id || data.job_id !== id) throw new Error();
  if (path === "/cb/progress") {
    if (["download", "compose", "upload"].includes(data.stage)) mark("进度 " + data.stage);
  } else if (path === "/cb/failed") {
    fail("收到已验签的 failed 回调");
  } else {
    const output = data.outputs?.video;
    if (!video?.bytes || output?.bytes !== video.bytes || output.sha256 !== video.sha256 || data.kind !== "compose") {
      fail("done 与实际上传的成片不符");
    } else {
      res.once("finish", done.resolve);
    }
  }
  res.writeHead(200).end();
}

async function listen(server, host) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function startWorker(bin, port) {
  // 临时目录隔离 .dev.vars、DO 状态和日志，不读取或覆盖原项目的本地变量文件。
  const raw = await readFile(join(deploy, "wrangler.jsonc"), "utf8");
  const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""));
  delete config.env;
  config.name = "render-e2e-" + id;
  config.main = "./deploy/cloudflare/" + config.main;
  config.define = { __RENDER_LOCAL_E2E__: "true" };
  config.containers[0].images.base.dockerfile = "./Dockerfile";
  // 给本次镜像单独加标签，以便超时退出时只回收本次作业的容器。
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json",
    "tsconfig.build.json", ".dockerignore", "src", "public/fonts", "deploy/cloudflare/worker.ts",
    "deploy/cloudflare/admission.ts", "deploy/cloudflare/container.ts", "deploy/cloudflare/receipt.ts",
    "deploy/cloudflare/slots.ts", "deploy/cloudflare/types.d.ts"]) {
    await cp(join(root, name), join(dir, name), { recursive: true });
  }
  const dockerfile = await readFile(join(root, "Dockerfile"), "utf8");
  await writeFile(join(dir, "Dockerfile"), dockerfile + "\nLABEL " + label + "\n");
  await writeFile(join(dir, "wrangler.json"), JSON.stringify(config));
  await writeFile(join(dir, ".dev.vars"), "RENDER_KEY=" + key + "\n", { mode: 0o600 });
  signal.throwIfAborted();
  // 不透传子进程输出，避免调试日志带出变量、请求头或临时地址。
  child = execFile(bin, ["dev", "--local", "--config", "wrangler.json", "--ip", "127.0.0.1",
    "--port", String(port), "--inspector-port", "0", "--persist-to", join(dir, "state")], {
    cwd: dir, maxBuffer: 16 * 1024 ** 2,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(dir, "logs"), CI: "1" },
  });
  closed = new Promise(resolve => child.once("close", () => resolve(true)));
  child.once("error", () => fail("无法启动 Wrangler"));
  child.once("exit", () => fail("wrangler dev 提前退出，请核对命名镜像配置、Docker 和构建缓存"));
}

async function stopWorker() {
  const running = () => child.exitCode === null && child.signalCode === null;
  if (running()) child.kill("SIGTERM");
  if (await Promise.race([closed, sleep(3500, false, { ref: false })])) return true;
  if (running()) child.kill("SIGKILL");
  return Promise.race([closed, sleep(1500, false, { ref: false })]);
}

function dockerErrorLine(stderr) {
  // 不打印异常 message（含完整参数）、后续行、凭据或签名地址。
  let line = String(stderr ?? "").split(/[\r\n\u2028\u2029]/, 1)[0];
  for (const value of [key, token, prefix.slice(1)]) line = line.replaceAll(value, "[已隐藏]");
  for (const [name, value] of Object.entries(process.env)) {
    if (value && /key|token|secret|passw|auth|credential|cookie/i.test(name)) {
      line = line.replaceAll(value, "[已隐藏]");
    }
  }
  return line.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[地址已隐藏]")
    .replace(/((?:authorization|cookie|token|secret|password|passwd|key|auth|signature)["']?\s*[:=]\s*|(?:bearer|basic)\s+).*/i, "$1[已隐藏]")
    .replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500) || "（空）";
}

async function dockerOutput(args, options) {
  const command = "docker " + args.slice(0, ["image", "context", "network"].includes(args[0]) ? 2 : 1).join(" ");
  if (options.timeout <= 0) {
    // execFile 的 timeout 为 0 表示无限等待。
    console.error(command + " 未执行，清理总时限已到，退出码=无，stderr 首行=（空）");
    throw new Error("清理总时限已到");
  }
  try {
    // 保留调用者的 PATH、DOCKER_HOST 和 DOCKER_CONFIG，不使用 Wrangler 的工作目录。
    return (await run("docker", args, options)).stdout.trim();
  } catch (error) {
    const timeout = error.killed && error.signal === "SIGKILL" && !error.code
      ? "，超时 " + options.timeout + "ms" : "";
    const killed = error.signal ? "，信号=" + error.signal : "";
    console.error(command + " 失败，退出码=" + (error.code ?? "无") + killed + timeout +
      "，stderr 首行=" + dockerErrorLine(error.stderr));
    throw error;
  }
}

async function localDocker(options) {
  // 显式的 Docker 上下文优先于 DOCKER_HOST。独立清理也必须限定在本机。
  const endpoint = (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
    await dockerOutput(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], options);
  return endpoint.startsWith("unix://");
}

async function cleanDocker() {
  // 作业的 signal 可能已中止。给慢速 CLI 独立的时限，并为删除后的两轮复查留出时间。
  const limit = 15_000;
  const deadline = performance.now() + 180_000;
  const options = () => ({
    timeout: Math.min(limit, Math.floor(deadline - performance.now())), killSignal: "SIGKILL",
  });
  if (cleanupOnly && !await localDocker(options())) {
    console.error("拒绝清理，需要本机 Docker 的 Unix 套接字");
    return false;
  }
  const docker = async args => {
    try {
      const stdout = await dockerOutput(args, options());
      return stdout.split(/\r?\n/).filter(Boolean);
    } catch {
      // Wrangler 可能已抢先删除。只有后续查询成功且为空才能确认清理。
      return null;
    }
  };
  const list = filter => docker(["ps", "-a", "--no-trunc", "--filter", filter, "--format", "{{.ID}} {{.Names}}"]);
  const byLabel = "label=" + label;
  let empty = 0;
  let lastNames = [];
  const rounds = 8;
  for (let round = 1; round <= rounds; round++) {
    // workerd 的代理不继承镜像标签，而且可能晚于 Wrangler 退出才出现。
    await sleep(400);
    // 避免三个 Docker CLI 同时争用繁忙的本机守护进程。
    const labeled = await list(byLabel);
    const named = await list("name=" + id);
    const images = await docker(["image", "ls", "--no-trunc", "--filter", byLabel,
      "--format", "{{.Repository}} {{.Tag}} {{.ID}}"]);
    const ids = new Set();
    const remaining = new Set();
    for (const row of [...(labeled ?? []), ...(named ?? [])]) {
      const [container, name] = row.split(/[\s,]+/);
      // 标签只能帮助发现容器。名称不符时只报告，绝不删除。
      remaining.add(name);
      if (name.includes(id)) ids.add(container);
    }
    if (labeled && named) lastNames = [...remaining];
    const refs = new Set();
    for (const row of images ?? []) {
      const [repo, tag, image] = row.split(/\s+/);
      if (repo === "cloudflare/proxy-everything" || repo.endsWith("/cloudflare/proxy-everything")) continue;
      // 同一镜像可能有多个标签，逐个解除引用。仅无标签的本次镜像才按完整 ID 回收。
      if (repo === "<none>" && tag === "<none>") refs.add(image);
      else if (tag !== "<none>") refs.add(repo + ":" + tag);
    }
    empty = labeled && named && images && !remaining.size && !refs.size ? empty + 1 : 0;
    if (empty >= 2) return true;
    if (round === rounds || performance.now() >= deadline) {
      console.error("Docker 清理未确认，本次标签 " + label);
      if (labeled && named) console.error("残留容器名：" + (lastNames.join("、") || "未发现"));
      else {
        const known = new Set([...lastNames, ...remaining]);
        console.error("残留容器查询失败，最近查到的容器名：" + ([...known].join("、") || "未知"));
      }
      if (refs.size) console.error("残留镜像：" + [...refs].join("、"));
      if (!images) console.error("镜像查询失败");
      return false;
    }
    if (ids.size) await docker(["rm", "-f", ...ids]);
    if (refs.size) await docker(["image", "rm", "--no-prune", ...refs]);
  }
}

async function main(server) {
  mark("检查 Wrangler 配置支持");
  const bin = await wranglerBin();
  mark("检查本机 Docker 和宿主机地址");
  const docker = args => dockerOutput(args, { signal });
  if (!await localDocker({ signal })) {
    fail("需要本机 Docker 的 Unix 套接字");
    signal.throwIfAborted();
  }
  await docker(["info", "--format", "{{.ServerVersion}}"]);
  const host = process.env.E2E_HOST || (process.platform === "linux"
    ? await docker(["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"])
    : "host.docker.internal");
  if (host !== "host.docker.internal" && !(isIPv4(host) &&
      Object.values(networkInterfaces()).flat().some(n => n?.address === host))) {
    fail("E2E_HOST 需要是本机网桥 IPv4 地址或 host.docker.internal");
    signal.throwIfAborted();
  }
  dir = await mkdtemp(join(tmpdir(), "render-e2e-"));
  mark("生成三秒测试素材");
  const clip = join(dir, "clip.mp4");
  await run(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "testsrc2=size=320x180:rate=30:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { signal });
  source = await readFile(clip);
  const base = "http://" + host + ":" + await listen(server, "0.0.0.0") + prefix;
  const probe = createServer();
  const port = await listen(probe, "127.0.0.1");
  await new Promise(resolve => probe.close(resolve));
  const worker = "http://127.0.0.1:" + port;
  mark("启动 wrangler dev，等待镜像构建和 Worker 就绪");
  await startWorker(bin, port);
  while (true) {
    signal.throwIfAborted();
    try {
      const res = await fetch(worker + "/healthz", {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]), redirect: "error",
      });
      if (res.ok && (await res.json()).ok === true) break;
      await res.body?.cancel();
    } catch {
      // Docker 构建期间端口可能尚未监听。
    }
    await sleep(300, undefined, { signal });
  }
  mark("POST /run，等待容器暂存");
  const res = await fetch(worker + "/run", {
    method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", "x-render-key": key },
    body: JSON.stringify({
      job_id: id, render_id: id, kind: "compose", manifest_url: base + "/manifest",
      asset_urls: { clip: base + "/clip" }, output_urls: { video: base + "/video" },
      callback_url: base + "/cb", callback_token: token, timeout_ms: 60_000,
    }),
  });
  await res.body?.cancel();
  if (res.status !== 202) fail("/run 返回 HTTP " + res.status);
  signal.throwIfAborted();
  mark("已受理，等待闹钟启动和容器访问宿主机");
  await Promise.race([done.promise, once(signal, "abort")]);
  signal.throwIfAborted();
  mark("通过，done 签名、作业标识、成片大小和 SHA-256 一致");
}

if (!cleanupOnly) {
  const timer = setTimeout(() => fail("总时限 110 秒已到"), 110_000);
  const server = createServer((req, res) => {
    receive(req, res).catch(() => {
      res.writeHead(400).end();
      fail("本机请求处理或回调验签失败");
    });
  });
  try {
    await main(server);
  } catch {
    console.error("验收失败，阶段 " + stage + "，" + (signal.reason || "本机操作失败"));
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    if (child && !await stopWorker().catch(() => false)) {
      console.error("Wrangler 退出未确认");
      process.exitCode = 1;
    }
  }
}

try {
  if (cleanupOnly || child) {
    if (!await cleanDocker()) process.exitCode = 1;
    else if (cleanupOnly) console.log("Docker 清理已确认，本次标签 " + label);
  }
} catch {
  console.error("Docker 清理未确认，本次标签 " + label);
  process.exitCode = 1;
} finally {
  if (dir) await rm(dir, { recursive: true, force: true });
}
