import { join } from "node:path";

import {
  ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME,
  ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME,
  ANTIGRAVITY_PLUGIN_MANIFEST_FOLDERS,
  ANTIGRAVITY_PLUGIN_PORTABLE_MCP_FILE_NAME,
} from "../../constants/plugin-paths.js";
import type { Feature, FeatureOptions } from "../../types/features.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { displayPath, fileExists } from "../../utils/file.js";
import { withRecordedReads } from "../../utils/read-recorder.js";
import { readAgentPluginsManifest } from "./agent-plugins-manifest.js";
import {
  AGENT_PLUGINS_1_1_0,
  type AgentPluginsSchemaKind,
  agentPluginsSchemaUrl,
} from "./agent-plugins-schemas.js";

/** The feature option of `antigravity-plugin` that picks the plugin format. */
export const ANTIGRAVITY_PLUGIN_FORMAT_OPTION = "pluginFormat";

const ANTIGRAVITY_PLUGIN_FORMATS = ["native", "agent-plugins"] as const;

/**
 * How an `antigravity-plugin` output is written: Antigravity's own plugin
 * format, or the portable Agent Plugins 1.1.0 one. Antigravity picks the loader
 * per plugin from the `$schema` in `plugin.json`, so a plugin is one or the
 * other as a whole.
 *
 * @see https://antigravity.google/docs/build-plugins
 */
export type AntigravityPluginFormat = (typeof ANTIGRAVITY_PLUGIN_FORMATS)[number];

/** Any `$schema` of this origin makes Antigravity load the plugin as portable. */
const AGENT_PLUGINS_SCHEMA_ORIGIN = "https://agent-plugins.org/";

/** The features whose output differs between the two formats. */
const FORMAT_DEPENDENT_FEATURES: ReadonlySet<Feature> = new Set([
  "rules",
  "mcp",
  "subagents",
  "hooks",
]);

/**
 * The format the feature options of `antigravity-plugin` ask for; `native` when
 * none does. The option is set on any one feature and applies to the plugin, so
 * features that name different formats are an error.
 */
export function resolveAntigravityPluginFormat(
  featureOptions: readonly (readonly [Feature, FeatureOptions | undefined])[],
): AntigravityPluginFormat {
  const named = featureOptions.flatMap(([feature, options]) => {
    const value = options?.[ANTIGRAVITY_PLUGIN_FORMAT_OPTION];
    if (value === undefined) return [];
    const format = ANTIGRAVITY_PLUGIN_FORMATS.find((candidate) => candidate === value);
    if (format === undefined) {
      throw new Error(
        `Invalid "${ANTIGRAVITY_PLUGIN_FORMAT_OPTION}" in the ${feature} options of antigravity-plugin: expected ${ANTIGRAVITY_PLUGIN_FORMATS.map((name) => `"${name}"`).join(" or ")}.`,
      );
    }
    return [{ feature, format }];
  });
  const [first] = named;
  const other = named.find(({ format }) => format !== first?.format);
  if (first !== undefined && other !== undefined) {
    throw new Error(
      `The antigravity-plugin options of ${first.feature} and ${other.feature} set different "${ANTIGRAVITY_PLUGIN_FORMAT_OPTION}" values, but Antigravity loads a plugin in one format as a whole. Set it on one feature, or to the same value.`,
    );
  }
  return first?.format ?? "native";
}

type ExistingManifest = { path: string; manifest: Record<string, unknown> | undefined };

/** The manifests of a plugin root, in Antigravity's order of precedence. */
async function readExistingManifests(outputRoot: string): Promise<ExistingManifest[]> {
  const paths = [...ANTIGRAVITY_PLUGIN_MANIFEST_FOLDERS, "."].map((folder) =>
    join(outputRoot, folder, ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME),
  );
  const manifests: ExistingManifest[] = [];
  for (const path of paths) {
    const manifest = await readAgentPluginsManifest({ manifestPath: path });
    if (manifest !== null) manifests.push({ path, manifest });
  }
  return manifests;
}

function isPortable(manifest: Record<string, unknown> | undefined): boolean {
  return (
    typeof manifest?.$schema === "string" &&
    manifest.$schema.startsWith(AGENT_PLUGINS_SCHEMA_ORIGIN)
  );
}

/** The format Antigravity loads the plugin at `outputRoot` in, for reading it back. */
export async function detectAntigravityPluginFormat(
  outputRoot: string,
): Promise<AntigravityPluginFormat> {
  // Recorded apart: the manifest is not the config a caller loads, so it must not
  // make a blank one look like a file with content.
  const { result: manifests } = await withRecordedReads(() => readExistingManifests(outputRoot));
  const [effective] = manifests;
  return isPortable(effective?.manifest) ? "agent-plugins" : "native";
}

