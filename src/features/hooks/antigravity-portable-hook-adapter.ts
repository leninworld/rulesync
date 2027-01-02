import { ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME } from "../../constants/plugin-paths.js";
import { isStringArray } from "../../utils/type-guards.js";
import {
  ADAPTER_MARKER,
  type AdaptedHook,
  ANSWER_TRANSLATION,
  ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
  ANTIGRAVITY_HOOK_DENY_FILE_NAME,
  decodeWord,
  DEFAULT_TIMEOUT_SECONDS,
  encodeWord,
  NOT_RUN_REASON,
  STOP_ANSWER,
  TIMEOUT_MARGIN_SECONDS,
  TOOL_CALL_TRANSLATION,
} from "./antigravity-hook-adapter.js";
import { buildBlockReasonSanitizerLines, buildStripTextLines } from "./hook-block-reason.js";
import { buildNodeRunHelperLines, buildToBlockReasonLines } from "./hook-node-runner.js";

/** One entry of an event in a portable `hooks.json`. */
export type PortableHookHandler = { command: string; args?: string[] };

/** Antigravity stops a portable hook after 30 seconds and lets the call through. */
const CLIENT_TIMEOUT_SECONDS = 30;

/** The longest a command can take while the adapter can still answer for it. */
export const MAX_PORTABLE_TIMEOUT_SECONDS = CLIENT_TIMEOUT_SECONDS - TIMEOUT_MARGIN_SECONDS;

/** How long the adapter tries one matcher; at most two are tried for a call. */
const MATCHER_TIMEOUT_MS = 1000;

/** The events whose answer can stop something, so a failed hook there denies. */
const DENYING_EVENTS = ["PreToolUse", "UserPromptSubmit"] as const;

/** Whether the hook denies when it fails, rather than letting the action through. */
export function failsClosed({
  hook,
  toolEvent,
}: {
  hook: Pick<AdaptedHook, "failClosed">;
  toolEvent: string;
}): boolean {
  return (DENYING_EVENTS as readonly string[]).includes(toolEvent) && hook.failClosed !== false;
}

/**
 * The handler that runs a shared hook through the adapter. The matcher goes
 * along, since a portable handler has none. Words are encoded so that the
 * client does not fill in a `${PLUGIN_ROOT}` inside a shell command.
 */
export function wrapPortableAntigravityHook({
  hook,
  toolEvent,
  matcher = "",
}: {
  hook: AdaptedHook;
  toolEvent: string;
  matcher?: string;
}): PortableHookHandler {
  const { timeout, failClosed } = hook;
  return {
    command: "node",
    args: [
      `./${ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME}`,
      toolEvent,
      encodeWord(matcher),
      timeout !== undefined && timeout > 0 && Number.isFinite(timeout) ? String(timeout) : "-",
      failClosed === undefined ? "-" : String(failClosed),
      hook.args === undefined ? "shell" : "exec",
      ...[hook.command, ...(hook.args ?? [])].map(encodeWord),
    ],
  };
}

/** The hook a {@link wrapPortableAntigravityHook} handler was made from, or nothing. */
export function unwrapPortableAntigravityHook(
  handler: Readonly<Record<string, unknown>>,
): { hook: AdaptedHook; matcher: string } | undefined {
  const { command, args } = handler;
  if (command !== "node" || !isStringArray(args)) return undefined;
  const [script, , matcher, timeoutText, failClosedText, form, ...encoded] = args;
  if (
    script !== `./${ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME}` ||
    matcher === undefined ||
    (form !== "shell" && form !== "exec") ||
    (form === "shell" && encoded.length > 1)
  ) {
    return undefined;
  }
  try {
    const [original, ...words] = encoded.map(decodeWord);
    if (original === undefined) return undefined;
    const timeout = Number(timeoutText);
    return {
      matcher: decodeWord(matcher),
      hook: {
        command: original,
        ...(form === "exec" && { args: words }),
        ...(Number.isFinite(timeout) && { timeout }),
        ...((failClosedText === "true" || failClosedText === "false") && {
          failClosed: failClosedText === "true",
        }),
      },
    };
  } catch {
    // Not UTF-8, so not a handler Rulesync encoded.
    return undefined;
  }
}

