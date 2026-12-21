import { readFileSync } from "node:fs";
import { parseConfigFileTextToJson } from "typescript";
import { expect, it } from "vitest";

it("两套环境引用仓库镜像并分别限制实例数，配置不存放密钥", () => {
  const url = new URL("../../deploy/cloudflare/wrangler.jsonc", import.meta.url);
  const source = readFileSync(url, "utf8");
  const { config, error } = parseConfigFileTextToJson(url.pathname, source);
  expect(error).toBeUndefined();
  expect(source).not.toContain("RENDER_KEY");
  expect(config.main).toBe("worker.ts");
  expect(config.compatibility_flags).toContain("nodejs_compat");
  expect(config.compatibility_date).toMatch(/^2026-(0[7-9]|1[0-2])-\d{2}$/);
  for (const [env, suffix, max_instances] of [
    [config, "", 4], [config.env.staging, "-staging", 2],
  ] as const) {
    expect(env.name).toBe("usevian-studio-render" + suffix);
    expect(env.containers).toEqual([{
      class_name: "RenderContainer", image: "../../Dockerfile", max_instances, instance_type: "standard-3",
    }]);
    expect(env.durable_objects.bindings).toEqual([{ name: "RENDER", class_name: "RenderContainer" }]);
    expect(env.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["RenderContainer"] }]);
  }
});