/**
 * The format `antigravity-plugin` can have written at `outputRoot`, for
 * retiring it. Only a root 1.1.0 manifest that no other one takes precedence
 * over makes it the portable one: any other Agent Plugins manifest is some
 * other target's or the user's, whose `mcp.json` is not this target's to delete.
 */
export async function detectWrittenAntigravityPluginFormat(
  outputRoot: string,
): Promise<AntigravityPluginFormat> {
  const [effective] = await readExistingManifests(outputRoot);
  return effective?.path === join(outputRoot, ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME) &&
    effective.manifest?.$schema ===
      agentPluginsSchemaUrl({ version: AGENT_PLUGINS_1_1_0, kind: "plugin" })
    ? "agent-plugins"
    : "native";
}

/** Whether the file at `path` declares the 1.1.0 `$schema` of `kind`. */
async function declaresSchema({
  path,
  kind,
}: {
  path: string;
  kind: AgentPluginsSchemaKind;
}): Promise<boolean> {
  const content = await readAgentPluginsManifest({ manifestPath: path });
  return content?.$schema === agentPluginsSchemaUrl({ version: AGENT_PLUGINS_1_1_0, kind });
}

/**
 * Stop before anything is written when the plugin root holds a manifest of the
 * other format, or a component file of the other format that this run does not
 * rewrite. Antigravity would read the new files with the wrong loader and, for
 * hooks, run none of them.
 */
export async function assertAntigravityPluginFormat({
  outputRoot,
  format,
  features,
}: {
  outputRoot: string;
  format: AntigravityPluginFormat;
  features: readonly Feature[];
}): Promise<void> {
  const show = (path: string): string => quoteForLog(displayPath({ filePath: path }));
  const manifests = await readExistingManifests(outputRoot);
  const option = `"${ANTIGRAVITY_PLUGIN_FORMAT_OPTION}"`;
  const hooksPath = join(outputRoot, ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME);

  if (format === "native") {
    const [effective] = manifests;
    if (!features.some((feature) => FORMAT_DEPENDENT_FEATURES.has(feature))) return;
    if (effective !== undefined && isPortable(effective.manifest)) {
      throw new Error(
        `${show(effective.path)} declares an Agent Plugins "$schema", so Antigravity does not read the native files antigravity-plugin writes by default. Set ${option} to "agent-plugins" in the antigravity-plugin feature options to generate an Agent Plugins ${AGENT_PLUGINS_1_1_0} plugin, or replace the manifest with a native one.`,
      );
    }
    if (!features.includes("hooks") && (await declaresSchema({ path: hooksPath, kind: "hooks" }))) {
      throw new Error(
        `${show(hooksPath)} is an Agent Plugins file, which a native Antigravity plugin does not read. Enable the hooks feature to rewrite it, or delete it.`,
      );
    }
    return;
  }

  const expected = agentPluginsSchemaUrl({ version: AGENT_PLUGINS_1_1_0, kind: "plugin" });
  const rootPath = join(outputRoot, ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME);
  for (const { path, manifest } of manifests) {
    if (path !== rootPath) {
      throw new Error(
        `${show(path)} takes precedence over the root ${ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME}, the only place the Agent Plugins format has a manifest. Delete it, or unset ${option} to generate a native plugin.`,
      );
    }
    if (manifest?.$schema !== expected) {
      throw new Error(
        `${show(path)} is not an Agent Plugins ${AGENT_PLUGINS_1_1_0} manifest, and Rulesync does not rewrite a manifest. Set its "$schema" to ${quoteForLog(expected)} and remove the fields that format does not have, or delete the file so that generate creates one. Unset ${option} to generate a native plugin.`,
      );
    }
  }
  const components = [
    { feature: "hooks", kind: "hooks", path: hooksPath },
    {
      feature: "mcp",
      kind: "mcp",
      path: join(outputRoot, ANTIGRAVITY_PLUGIN_PORTABLE_MCP_FILE_NAME),
    },
  ] as const;
  for (const { feature, kind, path } of components) {
    if (features.includes(feature) || !(await fileExists(path))) continue;
    if (!(await declaresSchema({ path, kind }))) {
      throw new Error(
        `${show(path)} does not declare the Agent Plugins ${AGENT_PLUGINS_1_1_0} "$schema", so Antigravity does not load it in a plugin of that format. Enable the ${feature} feature to rewrite it, or delete it.`,
      );
    }
  }
}
