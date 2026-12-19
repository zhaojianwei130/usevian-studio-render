import { readFileSync } from "node:fs";
import { createJobServer } from "./server.ts";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const { server, port, stop } = createJobServer(version);
process.once("SIGTERM", () => { void stop(); });
server.listen(port);
