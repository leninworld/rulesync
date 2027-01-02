import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger, type MockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { McpProcessor } from "./mcp-processor.js";

const MANIFEST = JSON.stringify({
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name: "review",
});

describe("AntigravityPortablePluginMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let logger: MockLogger;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    logger = createMockLogger();
  });

  afterEach(async () => {
    await cleanup();
  });

  const generate = async (mcpServers: Record<string, unknown>) => {
    await writeFileContent(join(testDir, ".rulesync", "mcp.jsonc"), JSON.stringify({ mcpServers }));
    const processor = new McpProcessor({
      toolTarget: "antigravity-plugin",
      antigravityPluginFormat: "agent-plugins",
      logger,
    });
    await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(await processor.loadRulesyncFiles()),
    );
    return processor;
  };
  const readJson = async (path: string) => JSON.parse(await readFileContent(join(testDir, path)));
  const OVERLAY = "com.google.antigravity/mcp_config.json";
  const warnings = () => logger.warn.mock.calls.map(([message]) => String(message)).join("\n");

  it("splits the servers into mcp.json and the Antigravity overlay", async () => {
    await generate({
      api: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { "X-Team": "a" },
        authProviderType: "google_credentials",
        oauth: { clientId: "id" },
        timeout: 1500,
      },
      local: {
        command: "${PLUGIN_ROOT}/bin/server",
        args: ["${PLUGIN_DATA}/db"],
        enabledTools: ["query"],
        disabledTools: ["drop"],
        disabled: true,
      },
      plain: { command: "npx", args: ["-y", "x"], disabled: false },
    });

    expect(await readJson("mcp.json")).toEqual({
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: {
        api: {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: { "X-Team": "a" },
        },
        local: { type: "stdio", command: "./bin/server", args: ["${PLUGIN_DATA}/db"] },
        plain: { type: "stdio", command: "npx", args: ["-y", "x"] },
      },
    });
    expect(await readJson(OVERLAY)).toEqual({
      mcpServers: {
        api: {
          authProviderType: "google_credentials",
          oauth: { clientId: "id" },
          timeoutSeconds: 2,
        },
        local: {
          enabledTools: ["query"],
          disabledTools: ["drop"],
          disabled: true,
        },
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns about SSE, unknown fields and variables that are not filled in", async () => {
    await generate({
      old: { type: "sse", url: "https://example.com/sse", disabledTools: ["a"] },
      list: { command: "x", tools: ["a"] },
      api: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer ${TOKEN:-secret}" },
        variables: { TOKEN: {} },
      },
    });

    expect(Object.keys((await readJson("mcp.json")).mcpServers)).toEqual(["list", "api"]);
    expect(await fileExists(join(testDir, OVERLAY))).toBe(false);
    expect(warnings()).toContain('not "sse"');
    expect(warnings()).toContain('dropping "tools"');
    expect(warnings()).toContain('dropping "variables"');
    expect(warnings()).toContain('"api" (${TOKEN})');
    expect(warnings()).not.toContain("secret");
  });

  it("empties an overlay no server needs any more", async () => {
    await generate({ a: { command: "x", disabled: true } });
    await generate({ a: { command: "x" } });

    expect(await readJson(OVERLAY)).toEqual({ mcpServers: {} });
  });

  it("lists both files for deletion", async () => {
    const processor = await generate({ a: { command: "x", disabled: true } });
    const files = await processor.loadToolFiles({ forDeletion: true });

    expect(files.map((file) => file.getRelativePathFromCwd())).toEqual(["mcp.json", OVERLAY]);
  });

  it("imports both files of a portable plugin back to the same servers", async () => {
    const servers = {
      api: {
        type: "http",
        url: "https://example.com/mcp",
        oauth: { clientId: "id" },
        timeout: 5000,
      },
      local: { command: "node", args: ["a.mjs"], disabledTools: ["drop"], disabled: true },
    };
    await generate(servers);
    await writeFileContent(join(testDir, "plugin.json"), MANIFEST);
    // Not read in a plugin of this format.
    await writeFileContent(join(testDir, "mcp_config.json"), '{"mcpServers":{"n":{}}}');

    const processor = new McpProcessor({ toolTarget: "antigravity-plugin", logger });
    const [imported] = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );

    expect(JSON.parse(imported?.getFileContent() ?? "{}").mcpServers).toEqual(servers);
  });
});
