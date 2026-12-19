import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // 多个视频夹具并发编码会挤占同一台机器的资源。
    maxWorkers: 2,
  },
});
