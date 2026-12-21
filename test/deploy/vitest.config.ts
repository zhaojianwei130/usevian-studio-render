import { defineConfig } from "vitest/config";

// 根配置只收集 src，单独运行此配置以免漏掉部署层回归。
export default defineConfig({
  test: { environment: "node", include: ["test/deploy/**/*.test.ts"] },
});
