import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger, type MockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../../utils/file.js";
import { HooksProcessor } from "./hooks-processor.js";

type Handler = { command: string; args?: string[] };

const SCHEMA = "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json";

describe("AntigravityPortablePluginHooks", () => {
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

  const warnings = () => logger.warn.mock.calls.map(([message]) => String(message)).join("\n");

  const generate = async (config: Record<string, unknown>): Promise<Record<string, Handler[]>> => {
    await writeFileContent(
      join(testDir, ".rulesync", "hooks.jsonc"),
      JSON.stringify({ version: 1, ...config }),
    );
    const processor = new HooksProcessor({
      toolTarget: "antigravity-plugin",
      antigravityPluginFormat: "agent-plugins",
      logger,
    });
    await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(await processor.loadRulesyncFiles()),
    );
    const json = JSON.parse(await readFileContent(join(testDir, "hooks.json")));
    expect(json.$schema).toBe(SCHEMA);
    return json.hooks;
  };

  const importHooks = async () => {
    await writeFileContent(
      join(testDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "review",
      }),
    );
    const processor = new HooksProcessor({ toolTarget: "antigravity-plugin", logger });
    const [imported] = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );
    return JSON.parse(imported?.getFileContent() ?? "{}");
  };

  describe("hooks.json", () => {
    it("writes bare executables with arguments only, and a fallback for the events that deny", async () => {
      const hooks = await generate({
        hooks: {
          sessionStart: [{ command: "echo a" }],
          beforeSubmitPrompt: [{ command: "check", failClosed: false }],
          preToolUse: [
            { matcher: "Edit, Write", command: 'node "${PLUGIN_ROOT}/g.mjs"', timeout: 5 },
          ],
        },
      });

      expect(Object.keys(hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse"]);
      expect(hooks.SessionStart).toEqual([
        {
          command: "node",
          args: [
            "./rulesync-antigravity-hook.mjs",
            "SessionStart",
            "+",
            "-",
            "-",
            "shell",
            "echo+20a",
          ],
        },
      ]);
      expect(hooks.UserPromptSubmit).toHaveLength(1);
      expect(hooks.PreToolUse?.map(({ command }) => command)).toEqual(["node", "sh"]);
      // The client would fill in the variable in `args`, outside the quotes meant for it.
      expect(JSON.stringify(hooks)).not.toContain("${PLUGIN_ROOT}");
      for (const file of ["rulesync-antigravity-hook.mjs", "rulesync-antigravity-hook-deny.json"]) {
        expect(await fileExists(join(testDir, file))).toBe(true);
      }
    });

    it("warns about dropped events, cut timeouts and the native override block", async () => {
      const hooks = await generate({
        hooks: {
          sessionEnd: [{ command: "a" }],
          preModelInvocation: [{ command: "b" }],
          stop: [{ command: "slow", timeout: 60 }],
        },
        "antigravity-ide": { hooks: { stop: [{ command: "native" }] } },
      });

      expect(Object.keys(hooks)).toEqual(["Stop"]);
      expect(JSON.stringify(hooks)).not.toContain("native");
      expect(warnings()).toContain("(not supported): sessionEnd, preModelInvocation");
      expect(warnings()).toContain('is cut to 25 seconds: Stop "slow" (60)');
      expect(warnings()).toContain('Skipped the "antigravity-ide" override hooks');
    });

    it("writes the hooks of the antigravity-plugin block as they are", async () => {
      const handler = { command: "./bin/guard", args: ["${PLUGIN_ROOT}/x"] };
      const hooks = await generate({
        hooks: { preToolUse: [{ command: "shared" }] },
        "antigravity-plugin": { hooks: { PreToolUse: [handler] } },
      });

      expect(hooks).toEqual({ PreToolUse: [handler] });
    });

    it.each([
      ["a command line", { command: "node guard.mjs" }, "not a bare executable name"],
      ["a path out of the plugin", { command: "./../guard" }, "not a bare executable name"],
      ["a matcher", { command: "guard", matcher: "Bash" }, "has a matcher"],
      ["failClosed", { command: "guard", failClosed: true }, 'sets "failClosed"'],
    ])("refuses %s in the antigravity-plugin block", async (_name, hook, message) => {
      await expect(
        generate({ hooks: {}, "antigravity-plugin": { hooks: { preToolUse: [hook] } } }),
      ).rejects.toThrow(message);
    });

    it("refuses a matcher the adapter cannot apply", async () => {
      await expect(
        generate({ hooks: { preToolUse: [{ matcher: "(?i)bash", command: "guard" }] } }),
      ).rejects.toThrow("is not a valid JavaScript regular expression");
    });

    it("does not replace a user's file with the adapter's name", async () => {
      await writeFileContent(join(testDir, "rulesync-antigravity-hook.mjs"), "// mine\n");

      await expect(generate({ hooks: { stop: [{ command: "a" }] } })).rejects.toThrow(
        "was not generated by rulesync",
      );
    });
  });

  describe("import", () => {
    it("restores the shared hooks", async () => {
      const hooks = {
        sessionStart: [{ type: "command", command: "echo 'a b'" }],
        beforeSubmitPrompt: [{ type: "command", command: "check", failClosed: false }],
        preToolUse: [
          {
            type: "command",
            command: "node",
            args: ["a b.mjs", ""],
            timeout: 5,
            matcher: "^Read$",
          },
          { type: "command", command: "x", matcher: "mcp__srv__.*" },
        ],
      };
      await generate({ hooks });

      expect(await importHooks()).toEqual({ version: 1, hooks });
    });

    it("files other handlers under the antigravity-plugin block, and generates them again", async () => {
      const handler = { command: "./guard.sh", args: ["a"] };
      const before = await generate({ hooks: { preToolUse: [{ command: "a", matcher: "Bash" }] } });
      await writeFileContent(
        join(testDir, "hooks.json"),
        JSON.stringify({
          $schema: SCHEMA,
          hooks: { PreToolUse: [...(before.PreToolUse ?? []), handler] },
        }),
      );
      const imported = await importHooks();

      expect(imported.hooks).toEqual({});
      expect(warnings()).toContain('into the "antigravity-plugin" override block');
      expect(await generate(imported)).toEqual({
        PreToolUse: [...(before.PreToolUse ?? []), handler],
      });
    });

    it("keeps a handler that only resembles the deny fallback", async () => {
      const script = "./guard.sh; node ./rulesync-antigravity-hook.mjs probe";
      const handler = { command: "sh", args: ["-c", script] };
      await writeFileContent(
        join(testDir, "hooks.json"),
        JSON.stringify({ $schema: SCHEMA, hooks: { PreToolUse: [handler] } }),
      );

      const imported = await importHooks();
      expect(imported["antigravity-plugin"].hooks.preToolUse).toEqual([
        { type: "command", ...handler },
      ]);
    });

    it("reports a hooks.json Antigravity would not load", async () => {
      await writeFileContent(join(testDir, "hooks.json"), '{"rulesync":{}}');

      await expect(importHooks()).rejects.toThrow('Expected "$schema"');
    });
  });

  describe.skipIf(process.platform === "win32")("adapter", () => {
    const runHandler = ({ command, args = [] }: Handler, payload: unknown, path?: string) => {
      const result = spawnSync(command === "sh" ? "/bin/sh" : process.execPath, args, {
        cwd: testDir,
        input: typeof payload === "string" ? payload : JSON.stringify(payload),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: path ?? [dirname(process.execPath), process.env.PATH].join(delimiter),
          PLUGIN_ROOT: testDir,
          PLUGIN_DATA: join(testDir, "data"),
        },
      });
      expect(result.status).toBe(0);
      return result.stdout.trim() === "" ? undefined : JSON.parse(result.stdout);
    };

    const COMMON = { session_id: "s1" };
    const bash = (CommandLine: string) => ({
      hook_event_name: "PreToolUse",
      tool_use_id: "t1",
      tool_name: "run_command",
      tool_input: { CommandLine },
    });

    const runHook = async (
      event: string,
      hook: Record<string, unknown>,
      payload: Record<string, unknown> | string,
    ) => {
      const [handlers] = Object.values(await generate({ hooks: { [event]: [hook] } }));
      const [handler] = handlers ?? [];
      if (handler === undefined) throw new Error("No handler was generated.");
      return runHandler(
        handler,
        typeof payload === "string" ? payload : { ...COMMON, cwd: testDir, ...payload },
      );
    };

    it("gives the command Claude Code's payload", async () => {
      await writeFileContent(join(testDir, "data", ".keep"), "");
      const answer = await runHook(
        "preToolUse",
        { command: "sh", args: ["-c", 'cat > "$1/in.json"', "sh", "${PLUGIN_DATA}"] },
        bash("echo hi"),
      );

      expect(answer).toBeUndefined();
      const input = JSON.parse(await readFileContent(join(testDir, "data", "in.json")));
      expect(input).toMatchObject({
        session_id: "s1",
        cwd: testDir,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo hi" },
        tool_use_id: "t1",
      });
      expect(input).not.toHaveProperty("toolCall");
    });

    const DENY = { command: "echo no >&2; exit 2" };

    it("denies when the matcher backtracks for too long", async () => {
      const answer = await runHook(
        "preToolUse",
        { ...DENY, matcher: "^(a+)+$|^x" },
        { ...bash("ls"), tool_name: `${"a".repeat(60)}!` },
      );

      expect(answer).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("matcher could not be evaluated"),
      });
    });

    it.each([
      ["Bash", "run_command", { CommandLine: "x" }, true],
      ["run_command", "run_command", { CommandLine: "x" }, true],
      ["Edit|Write", "run_command", {}, false],
      ["^Write$", "write_file", { Path: "a", Content: "b" }, true],
      ["*", "schedule", {}, true],
      ["mcp__srv__.*", "call_mcp_tool", { ServerName: "srv", ToolName: "t" }, true],
      ["^mcp__srv__t$", "call_mcp_tool", { ServerName: "review_srv", ToolName: "t" }, true],
      ["mcp__srv__.*", "call_mcp_tool", { ServerName: "other", ToolName: "t" }, false],
      ["mcp__srv__.*", "call_mcp_tool", {}, true],
      ["mcp__srv__.*", "mcp_srv_t", {}, true],
      ["^mcp__srv__t$", "mcp_review_srv_t", {}, true],
      ["mcp__srv__.*", "mcp_other_t", {}, false],
    ])("applies the matcher %s to %s %j", async (matcher, tool_name, tool_input, isDenied) => {
      await writeFileContent(join(testDir, "plugin.json"), '{"name":"review"}');
      const answer = await runHook(
        "preToolUse",
        { ...DENY, matcher },
        { ...bash(""), tool_name, tool_input },
      );

      expect(answer).toEqual(isDenied ? { decision: "deny", reason: "no" } : undefined);
    });

    const print = (output: unknown) => ({ command: `echo '${JSON.stringify(output)}'` });
    const decide = (permissionDecision: string, rest: Record<string, unknown> = {}) =>
      print({
        hookSpecificOutput: { permissionDecision, permissionDecisionReason: "why", ...rest },
      });

    it.each([
      ["deny", decide("deny"), "why"],
      ["block", print({ decision: "block", reason: "why" }), "why"],
      ["continue: false", print({ continue: false, stopReason: "why" }), "why"],
      ["ask", decide("ask"), "cannot ask for confirmation"],
      [
        "updatedInput",
        decide("allow", { updatedInput: { command: "ls" } }),
        "cannot ask for confirmation or change",
      ],
      ["a native ask", print({ decision: "deny_unless_prior_grant" }), "cannot ask"],
      ["an unknown decision", print({ decision: "maybe" }), "cannot ask"],
      ["another exit code", { command: "echo broken >&2; exit 1" }, "broken"],
      ["a missing command", { command: "./gone", args: [] }, "ENOENT"],
      ["a timeout", { command: "sleep 20", timeout: 0.2 }, "timed out"],
    ])("denies the call on %s", async (_name, hook, reason) => {
      const answer = await runHook("preToolUse", hook, bash("rm x"));

      expect(answer).toEqual({ decision: "deny", reason: expect.stringContaining(reason) });
    });

    it.each([
      ["allow", decide("allow")],
      ["a bare allow", print({ decision: "allow" })],
      ["plain text", { command: "echo fine" }],
      ["a failure with failClosed: false", { command: "exit 1", failClosed: false }],
    ])("gives no opinion on %s", async (_name, hook) => {
      expect(await runHook("preToolUse", hook, bash("ls"))).toBeUndefined();
    });

    it.each(["not json", "{}"])("denies on the payload %j", async (payload) => {
      expect(await runHook("preToolUse", { command: "true" }, payload)).toMatchObject({
        decision: "deny",
      });
    });

    it.each([
      ["sessionStart", { command: "echo ctx" }, {}, { additional_context: "ctx" }],
      ["sessionStart", { command: "exit 1" }, {}, undefined],
      [
        "beforeSubmitPrompt",
        { command: "echo ctx" },
        { prompt: "p" },
        { additional_context: "ctx" },
      ],
      ["beforeSubmitPrompt", DENY, { prompt: "p" }, { decision: "deny", reason: "no" }],
      [
        "beforeSubmitPrompt",
        print({ decision: "block", reason: "why" }),
        { prompt: "p" },
        { decision: "deny", reason: "why" },
      ],
      [
        "beforeSubmitPrompt",
        { command: "echo broken >&2; exit 1" },
        { prompt: "p" },
        { decision: "deny", reason: "broken" },
      ],
      [
        "postToolUse",
        print({
          decision: "block",
          reason: "why",
          hookSpecificOutput: { additionalContext: "ctx", updatedToolOutput: "other" },
        }),
        { ...bash("ls"), tool_result: "out" },
        { additional_context: "PostToolUse hook feedback:\nwhy\n\nctx" },
      ],
      ["postToolUse", { command: "exit 1" }, { ...bash("ls"), tool_result: "out" }, undefined],
      [
        "stop",
        DENY,
        { continuation_active: false },
        { decision: "continue", reason: "Stop hook feedback:\nno" },
      ],
      ["stop", DENY, { continuation_active: true }, undefined],
    ])("answers a %s hook %j", async (event, hook, payload, expected) => {
      expect(await runHook(event, hook, payload)).toEqual(expected);
    });

    it("denies through the fallback only when the adapter cannot run", async () => {
      const { PreToolUse = [] } = await generate({ hooks: { preToolUse: [{ command: "true" }] } });
      const fallback = PreToolUse.at(-1);
      if (fallback === undefined) throw new Error("No fallback was generated.");

      expect(runHandler(fallback, bash("ls"))).toBeUndefined();
      expect(runHandler(fallback, bash("ls"), "/nonexistent")).toMatchObject({ decision: "deny" });
      await removeFile(join(testDir, "rulesync-antigravity-hook.mjs"));
      await removeFile(join(testDir, "rulesync-antigravity-hook-deny.json"));
      expect(runHandler(fallback, bash("ls"))).toEqual({
        decision: "deny",
        reason: "Rulesync hook adapter did not run",
      });
    });
  });
});
