import { ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME } from "../../constants/plugin-paths.js";
import {
  AGENT_PLUGINS_HOOK_EVENTS,
  AGENT_PLUGINS_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_AGENT_PLUGINS_EVENT_NAMES,
  type HookDefinition,
  type HooksConfig,
} from "../../types/hooks.js";
import type { ToolFile } from "../../types/tool-file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import { AGENT_PLUGINS_1_1_0, agentPluginsSchemaUrl } from "../shared/agent-plugins-schemas.js";
import {
  type AdaptedHook,
  ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
} from "./antigravity-hook-adapter.js";
import {
  ANTIGRAVITY_TO_CANONICAL_TOOL_NAMES,
  antigravityHookAdapterFiles,
  assertAdapterFilesReplaceable,
  CANONICAL_TO_ANTIGRAVITY_TOOL_NAMES,
  findGeneratedAdapterFiles,
  warnUnmatchedToolNames,
} from "./antigravity-hooks.js";
import {
  failsClosed,
  generatePortableAntigravityHookAdapter,
  isPortableDenyFallback,
  MAX_PORTABLE_TIMEOUT_SECONDS,
  PORTABLE_DENY_FALLBACK,
  type PortableHookHandler,
  unwrapPortableAntigravityHook,
  wrapPortableAntigravityHook,
} from "./antigravity-portable-hook-adapter.js";
import { normalizeExactNamesMatcher, replaceMatcherNames } from "./hook-matcher-tool-names.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import {
  canonicalizeOverrideEventNames,
  canonicalToToolHooks,
  type ToolHooksConverterConfig,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/** The override block whose handlers are written as they are. */
export const ANTIGRAVITY_PORTABLE_HOOKS_OVERRIDE_KEY = "antigravity-plugin";

const HOOKS_SCHEMA_URL = agentPluginsSchemaUrl({ version: AGENT_PLUGINS_1_1_0, kind: "hooks" });

/** The events of the format that carry a tool name to match. */
const TOOL_EVENTS: ReadonlySet<string> = new Set(["preToolUse", "postToolUse"]);

/**
 * The matcher as the adapter applies it: to Antigravity's tool name and Claude
 * Code's alike, so the names stay as authored.
 */
function toAdapterMatcher({
  matcher,
  eventName,
  warn,
}: {
  matcher: string;
  eventName: string;
  warn: (message: string) => void;
}): string {
  const normalized = normalizeExactNamesMatcher(matcher);
  if (normalized === "*") return normalized;
  try {
    new RegExp(normalized);
  } catch {
    throw new Error(
      `The "${eventName}" matcher ${quoteValueForWarning(matcher)} is not a valid JavaScript regular expression, so the hook adapter of antigravity-plugin could not tell which tools the hook is for.`,
    );
  }
  warnUnmatchedToolNames({
    matcher,
    translated: replaceMatcherNames(normalized, CANONICAL_TO_ANTIGRAVITY_TOOL_NAMES),
    eventName,
    warn,
  });
  if (normalized.includes("mcp__")) {
    warn(
      `Antigravity names the tools of an MCP server configured with \`"eager": true\` ` +
        `\`mcp_<server>_<tool>\`. The "${eventName}" matcher ${quoteValueForWarning(matcher)} is also ` +
        `tried against that name with single underscores, but how Antigravity spells other ` +
        `characters of a server name there is not documented, so check it if you use eager tools.`,
    );
  }
  return normalized;
}

/**
 * The format's events for the shared converter, which applies the rules on
 * hook types and matchers and groups by matcher. Its matcher groups are an
 * intermediate form here: {@link toPortableHandlers} makes handlers of them.
 */
export const ANTIGRAVITY_PORTABLE_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: AGENT_PLUGINS_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_AGENT_PLUGINS_EVENT_NAMES,
  toolToCanonicalEventNames: AGENT_PLUGINS_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  noMatcherEvents: new Set(AGENT_PLUGINS_HOOK_EVENTS.filter((event) => !TOOL_EVENTS.has(event))),
  supportedHookTypes: new Set(["command"]),
  matcherTranslation: { toTool: toAdapterMatcher, toCanonical: (matcher) => matcher },
  booleanPassthroughFields: [{ canonical: "failClosed", tool: "failClosed" }],
  arrayPassthroughFields: [{ canonical: "args", tool: "args" }],
};

