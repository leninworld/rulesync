/**
 * The `$schema` URLs of the Agent Plugins (Open Plugin Spec) documents, built
 * from one version-to-URL scheme so the `plugin.json`, `mcp.json` and
 * `hooks.json` URLs of a version cannot drift apart.
 *
 * @see https://github.com/agentplugins/agent-plugins-spec
 */

/**
 * The kinds of Agent Plugins documents Rulesync writes a `$schema` on.
 * `hooks` exists from 1.1.0 on.
 */
export type AgentPluginsSchemaKind = "plugin" | "mcp" | "hooks";

/** The Agent Plugins version Rulesync writes unless a target opts into another. */
const DEFAULT_AGENT_PLUGINS_VERSION = "1.0.0";

/** The version that adds the portable `hooks.json`. */
export const AGENT_PLUGINS_1_1_0 = "1.1.0";

const AGENT_PLUGINS_SCHEMA_URL_PATTERN =
  /^https:\/\/agent-plugins\.org\/schemas\/([^/]+)\/(plugin|mcp|hooks)\.schema\.json$/;

/** The canonical `$schema` URL of an Agent Plugins document of `version`. */
export function agentPluginsSchemaUrl({
  version,
  kind,
}: {
  version: string;
  kind: AgentPluginsSchemaKind;
}): string {
  return `https://agent-plugins.org/schemas/${version}/${kind}.schema.json`;
}

/**
 * The version named by a canonical Agent Plugins `$schema` URL of `kind`, or
 * `undefined` when the value is not such a URL.
 */
export function parseAgentPluginsSchemaVersion({
  schema,
  kind,
}: {
  schema: string;
  kind: AgentPluginsSchemaKind;
}): string | undefined {
  const match = AGENT_PLUGINS_SCHEMA_URL_PATTERN.exec(schema);
  return match?.[2] === kind ? match[1] : undefined;
}

/** The canonical `$schema` of a `plugin.json` Rulesync creates. */
export const AGENT_PLUGINS_PLUGIN_SCHEMA_URL = agentPluginsSchemaUrl({
  version: DEFAULT_AGENT_PLUGINS_VERSION,
  kind: "plugin",
});

/** The canonical `$schema` of an `mcp.json` Rulesync writes. */
export const AGENT_PLUGINS_MCP_SCHEMA_URL = agentPluginsSchemaUrl({
  version: DEFAULT_AGENT_PLUGINS_VERSION,
  kind: "mcp",
});
