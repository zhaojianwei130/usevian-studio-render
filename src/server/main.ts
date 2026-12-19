import { readFileSync } from "node:fs";
import { composeExecutor } from "../executor/index.ts";
import { registerComposeExecutor } from "../jobs/executor.ts";
import { createJobServer } from "./server.ts";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
// 作业服务与清单适配分两条任务线开发，这里把真实的合成执行器接上；没有注册时合成作业会报 unsupported_feature。
registerComposeExecutor(composeExecutor);
const { server, port, stop } = createJobServer(version);
process.once("SIGTERM", () => { void stop(); });
server.listen(port);