/** Every command hook of a matcher group, with the group's matcher. */
function hooksOfGroup(group: unknown): { hook: AdaptedHook; matcher?: string }[] {
  if (!isPlainObject(group) || !Array.isArray(group.hooks)) return [];
  const matcher = typeof group.matcher === "string" ? group.matcher : undefined;
  return group.hooks.flatMap((entry: unknown) => {
    if (!isPlainObject(entry) || typeof entry.command !== "string" || entry.command.trim() === "") {
      return [];
    }
    const { command, args, timeout, failClosed } = entry;
    const hook: AdaptedHook = {
      command,
      ...(isStringArray(args) && { args }),
      ...(typeof timeout === "number" && { timeout }),
      ...(typeof failClosed === "boolean" && { failClosed }),
    };
    return [{ hook, ...(matcher !== undefined && { matcher }) }];
  });
}

/** The portable handlers of an event, with the deny fallback when one fails closed. */
function toPortableHandlers({
  toolEvent,
  hooks,
}: {
  toolEvent: string;
  hooks: readonly { hook: AdaptedHook; matcher?: string }[];
}): PortableHookHandler[] {
  return [
    ...hooks.map(({ hook, matcher }) => wrapPortableAntigravityHook({ hook, toolEvent, matcher })),
    ...(hooks.some(({ hook }) => failsClosed({ hook, toolEvent })) ? [PORTABLE_DENY_FALLBACK] : []),
  ];
}

/**
 * A hook of the override block as a handler. What a handler cannot say stops
 * generate: a guard whose command does not start lets everything through, and
 * one without its matcher runs on every tool.
 */
function toNativeHandler({
  eventName,
  definition,
}: {
  eventName: string;
  definition: HookDefinition;
}): PortableHookHandler {
  const { command, args, matcher, failClosed, extensions } = definition as HookDefinition & {
    extensions?: unknown;
  };
  const describe = (problem: string): Error =>
    new Error(
      `The "${eventName}" hook ${quoteValueForWarning(command)} in the "${ANTIGRAVITY_PORTABLE_HOOKS_OVERRIDE_KEY}" override block ${problem}. Write it in the shared "hooks" block to run it through the Rulesync hook adapter.`,
    );
  if (
    command === undefined ||
    !/^(?:\.\/\S+|[^\s\\/$]+)$/.test(command) ||
    command.split(/[\\/]/).includes("..")
  ) {
    throw describe(
      `is not a bare executable name or a "./" path inside the plugin, and an Agent Plugins hook runs without a shell. Put the arguments in "args"`,
    );
  }
  if (matcher !== undefined && matcher !== "" && matcher !== "*") {
    throw describe(`has a matcher, which an Agent Plugins hook cannot have`);
  }
  if (failClosed === true) {
    throw describe(
      `sets "failClosed", but Antigravity lets the call through when an Agent Plugins hook fails`,
    );
  }
  return {
    command,
    ...(args !== undefined && { args }),
    ...(isPlainObject(extensions) && { extensions }),
  };
}

/** Tell about what the handlers of this format cannot do for the shared hooks. */
function warnPortableLimits({
  eventHooks,
  overrideHooks,
  logger,
}: {
  eventHooks: ReadonlyMap<string, readonly { hook: AdaptedHook }[]>;
  overrideHooks: HooksConfig["hooks"];
  logger?: Logger;
}): void {
  const tooLong = [...eventHooks].flatMap(([toolEvent, hooks]) =>
    hooks
      .filter(({ hook }) => (hook.timeout ?? 0) > MAX_PORTABLE_TIMEOUT_SECONDS)
      .map(({ hook }) => `${toolEvent} ${quoteValueForWarning(hook.command)} (${hook.timeout})`),
  );
  if (tooLong.length > 0) {
    logger?.warn(
      `Antigravity stops every hook of an Agent Plugins plugin after 30 seconds, so the longer ` +
        `"timeout" of these hooks is cut to ${MAX_PORTABLE_TIMEOUT_SECONDS} seconds: ${tooLong.join(", ")}.`,
    );
  }
  const droppedTimeouts = Object.entries(overrideHooks).flatMap(([event, definitions]) =>
    definitions.some(
      ({ command, args, timeout }) =>
        timeout !== undefined && unwrapPortableAntigravityHook({ command, args }) === undefined,
    )
      ? [event]
      : [],
  );
  if (droppedTimeouts.length > 0) {
    logger?.warn(
      `An Agent Plugins hook has no "timeout", so it is dropped from the ` +
        `"${ANTIGRAVITY_PORTABLE_HOOKS_OVERRIDE_KEY}" hooks on ${droppedTimeouts.join(", ")}.`,
    );
  }
  const guards = [...eventHooks].flatMap(([toolEvent, hooks]) =>
    hooks.some(({ hook }) => failsClosed({ hook, toolEvent })) ? [toolEvent] : [],
  );
  if (guards.length > 0) {
    logger?.warn(
      `The ${guards.join(" and ")} hooks need Node.js on the PATH Antigravity runs hooks with. ` +
        `Without it, a fallback in sh denies every call, but where there is no sh either ` +
        `(Windows) Antigravity lets the calls through unchecked.`,
    );
  }
}