const DENY_FALLBACK_SCRIPT_START =
  `cat >/dev/null; node ./${ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME} probe >/dev/null 2>&1` +
  ` || cat ./${ANTIGRAVITY_HOOK_DENY_FILE_NAME} 2>/dev/null || printf '`;

/**
 * Denies when the adapter cannot run (no Node.js on the `PATH`, a missing
 * file): the client ignores a handler it cannot start, and any deny among the
 * handlers of an event wins. It has no matcher, so it then denies every call.
 */
export const PORTABLE_DENY_FALLBACK: Readonly<PortableHookHandler> = {
  command: "sh",
  args: ["-c", `${DENY_FALLBACK_SCRIPT_START}{"decision":"deny","reason":"${NOT_RUN_REASON}"}'`],
};

/** Whether an imported handler is {@link PORTABLE_DENY_FALLBACK}, whatever its reason text. */
export function isPortableDenyFallback({
  command,
  args,
}: Readonly<Record<string, unknown>>): boolean {
  if (command !== "sh" || !isStringArray(args) || args.length !== 2 || args[0] !== "-c") {
    return false;
  }
  const script = args[1] ?? "";
  // The whole script: a longer one may run a guard of its own.
  return (
    script.startsWith(DENY_FALLBACK_SCRIPT_START) &&
    /^[^']*'$/.test(script.slice(DENY_FALLBACK_SCRIPT_START.length))
  );
}

/**
 * The adapter script of a portable plugin. The format names one executable per
 * handler, with no matcher, and its client lets the action through when a hook
 * exits non-zero, times out or prints anything but the portable answer. The
 * script applies the matcher, gives the command Claude Code's payload and
 * translates the answer. What the format cannot say (ask, change the call)
 * becomes a deny.
 *
 * @see https://antigravity.google/docs/build-plugins
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.1.0.md
 */
export function generatePortableAntigravityHookAdapter({
  toolNames,
}: {
  /** Antigravity's tool names mapped to Claude Code's. */
  toolNames: Readonly<Record<string, string>>;
}): string {
  return [
    "// Generated by rulesync: edit .rulesync/hooks.jsonc and regenerate.",
    `// ${ADAPTER_MARKER}`,
    "//",
    "// Runs a hook command written for Claude Code from an Agent Plugins hooks.json:",
    "// node <this file> <event> <encoded matcher> <timeout> <failClosed> <shell|exec> <encoded command> [args]",
    'import { spawn } from "node:child_process";',
    'import { readFileSync } from "node:fs";',
    'import { homedir } from "node:os";',
    'import { basename, join, resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { runInNewContext } from "node:vm";',
    "",
    `const TOOL_NAMES = ${JSON.stringify(toolNames)};`,
    "",
    ...buildNodeRunHelperLines({ typed: false, execForm: true }),
    "",
    ...buildBlockReasonSanitizerLines({ typed: false }),
    "",
    ...buildToBlockReasonLines({ typed: false }),
    "",
    ...buildStripTextLines(),
    "",
    [
      PORTABLE_HEAD,
      TOOL_CALL_TRANSLATION,
      PORTABLE_MATCHER,
      ANSWER_TRANSLATION,
      PORTABLE_ANSWERS,
      STOP_ANSWER,
      PORTABLE_MAIN,
    ]
      .join("")
      .trimStart(),
  ].join("\n");
}

const PORTABLE_HEAD = `
const [event, matcherWord, timeoutText, failClosed, form, ...encodedWords] = process.argv.slice(2);
// Only asks whether this script can run at all.
if (event === "probe") process.exit(0);

const seconds = Math.min(timeoutText === "-" ? ${DEFAULT_TIMEOUT_SECONDS} : Number(timeoutText), ${MAX_PORTABLE_TIMEOUT_SECONDS});

let answered = false;

// An answer is read only from a hook that exits with 0, and no opinion is no
// output: \`{}\` is invalid.
function answer(output) {
  if (answered) return;
  answered = true;
  for (const kill of [...runningHookCommands]) kill();
  const text = Object.keys(output).length > 0 ? JSON.stringify(output) + "\\n" : "";
  process.stdout.write(text, () => process.exit(0));
}

// The hook gave no verdict: only one that could have denied stops anything.
function fail(reason) {
  console.error("[rulesync] " + event + " hook failed: " + reason);
  const denies = ${JSON.stringify(DENYING_EVENTS)}.includes(event) && failClosed !== "false";
  answer(denies ? { decision: "deny", reason: reason || "Hook failed." } : {});
}

process.on("uncaughtException", (error) => fail(toBlockReason(error)));
process.on("unhandledRejection", (error) => fail(toBlockReason(error)));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => fail("Hook command was cancelled."));
}
`;

const PORTABLE_MATCHER = `
function decodeWord(word) {
  return word === "+" ? "" : decodeURIComponent(word.replaceAll("+", "%"));
}

// The portable payload with the names of Antigravity's native one.
function nativePayload(payload) {
  return {
    ...payload,
    conversationId: payload.session_id,
    toolCall: { name: payload.tool_name, args: payload.tool_input, id: payload.tool_use_id },
    result: payload.tool_result,
    continuationActive: payload.continuation_active,
  };
}

function pluginName() {
  try {
    return JSON.parse(readFileSync("${ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME}", "utf8")).name;
  } catch {
    return undefined;
  }
}

// Whether the matcher selects the call, by Antigravity's name of the tool or
// Claude Code's. A call whose name cannot be told is selected, so that a guard
// sees it.
function isMatched({ name, args }) {
  const matcher = decodeWord(matcherWord);
  if (matcher === "" || matcher === "*" || typeof name !== "string") return true;
  // With a time limit: an expression that backtracks for too long would block this
  // script until the client gives up on it and lets the call through.
  const matches = (pattern, names) => {
    try {
      return runInNewContext("names.some((name) => new RegExp(pattern).test(name))", { pattern, names }, { timeout: ${MATCHER_TIMEOUT_MS} });
    } catch (error) {
      throw new Error("The hook's matcher could not be evaluated: " + error.message);
    }
  };
  // Antigravity puts the plugin's name before the name of a server it bundles.
  const prefix = pluginName() + "_";
  const withoutPlugin = (server) => (server.startsWith(prefix) ? [server, server.slice(prefix.length)] : [server]);
  if (name === "call_mcp_tool") {
    if (typeof args?.ServerName !== "string" || typeof args?.ToolName !== "string") return true;
    const names = withoutPlugin(args.ServerName).map((server) => "mcp__" + server + "__" + args.ToolName);
    return matches(matcher, [name, ...names]);
  }
  if (name.startsWith("mcp_")) {
    // An eager MCP tool: \`mcp_<server>_<tool>\`.
    const names = withoutPlugin(name.slice(4)).map((rest) => "mcp_" + rest);
    return matches(matcher, names) || matches(matcher.replaceAll("__", "_"), names);
  }
  return matches(matcher, Object.hasOwn(TOOL_NAMES, name) ? [name, TOOL_NAMES[name]] : [name]);
}
`;

const PORTABLE_ANSWERS = `
function contextOf(output, stdout) {
  return contextText(output ? (output.hookSpecificOutput?.additionalContext ?? output.additional_context) : stdout);
}

function preToolUsePortableAnswer(output) {
  const native = preToolUseAnswer(output);
  // No opinion, and neither does an "allow" grant anything.
  if (native.overwrite === undefined && [undefined, "allow"].includes(native.decision)) return {};
  const reason = reasonText(native.reason);
  if (native.decision === "deny") {
    return { decision: "deny", reason: reason || "Blocked by a preToolUse hook." };
  }
  const limit = "Denied: a hook of an Agent Plugins plugin cannot ask for confirmation or change a call.";
  return { decision: "deny", reason: reason ? reason + "\\n" + limit : limit };
}

function postToolUsePortableAnswer(output, blockReason) {
  const added = [];
  const feedback = blockReason || (output?.decision === "block" ? reasonText(output.reason) : "");
  if (feedback) added.push("PostToolUse hook feedback:\\n" + feedback);
  const context = contextOf(output, "");
  if (context) added.push(context);
  const specific = output?.hookSpecificOutput;
  if ((specific?.updatedToolOutput ?? specific?.updatedMCPToolOutput ?? output?.overwriteResult) !== undefined) {
    console.error("[rulesync] A hook of an Agent Plugins plugin cannot replace a tool's result.");
  }
  return added.length > 0 ? { additional_context: added.join("\\n\\n") } : {};
}

function userPromptSubmitAnswer(output, blockReason, stdout) {
  if (blockReason) return { decision: "deny", reason: blockReason };
  if (output?.decision === "block" || output?.decision === "deny") {
    return { decision: "deny", reason: reasonText(output.reason) || "Blocked by a beforeSubmitPrompt hook." };
  }
  if (output?.continue === false) {
    return { decision: "deny", reason: reasonText(output.stopReason) || "Stopped by a beforeSubmitPrompt hook." };
  }
  const context = contextOf(output, stdout);
  return context ? { additional_context: context } : {};
}
`;

const PORTABLE_MAIN = `
async function main() {
  const parsed = JSON.parse(await readStdin());
  if (!isObject(parsed)) throw new Error("Antigravity sent no hook payload.");
  const payload = nativePayload(parsed);
  const isToolEvent = event === "PreToolUse" || event === "PostToolUse";
  if (isToolEvent && !isMatched(payload.toolCall)) return answer({});
  const here = process.cwd();
  const projectDir = payload.cwd || here;
  const { conversationId, toolCall, result, continuationActive, ...input } = claudePayload(payload, projectDir);
  let words = encodedWords.map(decodeWord);
  if (form === "exec") {
    // Without a shell, nothing else fills in these placeholders.
    const values = { CLAUDE_PROJECT_DIR: projectDir, PLUGIN_ROOT: here, PLUGIN_DATA: process.env.PLUGIN_DATA };
    words = words.map((word) =>
      word.replace(/\\$\\{(CLAUDE_PROJECT_DIR|PLUGIN_ROOT|PLUGIN_DATA)\\}/g, (text, name) => values[name] ?? text),
    );
    if (basename(words[0]) !== words[0]) words[0] = resolve(here, words[0]);
  }
  const [command, ...args] = words;

  let stdout = "";
  let blockReason = "";
  try {
    ({ stdout } = await run(command, {
      input: JSON.stringify(input),
      seconds,
      cwd: here,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
      args: form === "exec" ? args : undefined,
    }));
  } catch (error) {
    if (error?.code !== 2) return fail(toBlockReason(error));
    blockReason = toBlockReason(error);
  }
  const output = blockReason ? undefined : parseOutput(stdout);
  switch (event) {
    case "PreToolUse":
      return answer(blockReason ? { decision: "deny", reason: blockReason } : preToolUsePortableAnswer(output));
    case "PostToolUse":
      return answer(postToolUsePortableAnswer(output, blockReason));
    case "UserPromptSubmit":
      return answer(userPromptSubmitAnswer(output, blockReason, stdout));
    case "SessionStart": {
      const context = blockReason ? "" : contextOf(output, stdout);
      return answer(context ? { additional_context: context } : {});
    }
    case "Stop": {
      const { decision, reason } = stopAnswer(output, blockReason, payload);
      return answer(decision === "continue" ? { decision, reason: reasonText(reason) || "Continue." } : {});
    }
    default:
      return answer({});
  }
}

// Also covers a payload that never ends.
setTimeout(() => fail("Hook timed out."), (seconds + 2) * 1000).unref();
main().catch((error) => fail(toBlockReason(error)));
`;
