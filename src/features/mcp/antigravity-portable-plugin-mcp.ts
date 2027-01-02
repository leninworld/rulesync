import { join } from "node:path";

import {
  ANTIGRAVITY_PLUGIN_EXTENSION_DIR,
  ANTIGRAVITY_PLUGIN_MCP_FILE_NAME,
  ANTIGRAVITY_PLUGIN_PORTABLE_MCP_FILE_NAME,
} from "../../constants/plugin-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import type { McpServer, McpServers } from "../../types/mcp.js";
import { ToolFile } from "../../types/tool-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { fileExists, readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { AGENT_PLUGINS_1_1_0, agentPluginsSchemaUrl } from "../shared/agent-plugins-schemas.js";
import {
  type AgentPluginsMcpDialect,
  AgentPluginsToolMcp,
  fromAgentPluginsMcpServers,
  toAgentPluginsMcpServers,
} from "./agent-plugins-mcp.js";
import {
  convertTimeoutToAntigravity,
  parseAntigravityMcpConfig,
  toCanonicalMcpServers,
} from "./antigravity-mcp.js";
import type { RulesyncMcp } from "./rulesync-mcp.js";
import type {
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const DIALECT: AgentPluginsMcpDialect = {
  target: "antigravity-plugin",
  tool: "Antigravity",
  supportsSse: false,
  rewritesPluginRootCommand: true,
};

/**
 * The fields Antigravity reads from the overlay, by their native names.
 *
 * @see https://antigravity.google/docs/build-plugins
 */
const OVERLAY_FIELDS: ReadonlySet<string> = new Set([
  "authProviderType",
  "oauth",
  "tools",
  "enabledTools",
  "disabledTools",
  "timeoutSeconds",
  "disabled",
]);

const OVERLAY_PATH = join(ANTIGRAVITY_PLUGIN_EXTENSION_DIR, ANTIGRAVITY_PLUGIN_MCP_FILE_NAME);

class AntigravityPluginMcpOverlay extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/** The part of a canonical server `mcp.json` holds, and the part the overlay does. */
function splitServer({
  name,
  server,
  logger,
}: {
  name: string;
  server: McpServer;
  logger?: Logger;
}): { portable: McpServer; overlay: Record<string, unknown> } {
  const converted = convertTimeoutToAntigravity({ serverName: name, config: server, logger });
  const isOverlayField = (key: string, value: unknown): boolean => {
    if (!OVERLAY_FIELDS.has(key) || value === undefined) return false;
    // The canonical `tools` is a list of names, Antigravity's a map of settings.
    return key !== "tools" || isPlainObject(value);
  };
  const overlay = Object.fromEntries(
    Object.entries(converted).filter(
      ([key, value]) => isOverlayField(key, value) && (key !== "disabled" || value === true),
    ),
  );
  const portable: McpServer = Object.fromEntries(
    Object.entries(server).filter(
      ([key, value]) => key !== "timeout" && !isOverlayField(key, value),
    ),
  );
  return { portable, overlay };
}

/**
 * Warn about `${VAR}` references a portable plugin passes on as they are:
 * Antigravity fills in only `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` there, and
 * only in `args`, `env` values and `cwd`.
 */
function warnUnexpandedVariables({
  servers,
  logger,
}: {
  servers: Readonly<Record<string, unknown>>;
  logger?: Logger;
}): void {
  const found = Object.entries(servers).flatMap(([name, server]) => {
    if (!isPlainObject(server)) return [];
    const { args, env, cwd, ...rest } = server;
    const variablesIn = (value: unknown): string[] =>
      // The name only: a default (`${VAR:-...}`) can hold a secret.
      Array.from(JSON.stringify(value ?? null).matchAll(/\$\{(\w+)/g), (match) => match[1] ?? "");
    const variables = [
      ...variablesIn(rest),
      ...variablesIn([args, env, cwd]).filter(
        (variable) => variable !== "PLUGIN_ROOT" && variable !== "PLUGIN_DATA",
      ),
    ];
    return variables.length > 0
      ? [
          `${quoteForLog(name)} (${[...new Set(variables)].map((variable) => `\${${variable}}`).join(", ")})`,
        ]
      : [];
  });
  if (found.length === 0) return;
  logger?.warn(
    `antigravity-plugin: an Agent Plugins mcp.json fills in only \${PLUGIN_ROOT} and ` +
      `\${PLUGIN_DATA}, and only in "args", "env" values and "cwd", so these MCP servers get the ` +
      `text as written: ${found.join(", ")}.`,
  );
}

/**
 * MCP servers of an `antigravity-plugin` in the Agent Plugins 1.1.0 format:
 * `mcp.json` with the portable fields, and the overlay
 * `com.google.antigravity/mcp_config.json` with those only Antigravity has.
 *
 * @see https://antigravity.google/docs/build-plugins
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.1.0.md
 */
export class AntigravityPortablePluginMcp extends AgentPluginsToolMcp {
  private readonly overlayServers: Readonly<Record<string, unknown>>;

  constructor({
    overlayServers = {},
    ...params
  }: ToolMcpParams & { overlayServers?: Readonly<Record<string, unknown>> }) {
    super(params);
    this.overlayServers = overlayServers;
  }

  protected static override getDialect(): AgentPluginsMcpDialect {
    return DIALECT;
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: ANTIGRAVITY_PLUGIN_PORTABLE_MCP_FILE_NAME };
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolMcpFromFileParams): Promise<AntigravityPortablePluginMcp> {
    const { relativeDirPath, relativeFilePath } = this.getSettablePaths();
    const overlay = parseAntigravityMcpConfig(
      (await readFileContentOrNull(join(outputRoot, OVERLAY_PATH))) ?? "{}",
    );
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent:
        (await readFileContentOrNull(join(outputRoot, relativeDirPath, relativeFilePath))) ??
        '{"mcpServers":{}}',
      overlayServers: isPlainObject(overlay.mcpServers) ? overlay.mcpServers : {},
      validate,
    });
  }

  static override async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<AntigravityPortablePluginMcp> {
    const { relativeDirPath, relativeFilePath } = this.getSettablePaths();
    const portable: McpServers = {};
    const overlays = new Map<string, Record<string, unknown>>();
    for (const [name, server] of Object.entries(rulesyncMcp.getMcpServers())) {
      const split = splitServer({ name, server, logger });
      portable[name] = split.portable;
      overlays.set(name, split.overlay);
    }
    const mcpServers = toAgentPluginsMcpServers({ mcpServers: portable, dialect: DIALECT, logger });
    warnUnexpandedVariables({ servers: mcpServers, logger });
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: JSON.stringify(
        {
          $schema: agentPluginsSchemaUrl({ version: AGENT_PLUGINS_1_1_0, kind: "mcp" }),
          mcpServers,
        },
        null,
        2,
      ),
      // Antigravity ignores an overlay entry without a server in mcp.json.
      overlayServers: Object.fromEntries(
        [...overlays].filter(
          ([name, overlay]) => Object.hasOwn(mcpServers, name) && Object.keys(overlay).length > 0,
        ),
      ),
      validate,
    });
  }

  /**
   * The overlay, when a server needs one. An overlay that is already there is
   * written even when none does, so that a field removed from the source stops
   * applying without `--delete`.
   */
  static override async getAuxiliaryFiles({ toolMcp }: { toolMcp?: unknown }): Promise<ToolFile[]> {
    if (!(toolMcp instanceof AntigravityPortablePluginMcp)) return [];
    const mcpServers = toolMcp.overlayServers;
    const outputRoot = toolMcp.getOutputRoot();
    if (
      Object.keys(mcpServers).length === 0 &&
      !(await fileExists(join(outputRoot, OVERLAY_PATH)))
    ) {
      return [];
    }
    return [this.overlayFile({ outputRoot, content: JSON.stringify({ mcpServers }, null, 2) })];
  }

  static override getDeletableAuxiliaryFiles({ outputRoot }: { outputRoot: string }): ToolFile[] {
    return [this.overlayFile({ outputRoot, content: "{}" })];
  }

  private static overlayFile({
    outputRoot,
    content,
  }: {
    outputRoot: string;
    content: string;
  }): ToolFile {
    return new AntigravityPluginMcpOverlay({
      outputRoot,
      relativeDirPath: ANTIGRAVITY_PLUGIN_EXTENSION_DIR,
      relativeFilePath: ANTIGRAVITY_PLUGIN_MCP_FILE_NAME,
      fileContent: content,
    });
  }

  override toRulesyncMcp(): RulesyncMcp {
    const { mcpServers } = this.getJson();
    const portable = fromAgentPluginsMcpServers(isPlainObject(mcpServers) ? mcpServers : {});
    const merged = Object.fromEntries(
      Object.entries(portable).map(([name, server]) => {
        const overlay = lookupOwn({ record: this.overlayServers, key: name });
        const fields = isPlainObject(overlay)
          ? Object.entries(overlay).filter(([key]) => OVERLAY_FIELDS.has(key))
          : [];
        return [name, { ...server, ...Object.fromEntries(fields) }];
      }),
    );
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers: toCanonicalMcpServers(merged) }, null, 2),
    });
  }
}