/**
 * The `hooks.json` of an `antigravity-plugin` in the Agent Plugins 1.1.0
 * format. Shared hooks run through a generated adapter, as in the native
 * format; those in the `antigravity-plugin` override block are portable
 * handlers and are written as they are.
 *
 * @see https://antigravity.google/docs/build-plugins
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.1.0.md
 */
export class AntigravityPortablePluginHooks extends ToolHooks {
  static override getSettablePaths(): ToolHooksSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME };
  }

  protected static override getMissingFileContent(): string {
    return JSON.stringify({ $schema: HOOKS_SCHEMA_URL, hooks: {} });
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    logger,
  }: ToolHooksFromRulesyncHooksParams): Promise<ToolHooks> {
    const config = rulesyncHooks.getJson();
    const supported: ReadonlySet<string> = new Set(AGENT_PLUGINS_HOOK_EVENTS);
    // An unsupported event is reported by the hooks processor.
    const overrideHooks = Object.fromEntries(
      Object.entries(
        canonicalizeOverrideEventNames({
          overrideHooks: config[ANTIGRAVITY_PORTABLE_HOOKS_OVERRIDE_KEY]?.hooks ?? {},
          converterConfig: ANTIGRAVITY_PORTABLE_CONVERTER_CONFIG,
        }),
      ).filter(([event]) => supported.has(event)),
    );
    const groups = canonicalToToolHooks({
      config: {
        ...config,
        hooks: Object.fromEntries(
          Object.entries(config.hooks).filter(([event]) => !Object.hasOwn(overrideHooks, event)),
        ),
      },
      toolOverrideHooks: undefined,
      converterConfig: ANTIGRAVITY_PORTABLE_CONVERTER_CONFIG,
      logger,
    });
    const eventHooks = new Map(
      Object.entries(groups).map(([toolEvent, entries]) => [
        toolEvent,
        entries.flatMap((entry) => hooksOfGroup(entry)),
      ]),
    );
    const nativeHandlers = new Map<string, PortableHookHandler[]>();
    for (const [eventName, definitions] of Object.entries(overrideHooks)) {
      const toolEvent = CANONICAL_TO_AGENT_PLUGINS_EVENT_NAMES[eventName] ?? eventName;
      for (const definition of definitions) {
        // An adapter handler an import put there is made anew.
        const adapted = unwrapPortableAntigravityHook({
          command: definition.command,
          args: definition.args,
        });
        if (adapted !== undefined) {
          eventHooks.set(toolEvent, [...(eventHooks.get(toolEvent) ?? []), adapted]);
        } else if ((definition.type ?? "command") === "command") {
          nativeHandlers.set(toolEvent, [
            ...(nativeHandlers.get(toolEvent) ?? []),
            toNativeHandler({ eventName, definition }),
          ]);
        }
      }
    }
    warnPortableLimits({ eventHooks, overrideHooks, logger });

    const hooks = Object.fromEntries(
      Object.values(CANONICAL_TO_AGENT_PLUGINS_EVENT_NAMES).flatMap((toolEvent) => {
        const handlers = [
          ...toPortableHandlers({ toolEvent, hooks: eventHooks.get(toolEvent) ?? [] }),
          ...(nativeHandlers.get(toolEvent) ?? []),
        ];
        return handlers.length > 0 ? [[toolEvent, handlers]] : [];
      }),
    );
    return this.instantiate({
      outputRoot,
      ...this.getSettablePaths(),
      fileContent: JSON.stringify({ $schema: HOOKS_SCHEMA_URL, hooks }, null, 2),
      validate,
    });
  }

  static override async getAuxiliaryFiles({
    toolHooks,
  }: {
    toolHooks?: ToolHooks;
  } = {}): Promise<ToolFile[]> {
    if (!toolHooks?.getFileContent().includes(ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME)) return [];
    const location = {
      outputRoot: toolHooks.getOutputRoot(),
      relativeDirPath: toolHooks.getRelativeDirPath(),
    };
    await assertAdapterFilesReplaceable(location);
    return antigravityHookAdapterFiles({
      ...location,
      adapter: generatePortableAntigravityHookAdapter({
        toolNames: ANTIGRAVITY_TO_CANONICAL_TOOL_NAMES,
      }),
    });
  }

  static override async getDeletableAuxiliaryFiles({
    outputRoot = process.cwd(),
  }: {
    outputRoot?: string;
  }): Promise<ToolFile[]> {
    const { relativeDirPath } = this.getSettablePaths();
    return findGeneratedAdapterFiles({ outputRoot, relativeDirPath });
  }

  /**
   * Handlers that run through the adapter become shared hooks, any other a hook
   * of the override block. An event with both goes there whole, because an
   * override replaces the shared hooks of its event.
   */
  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed = this.parseFileContentOrThrow({
      displayName: "Agent Plugins",
      parse: (fileContent) => {
        const json: unknown = JSON.parse(blankBom(fileContent));
        if (!isPlainObject(json) || json.$schema !== HOOKS_SCHEMA_URL) {
          throw new Error(
            `Expected "$schema" to be ${HOOKS_SCHEMA_URL}, without which Antigravity does not load the hooks`,
          );
        }
        return json;
      },
    });
    const shared: HooksConfig["hooks"] = {};
    const native: HooksConfig["hooks"] = {};
    const events = isPlainObject(parsed.hooks) ? parsed.hooks : {};
    for (const [toolEvent, entries] of Object.entries(events)) {
      const event = lookupOwn({ record: AGENT_PLUGINS_TO_CANONICAL_EVENT_NAMES, key: toolEvent });
      if (event === undefined || !Array.isArray(entries)) {
        logger?.warn(
          `Skipping hooks on ${quoteValueForWarning(toolEvent)}, which is not an event of an Agent Plugins hooks.json.`,
        );
        continue;
      }
      const handlers = entries.filter(
        (entry: unknown): entry is Record<string, unknown> & { command: string } =>
          isPlainObject(entry) &&
          typeof entry.command === "string" &&
          !isPortableDenyFallback(entry),
      );
      const adapted = handlers.flatMap((handler) => unwrapPortableAntigravityHook(handler) ?? []);
      if (handlers.length === 0) continue;
      if (adapted.length === handlers.length) {
        shared[event] = adapted.map(({ hook, matcher }) => ({
          type: "command",
          ...hook,
          ...(matcher !== "" && { matcher }),
        }));
      } else {
        native[event] = handlers.map(({ command, args, extensions }) => ({
          type: "command",
          command,
          ...(isStringArray(args) && { args }),
          ...(isPlainObject(extensions) && { extensions }),
        }));
      }
    }
    const nativeEvents = Object.keys(native);
    if (nativeEvents.length > 0) {
      logger?.warn(
        `Imported the hooks on ${nativeEvents.join(", ")} into the ` +
          `"${ANTIGRAVITY_PORTABLE_HOOKS_OVERRIDE_KEY}" override block, because they are written for ` +
          `the Agent Plugins hook protocol. Only antigravity-plugin with "pluginFormat": ` +
          `"agent-plugins" gets them. To give them to every target, move them to the shared ` +
          `"hooks" block, where they get Claude Code's payload.`,
      );
    }
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        {
          version: 1,
          hooks: shared,
          ...(nativeEvents.length > 0 && {
            [ANTIGRAVITY_PORTABLE_HOOKS_OVERRIDE_KEY]: { hooks: native },
          }),
        },
        null,
        2,
      ),
    });
  }
}
