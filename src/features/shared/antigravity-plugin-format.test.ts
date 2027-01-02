import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import {
  assertAntigravityPluginFormat,
  detectAntigravityPluginFormat,
  resolveAntigravityPluginFormat,
} from "./antigravity-plugin-format.js";

const schemaOf = (kind: string, version = "1.1.0") =>
  `https://agent-plugins.org/schemas/${version}/${kind}.schema.json`;

describe("resolveAntigravityPluginFormat", () => {
  it("defaults to native and takes the option from any one feature", () => {
    expect(resolveAntigravityPluginFormat([["mcp", undefined]])).toBe("native");
    expect(
      resolveAntigravityPluginFormat([
        ["mcp", {}],
        ["hooks", { pluginFormat: "agent-plugins" }],
      ]),
    ).toBe("agent-plugins");
  });

  it("rejects an unknown value and features that disagree", () => {
    expect(() => resolveAntigravityPluginFormat([["mcp", { pluginFormat: "1.1.0" }]])).toThrow(
      'Invalid "pluginFormat" in the mcp options',
    );
    expect(() =>
      resolveAntigravityPluginFormat([
        ["mcp", { pluginFormat: "native" }],
        ["hooks", { pluginFormat: "agent-plugins" }],
      ]),
    ).toThrow("mcp and hooks set different");
  });
});

describe("existing plugin", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
  });

  const write = (path: string, json: unknown) =>
    writeFileContent(join(testDir, path), JSON.stringify(json));

  it("detects the format from the manifest that takes precedence", async () => {
    expect(await detectAntigravityPluginFormat(testDir)).toBe("native");
    await write("plugin.json", { $schema: schemaOf("plugin", "1.0.0"), name: "a" });
    expect(await detectAntigravityPluginFormat(testDir)).toBe("agent-plugins");
    await write(".antigravity-plugin/plugin.json", { name: "a" });
    expect(await detectAntigravityPluginFormat(testDir)).toBe("native");
  });

  it.each([
    ["a native manifest", "plugin.json", { name: "a" }],
    ["a 1.0.0 manifest", "plugin.json", { $schema: schemaOf("plugin", "1.0.0"), name: "a" }],
    ["an unreadable manifest", "plugin.json", []],
    [
      "a manifest in a manifest folder",
      ".antigravity-plugin/plugin.json",
      { $schema: schemaOf("plugin"), name: "a" },
    ],
  ])("refuses %s for an agent-plugins output", async (_name, path, manifest) => {
    await write(path, manifest);

    await expect(
      assertAntigravityPluginFormat({
        outputRoot: testDir,
        format: "agent-plugins",
        features: ["mcp"],
      }),
    ).rejects.toThrow("plugin.json");
  });

  it("refuses an Agent Plugins manifest for native output, except for skills alone", async () => {
    await write("plugin.json", { $schema: schemaOf("plugin"), name: "a" });
    const check = (features: ("mcp" | "skills")[]) =>
      assertAntigravityPluginFormat({ outputRoot: testDir, format: "native", features });

    await expect(check(["skills", "mcp"])).rejects.toThrow('Set "pluginFormat" to "agent-plugins"');
    await expect(check(["skills"])).resolves.toBeUndefined();
  });

  it("refuses a component of the other format that the run does not rewrite", async () => {
    await write("plugin.json", { $schema: schemaOf("plugin"), name: "a" });
    await write("hooks.json", { rulesync: {} });
    const check = (features: ("mcp" | "hooks")[]) =>
      assertAntigravityPluginFormat({ outputRoot: testDir, format: "agent-plugins", features });

    await expect(check(["mcp"])).rejects.toThrow("hooks.json");
    await expect(check(["hooks"])).resolves.toBeUndefined();

    await write("plugin.json", { name: "a" });
    await write("hooks.json", { $schema: schemaOf("hooks"), hooks: {} });
    await expect(
      assertAntigravityPluginFormat({ outputRoot: testDir, format: "native", features: ["mcp"] }),
    ).rejects.toThrow("hooks.json");
  });
});
