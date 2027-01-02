// Mistral Vibe Code mapping for the `models` feature: each provider of the
// models.dev-shaped source becomes a `[[providers]]` entry of Vibe's
// `config.toml` (`.vibe/config.toml` in a project, `~/.vibe/config.toml` for
// the user), each model a `[[models]]` entry, and the default becomes
// `active_model`, the alias of a model. Vibe merges providers by `name` and
// models by `alias`, so entries the source does not declare are kept. A
// credential is only ever named (`api_key_env_var`), never written.
//
// @see https://github.com/mistralai/mistral-vibe/blob/v3.2.10/vibe/core/config/models.py
// @see https://github.com/mistralai/mistral-vibe/blob/v3.2.10/vibe/core/config/vibe_schema.py
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ValidationResult } from "../../types/ai-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  VIBE_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import {
  describeVibeConfigFragmentsSettingKeys,
  readVibeConfigFragments,
  readVibeConfigFragmentsForWarning,
  VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH,
  type VibeConfigFragment,
} from "../shared/vibe-config-fragments.js";
import { isImportableBaseUrl } from "./import-url-guard.js";
import {
  forTargetModelConfig,
  type ModelsDefault,
  ModelsDefaultSchema,
  resolveDefaultModelId,
  type RulesyncModel,
  type RulesyncModelProvider,
  type RulesyncModels,
} from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

type VibeEntry = Record<string, unknown>;

const LABEL = "Vibe models";

/** The keys of `config.toml` this feature reads and writes. */
const VIBE_MODELS_KEYS = ["providers", "models", "active_model"] as const;

/** Vibe's built-in provider, whose models the config need not declare. */
const MISTRAL_PROVIDER_ID = "mistral";
const MISTRAL_API_KEY_ENV_VAR = "MISTRAL_API_KEY";
const MISTRAL_API_BASE = "https://api.mistral.ai/v1";

const MISTRAL_NPM = "@ai-sdk/mistral";
const OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible";
const OPENAI_NPM = "@ai-sdk/openai";

/**
 * How Vibe calls the endpoint of each models.dev `npm` package. The `mistral`
 * backend ignores `api_style`. `@ai-sdk/anthropic` is left out: whether Vibe
 * wants `/v1` at the end of its `api_base` is not confirmed.
 */
const VIBE_PROTOCOL_BY_NPM: Readonly<Record<string, VibeEntry>> = {
  [OPENAI_COMPATIBLE_NPM]: { api_style: "openai", backend: "generic" },
  [OPENAI_NPM]: { api_style: "openai-responses", backend: "generic" },
  [MISTRAL_NPM]: { backend: "mistral" },
};

/** The entry fields Rulesync maps; every other field of an entry is kept. */
const MAPPED_PROVIDER_FIELDS = [
  "name",
  "api_base",
  "api_key_env_var",
  "api_style",
  "backend",
] as const;
const MAPPED_MODEL_FIELDS = [
  "name",
  "provider",
  "alias",
  "display_name",
  "max_context_length",
  "max_output_tokens",
  "supports_images",
  "input_price",
  "output_price",
  "cached_input_price",
] as const;

/** Unmapped fields that may authenticate to the endpoint they were set for. */
const CREDENTIAL_FIELDS = ["credential_command", "extra_headers", "env_http_headers"] as const;

const MISTRAL_REPLACED_REASON = `the source means Vibe's built-in \`${MISTRAL_PROVIDER_ID}\` provider, but the Vibe config has one with another \`api_base\`. Set its \`api\` in .rulesync/models.jsonc to use that endpoint, or remove the entry from the Vibe config.`;

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// `${VAR}`, `$VAR`, `{env:VAR}` and the like: Vibe expands none in `api_base`.
const VARIABLE_REFERENCE_PATTERN = /[{}]|\$[A-Za-z_]/;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isPrice = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const formatFields = (fields: readonly string[]): string =>
  fields.map((field) => `\`${field}\``).join(", ");

const formatNames = (names: readonly string[]): string =>
  names.map((name) => quoteForLog(name)).join(", ");

const toVibeAlias = ({ providerId, modelKey }: { providerId: string; modelKey: string }): string =>
  `${providerId}/${modelKey}`;

/** The alias Vibe keys a `[[models]]` entry by: its `alias`, else its `name`. */
const aliasOf = (entry: unknown): string | undefined =>
  isRecord(entry) ? nonEmptyString(entry.alias ?? entry.name) : undefined;

const isVibeProvider = (entry: unknown, name: string): entry is VibeEntry =>
  isRecord(entry) && entry.name === name;

/** A source provider as a `[[providers]]` entry, or why it is skipped. */
function toVibeProvider({
  id,
  provider,
}: {
  id: string;
  provider: RulesyncModelProvider;
}): VibeEntry | { skip: string } {
  const label = `${LABEL}: skipping provider ${quoteForLog(id)}:`;
  if (id === "" || id.includes("/")) {
    return {
      skip: `${label} its ID is empty or contains a "/", which separates it from the model in an \`alias\`.`,
    };
  }
  const npm = provider.npm ?? (id === MISTRAL_PROVIDER_ID ? MISTRAL_NPM : OPENAI_COMPATIBLE_NPM);
  if (!Object.hasOwn(VIBE_PROTOCOL_BY_NPM, npm)) {
    return {
      skip: `${label} Rulesync does not map its package ${quoteForLog(npm)} to a Vibe \`api_style\` (it maps ${Object.keys(VIBE_PROTOCOL_BY_NPM).join(", ")}).`,
    };
  }
  const api = nonEmptyString(provider.api);
  if (api === undefined) {
    return { skip: `${label} it has no base URL (\`api\`), which a Vibe provider requires.` };
  }
  if (VARIABLE_REFERENCE_PATTERN.test(api)) {
    return {
      skip: `${label} its \`api\` holds a variable reference, which Vibe does not expand in \`api_base\`.`,
    };
  }
  const envKey = provider.env?.[0];
  return {
    name: id,
    api_base: api,
    ...(envKey !== undefined && { api_key_env_var: envKey }),
    ...VIBE_PROTOCOL_BY_NPM[npm],
  };
}

function toVibeModel({
  providerId,
  modelKey,
  model,
}: {
  providerId: string;
  modelKey: string;
  model: RulesyncModel;
}): VibeEntry {
  const name = nonEmptyString(model.name);
  const input = model.modalities?.input;
  const { limit, cost } = model;
  return {
    name: model.id,
    provider: providerId,
    alias: toVibeAlias({ providerId, modelKey }),
    ...(name !== undefined && { display_name: name }),
    ...(isPositiveInteger(limit?.context) && { max_context_length: limit.context }),
    ...(isPositiveInteger(limit?.output) && { max_output_tokens: limit.output }),
    ...(input !== undefined && { supports_images: input.includes("image") }),
    ...(isPrice(cost?.input) && { input_price: cost.input }),
    ...(isPrice(cost?.output) && { output_price: cost.output }),
    ...(isPrice(cost?.cache_read) && { cached_input_price: cost.cache_read }),
  };
}

/**
 * Whether the source means Vibe's built-in `mistral` provider: it names no base
 * URL and no other package. Its models are written without a provider entry.
 */
const isBuiltInProvider = (id: string, provider: RulesyncModelProvider): boolean =>
  id === MISTRAL_PROVIDER_ID &&
  !nonEmptyString(provider.api) &&
  (provider.npm ?? MISTRAL_NPM) === MISTRAL_NPM;

/**
 * Whether the config sends the `mistral` provider somewhere else than to the
 * built-in endpoint. `layers` go from the lowest to the highest.
 */
function replacesBuiltInProvider(layers: readonly Record<string, unknown>[]): boolean {
  const entry = layers
    .flatMap(({ providers }): unknown[] => (Array.isArray(providers) ? providers : []))
    .findLast((other) => isVibeProvider(other, MISTRAL_PROVIDER_ID));
  return isRecord(entry) && comparableApiBase(entry) !== MISTRAL_API_BASE;
}

type GeneratedModel = { providerId: string; modelKey: string; entry: VibeEntry };

/** Every entry the source yields for Vibe, in source order. */
function toVibeEntries({
  providers,
  isMistralReplaced,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  isMistralReplaced: boolean;
  logger?: Logger;
}): { providers: Map<string, VibeEntry>; models: GeneratedModel[] } {
  const generated = { providers: new Map<string, VibeEntry>(), models: [] as GeneratedModel[] };
  for (const [providerId, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(providerId)) continue;
    if (isBuiltInProvider(providerId, provider)) {
      if (isMistralReplaced) {
        if (Object.keys(provider.models ?? {}).length > 0) {
          logger?.warn(
            `${LABEL}: skipping the models of provider ${quoteForLog(providerId)}: ${MISTRAL_REPLACED_REASON}`,
          );
        }
        continue;
      }
      if (provider.env?.[0] !== undefined && provider.env[0] !== MISTRAL_API_KEY_ENV_VAR) {
        logger?.warn(
          `${LABEL}: not writing the \`env\` of provider ${quoteForLog(providerId)}: without an \`api\` Vibe uses its built-in provider, which reads ${MISTRAL_API_KEY_ENV_VAR}.`,
        );
      }
    } else {
      const entry = toVibeProvider({ id: providerId, provider });
      if (typeof entry.skip === "string") {
        logger?.warn(entry.skip);
        continue;
      }
      generated.providers.set(providerId, entry);
    }
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      if (model.id === "" || modelKey === "") {
        logger?.warn(
          `${LABEL}: skipping model ${quoteForLog(modelKey)} of provider ${quoteForLog(providerId)}: its key or id is empty.`,
        );
        continue;
      }
      generated.models.push({
        providerId,
        modelKey,
        entry: toVibeModel({ providerId, modelKey, model }),
      });
    }
  }
  return generated;
}

const comparableApiBase = (entry: VibeEntry): string | undefined =>
  typeof entry.api_base === "string" ? entry.api_base.replace(/\/+$/, "") : undefined;

/**
 * A generated provider over an existing one of the same name: the mapped
 * fields follow the source and every other field is kept, except that no field
 * that may authenticate is carried over to another endpoint.
 */
function mergeVibeProvider({
  existing,
  generated: entry,
  logger,
}: {
  existing: VibeEntry;
  generated: VibeEntry;
  logger?: Logger;
}): VibeEntry {
  // No `backend` means "generic", but Vibe offers its browser sign-in only for
  // a `mistral` entry without one.
  const generated =
    entry.backend === "generic" && !Object.hasOwn(existing, "backend")
      ? withoutKeys(entry, ["backend"])
      : entry;
  const label = `${LABEL}: provider ${quoteForLog(String(generated.name))}`;
  const kept = withoutKeys(existing, MAPPED_PROVIDER_FIELDS);
  if (comparableApiBase(existing) !== comparableApiBase(generated)) {
    const dropped = CREDENTIAL_FIELDS.filter((field) => Object.hasOwn(kept, field));
    if (dropped.length > 0) {
      logger?.warn(
        `${label} loses the ${formatFields(dropped)} set by hand, because its \`api_base\` changes and they may hold a credential for the old endpoint. Set them again if the new one needs them.`,
      );
    }
    return { ...generated, ...withoutKeys(kept, CREDENTIAL_FIELDS) };
  }
  const command = kept.credential_command;
  if (generated.api_key_env_var !== undefined && Array.isArray(command) && command.length > 0) {
    logger?.warn(
      `${label} keeps its \`credential_command\`, which Vibe uses instead of the generated \`api_key_env_var\`. Remove it to use the variable.`,
    );
  }
  return { ...generated, ...kept };
}

/** The `providers` list with the generated entries merged in by `name`. */
function mergeVibeProviders({
  existing,
  generated,
  logger,
}: {
  existing: readonly unknown[];
  generated: ReadonlyMap<string, VibeEntry>;
  logger?: Logger;
}): unknown[] {
  const merged = [...existing];
  const changed: string[] = [];
  for (const [name, entry] of generated) {
    // Vibe lets the last entry of a name win.
    const index = merged.findLastIndex((other) => isVibeProvider(other, name));
    const previous = merged[index];
    if (!isRecord(previous)) {
      merged.push(entry);
      continue;
    }
    const next = mergeVibeProvider({ existing: previous, generated: entry, logger });
    if (!isDeepStrictEqual({ ...previous }, next)) {
      changed.push(describeChange({ name, previous, next }));
    }
    merged[index] = next;
  }
  warnChangedEntries({ what: "provider(s)", changes: changed, logger });
  return merged;
}

/** An entry's name for the warning below, with the fields the write removes from it. */
function describeChange({
  name,
  previous,
  next,
}: {
  name: string;
  previous: VibeEntry;
  next: VibeEntry;
}): string {
  const removed = Object.keys(previous).filter((field) => !Object.hasOwn(next, field));
  return removed.length === 0
    ? quoteForLog(name)
    : `${quoteForLog(name)} (removing ${formatNames(removed)})`;
}

/** Warn about existing entries a write changes, so none changes silently. */
function warnChangedEntries({
  what,
  changes,
  logger,
}: {
  what: string;
  changes: readonly string[];
  logger?: Logger;
}): void {
  if (changes.length === 0) return;
  logger?.warn(
    `${LABEL}: updating ${what} in config.toml with the generated entries (fields Rulesync has no slot for are kept): ${changes.join(", ")}.`,
  );
}

/** `models` as alias and entry pairs: Vibe reads a list or a table keyed by alias. */
function listVibeModels(models: unknown): [alias: string | undefined, entry: unknown][] {
  return isRecord(models)
    ? Object.entries(models)
    : Array.isArray(models)
      ? models.map((entry: unknown) => [aliasOf(entry), entry])
      : [];
}

/**
 * The index of the entry a generated model is written over, or -1: the one
 * with its alias, else one whose alias is the bare model key. Import reads the
 * latter under that key, so without it an import followed by a generate would
 * list the model twice. An entry of another provider is another model, whatever
 * its alias: `openai/gpt-5` is also how OpenRouter names one.
 */
function findExistingModel({
  merged,
  item,
  generated,
}: {
  merged: readonly [alias: string | undefined, entry: unknown][];
  item: GeneratedModel;
  generated: readonly GeneratedModel[];
}): number {
  const { providerId, modelKey } = item;
  // Vibe lets the last entry of an alias win, so only that one counts.
  const exact = merged.findLastIndex(([alias]) => alias === item.entry.alias);
  const exactEntry = merged[exact]?.[1];
  if (
    exact !== -1 &&
    (!isRecord(exactEntry) || (exactEntry.provider ?? providerId) === providerId)
  ) {
    return exact;
  }
  // The bare key can be the alias generated for another model of the provider.
  if (generated.some((other) => other.providerId === providerId && other.entry.alias === modelKey))
    return -1;
  const bare = merged.findLastIndex(([alias]) => alias === modelKey);
  const bareEntry = merged[bare]?.[1];
  return isRecord(bareEntry) && bareEntry.provider === providerId ? bare : -1;
}

/**
 * `models` with the generated entries merged in by alias, in the form (list or
 * table) the file has, and the alias each generated model ended up with.
 */
function mergeVibeModels({
  existing,
  generated,
  logger,
}: {
  existing: unknown;
  generated: readonly GeneratedModel[];
  logger?: Logger;
}): { models: unknown; aliases: ReadonlyMap<GeneratedModel, string> } {
  const merged = listVibeModels(existing);
  const aliases = new Map<GeneratedModel, string>();
  const changed: string[] = [];
  for (const item of generated) {
    const index = findExistingModel({ merged, item, generated });
    const [existingAlias, previous] = merged[index] ?? [];
    const alias = existingAlias ?? toVibeAlias(item);
    if (index === -1 && merged.some(([other]) => other === alias)) {
      logger?.warn(
        `${LABEL}: skipping model ${quoteForLog(item.modelKey)} of provider ${quoteForLog(item.providerId)}: config.toml uses its alias ${quoteForLog(alias)} for a model of another provider. Give that entry another \`alias\`.`,
      );
      continue;
    }
    aliases.set(item, alias);
    const entry = { ...item.entry, alias };
    if (!isRecord(previous)) {
      if (index === -1) merged.push([alias, entry]);
      else merged[index] = [alias, entry];
      continue;
    }
    const next = { ...entry, ...withoutKeys(previous, MAPPED_MODEL_FIELDS) };
    if (!isDeepStrictEqual({ ...previous, alias }, next)) {
      changed.push(describeChange({ name: alias, previous, next }));
    }
    merged[index] = [alias, next];
  }
  warnChangedEntries({ what: "model(s)", changes: changed, logger });
  return {
    models: isRecord(existing) ? Object.fromEntries(merged) : merged.map(([, entry]) => entry),
    aliases,
  };
}

/**
 * The `active_model` for the source's default, or `undefined`, with a warning:
 * Vibe falls back to its own default on an alias it does not know. The built-in
 * models of the `mistral` provider go by their bare IDs, also when the source
 * replaces that provider.
 */
function toActiveModel({
  defaultValue,
  providers,
  generated,
  isMistralReplaced,
  aliases,
  logger,
}: {
  defaultValue: ModelsDefault;
  providers: Record<string, RulesyncModelProvider>;
  generated: ReturnType<typeof toVibeEntries>;
  isMistralReplaced: boolean;
  aliases: ReadonlyMap<GeneratedModel, string>;
  logger?: Logger;
}): string | undefined {
  const { provider, model } = defaultValue;
  const candidates = [...aliases].filter(([{ providerId }]) => providerId === provider);
  const found =
    candidates.find(([{ modelKey }]) => modelKey === model) ??
    candidates.find(([{ entry }]) => entry.name === model);
  if (found !== undefined) return found[1];
  // Not for a declared provider that was skipped: its models would go to another
  // endpoint than the source says. Nor for a declared model that was skipped.
  const declared = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  const isBuiltIn =
    provider === MISTRAL_PROVIDER_ID &&
    (declared === undefined || isBuiltInProvider(provider, declared));
  if (isBuiltIn && isMistralReplaced) {
    logger?.warn(
      `${LABEL}: not writing the default model ${quoteForLog(`${provider}/${model}`)}: ${MISTRAL_REPLACED_REASON}`,
    );
    return undefined;
  }
  const isUsable =
    declared === undefined ||
    ((generated.providers.has(provider) || isBuiltIn) &&
      !Object.hasOwn(declared.models ?? {}, model));
  if (provider === MISTRAL_PROVIDER_ID && isUsable) {
    return resolveDefaultModelId({ defaultValue, providers });
  }
  logger?.warn(
    `${LABEL}: not writing the default model: ${quoteForLog(`${provider}/${model}`)} is neither a model Rulesync writes for Vibe nor one of Vibe's built-in \`${MISTRAL_PROVIDER_ID}\` provider, and Vibe falls back to its own default on an \`active_model\` it does not know.`,
  );
  return undefined;
}

/** The `npm` package of a `[[providers]]` entry, or `undefined` when Rulesync maps none. */
function npmOfVibeProvider(entry: VibeEntry): string | undefined {
  const backend = entry.backend ?? "generic";
  if (backend === "mistral") return MISTRAL_NPM;
  if (backend !== "generic") return undefined;
  const apiStyle = entry.api_style ?? "openai";
  if (apiStyle === "openai") return OPENAI_COMPATIBLE_NPM;
  return apiStyle === "openai-responses" ? OPENAI_NPM : undefined;
}

function fromVibeProvider({
  name,
  entry,
  logger,
}: {
  name: string;
  entry: VibeEntry;
  logger?: Logger;
}): RulesyncModelProvider | undefined {
  const label = `${LABEL}: provider ${quoteForLog(name)}`;
  const api = nonEmptyString(entry.api_base);
  const npm = npmOfVibeProvider(entry);
  if (api === undefined || npm === undefined) {
    logger?.warn(
      `${label} is not imported: Rulesync reads a provider with an \`api_base\` and the \`api_style\` "openai" or "openai-responses", or the "mistral" \`backend\`. Generate leaves it in the file.`,
    );
    return undefined;
  }
  if (
    !isImportableBaseUrl({
      label: LABEL,
      providerId: name,
      field: "api_base",
      baseUrl: api,
      logger,
    })
  ) {
    return undefined;
  }
  if (VARIABLE_REFERENCE_PATTERN.test(api)) {
    logger?.warn(
      `${label} is not imported: its \`api_base\` holds a variable reference, which Vibe reads as plain text but other tools may expand. Generate leaves it in the file.`,
    );
    return undefined;
  }
  const envKey = nonEmptyString(entry.api_key_env_var);
  const isEnvKey = envKey !== undefined && ENV_VAR_NAME_PATTERN.test(envKey);
  const unmapped = Object.keys(withoutKeys(entry, MAPPED_PROVIDER_FIELDS));
  if (envKey !== undefined && !isEnvKey) unmapped.unshift("api_key_env_var");
  if (unmapped.length > 0) {
    logger?.warn(
      `${label}: not importing ${formatNames(unmapped)}, which .rulesync/models.jsonc has no slot for (an \`api_key_env_var\` is imported only when it is a variable name).`,
    );
  }
  return { api, ...(isEnvKey && { env: [envKey] }), npm };
}

function fromVibeModel(entry: VibeEntry & { name: string }): RulesyncModel {
  const name = nonEmptyString(entry.display_name);
  const limit = {
    ...(isPositiveInteger(entry.max_context_length) && { context: entry.max_context_length }),
    ...(isPositiveInteger(entry.max_output_tokens) && { output: entry.max_output_tokens }),
  };
  const cost = {
    ...(isPrice(entry.input_price) && { input: entry.input_price }),
    ...(isPrice(entry.output_price) && { output: entry.output_price }),
    ...(isPrice(entry.cached_input_price) && { cache_read: entry.cached_input_price }),
  };
  return {
    id: entry.name,
    ...(name !== undefined && { name }),
    ...(Object.keys(limit).length > 0 && { limit }),
    ...(typeof entry.supports_images === "boolean" && {
      modalities: { input: entry.supports_images ? ["text", "image"] : ["text"] },
    }),
    ...(Object.keys(cost).length > 0 && { cost }),
  };
}

type ImportedVibeModels = {
  providers: Record<string, RulesyncModelProvider>;
  default?: ModelsDefault;
};

/** Add the `models` entries to their providers; returns the default each alias stands for. */
function importVibeModels({
  models,
  providers,
  logger,
}: {
  models: unknown;
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): Map<string, ModelsDefault> {
  const imported = new Map<string, ModelsDefault>();
  const skipped: string[] = [];
  const unmapped = new Set<string>();
  // Keyed by alias, as Vibe reads them: the last entry of an alias wins.
  const entries = [...new Map(listVibeModels(models))].flatMap(([alias, entry]) => {
    // An entry without `name` and `provider` only adjusts a model defined elsewhere.
    if (alias === undefined || !isRecord(entry)) return [];
    const name = nonEmptyString(entry.name);
    const provider = nonEmptyString(entry.provider);
    if (name === undefined || provider === undefined) return [];
    const prefix = toVibeAlias({ providerId: provider, modelKey: "" });
    const isPrefixed = alias.startsWith(prefix) && alias !== prefix;
    return [
      {
        alias,
        provider,
        isPrefixed,
        modelKey: isPrefixed ? alias.slice(prefix.length) : alias,
        entry: { ...entry, name },
      },
    ];
  });
  // Aliases in Rulesync's own form first, so that they keep their model keys.
  for (const { alias, provider, modelKey, entry } of entries.toSorted(
    (a, b) => Number(b.isPrefixed) - Number(a.isPrefixed),
  )) {
    const target = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    const declared = target?.models ?? {};
    if (!target || isPrototypePollutionKey(modelKey) || Object.hasOwn(declared, modelKey)) {
      skipped.push(alias);
      continue;
    }
    target.models = { ...declared, [modelKey]: fromVibeModel(entry) };
    imported.set(alias, { provider, model: modelKey });
    for (const field of Object.keys(withoutKeys(entry, MAPPED_MODEL_FIELDS))) unmapped.add(field);
  }
  if (skipped.length > 0) {
    logger?.warn(
      `${LABEL}: not importing the model(s) ${formatNames(skipped)}: the file declares no provider for them that is imported, or that provider already has a model of that key. Generate leaves them in the file.`,
    );
  }
  if (unmapped.size > 0) {
    logger?.warn(
      `${LABEL}: not importing the model fields ${formatNames([...unmapped])}, which .rulesync/models.jsonc has no slot for. Generate leaves them in the file.`,
    );
  }
  return imported;
}

/** The default `active_model` stands for, or `undefined`, with a warning. */
function fromActiveModel({
  config,
  isMistralUsable,
  imported,
  logger,
}: {
  config: Record<string, unknown>;
  /** Whether `mistral` is the built-in provider or an imported one. */
  isMistralUsable: boolean;
  imported: ReadonlyMap<string, ModelsDefault>;
  logger?: Logger;
}): ModelsDefault | undefined {
  const active = nonEmptyString(config.active_model);
  if (active === undefined) return undefined;
  const isDefined = listVibeModels(config.models).some(
    ([alias, entry]) => alias === active && isRecord(entry) && nonEmptyString(entry.provider),
  );
  // An alias the file does not define is a built-in model's, whose provider is
  // `mistral`. One with a "/" looks like a model of another config file. When the
  // file points `mistral` elsewhere and that entry was not imported, the default
  // would send the prompts and the key to the official endpoint instead.
  const candidate =
    imported.get(active) ??
    (isDefined || !isMistralUsable || active.includes("/")
      ? undefined
      : { provider: MISTRAL_PROVIDER_ID, model: active });
  if (candidate !== undefined && v.safeParse(ModelsDefaultSchema, candidate).success) {
    return candidate;
  }
  logger?.warn(
    `${LABEL}: not importing the \`active_model\` ${quoteForLog(active)}: it does not stand for an imported model, or .rulesync/models.jsonc cannot name it.`,
  );
  return undefined;
}

function fromVibeConfig({
  config,
  logger,
}: {
  config: Record<string, unknown>;
  logger?: Logger;
}): ImportedVibeModels {
  const providers: Record<string, RulesyncModelProvider> = {};
  const entries = new Map<string, VibeEntry>();
  for (const entry of Array.isArray(config.providers) ? config.providers : []) {
    if (!isRecord(entry)) continue;
    const name = nonEmptyString(entry.name);
    if (name !== undefined && !isPrototypePollutionKey(name)) entries.set(name, entry);
  }
  for (const [name, entry] of entries) {
    const provider = fromVibeProvider({ name, entry, logger });
    if (provider) providers[name] = provider;
  }
  // The built-in provider is used without being declared, unless the file replaces it.
  const isMistralBuiltIn = !entries.has(MISTRAL_PROVIDER_ID);
  if (isMistralBuiltIn) providers[MISTRAL_PROVIDER_ID] = { npm: MISTRAL_NPM };
  const imported = importVibeModels({ models: config.models, providers, logger });
  if (isMistralBuiltIn && providers[MISTRAL_PROVIDER_ID]?.models === undefined) {
    delete providers[MISTRAL_PROVIDER_ID];
  }
  const isMistralUsable = isMistralBuiltIn || Object.hasOwn(providers, MISTRAL_PROVIDER_ID);
  const defaultValue = fromActiveModel({ config, isMistralUsable, imported, logger });
  return { providers, ...(defaultValue !== undefined && { default: defaultValue }) };
}

/**
 * The models keys of `~/.vibe/config.d/*.toml` and, above them, `config.toml`,
 * merged as Vibe merges them: providers by `name` (the later entry replaces the
 * earlier), models by alias field by field, and the last `active_model`.
 */
function mergeVibeConfigLayers(layers: readonly Record<string, unknown>[]): VibeEntry {
  const providers = layers.flatMap(({ providers: list }) => (Array.isArray(list) ? list : []));
  const models = new Map<string, VibeEntry>();
  for (const [alias, entry] of layers.flatMap((layer) => listVibeModels(layer.models))) {
    if (alias === undefined || isPrototypePollutionKey(alias) || !isRecord(entry)) continue;
    models.set(alias, { ...models.get(alias), ...entry });
  }
  const active = layers.findLast((layer) => Object.hasOwn(layer, "active_model"))?.active_model;
  return { providers, models: Object.fromEntries(models), active_model: active };
}

/** Warn that Vibe also reads models settings from the user config's fragments. */
function warnOnVibeModelsFragments({
  fragments,
  consequence,
  logger,
}: {
  fragments: VibeConfigFragment[];
  consequence: string;
  logger?: Logger;
}): void {
  const described = describeVibeConfigFragmentsSettingKeys({ fragments, keys: VIBE_MODELS_KEYS });
  if (described.length === 0) return;
  logger?.warn(
    `Vibe config fragments in ${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH} set models keys: ${described.join(", ")}. ${consequence}`,
  );
}

/**
 * Models generator for **Mistral Vibe Code**. It writes `[[providers]]` and
 * `[[models]]` entries into the project or user `config.toml` and, when the
 * source declares a default, `active_model`. The file carries every other Vibe
 * setting, so it is never deleted.
 */
export class VibeModels extends ToolModels {
  private readonly config: Record<string, unknown>;
  private readonly logger: Logger | undefined;
  private imported: ImportedVibeModels | undefined;

  constructor(
    params: ConstructorParameters<typeof ToolModels>[0] & {
      fragments?: readonly VibeConfigFragment[];
      logger?: Logger;
    },
  ) {
    super(params);
    this.logger = params.logger;
    const config = parseSharedConfigFile({
      fileKey: VIBE_CONFIG_SHARED_FILE_KEY,
      fileContent: this.fileContent ?? "",
      filePath: this.getRelativePathFromCwd(),
    });
    this.config = params.fragments?.length
      ? mergeVibeConfigLayers([...params.fragments.map((fragment) => fragment.config), config])
      : config;
  }

  override isDeletable(): boolean {
    return false;
  }

  /** Without a provider or a default to write, never create an empty config file. */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return {
      relativeDirPath: ".vibe",
      relativeFilePath: "config.toml",
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<VibeModels> {
    const paths = this.getSettablePaths({ global });
    const fileContent = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    const fragments = global ? await readVibeConfigFragments({ outputRoot }) : [];
    warnOnVibeModelsFragments({
      fragments,
      consequence:
        "They are imported, merged as Vibe merges them. A later global generate writes them into ~/.vibe/config.toml, whose values win over the fragments', so edit them in rulesync from then on, or remove them from the fragment.",
      logger,
    });
    return new VibeModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? "",
      validate,
      global,
      fragments,
      logger,
    });
  }

  static async fromRulesyncModels({
    outputRoot = process.cwd(),
    rulesyncModels,
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromRulesyncModelsParams): Promise<VibeModels> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const config = parseSharedConfigFile({
      fileKey: VIBE_CONFIG_SHARED_FILE_KEY,
      fileContent: existingContent,
      filePath,
    });
    const { providers: existingProviders = [], models: existingModels = [] } = config;
    if (!Array.isArray(existingProviders)) {
      throw new Error(
        `Vibe config at ${filePath}: \`providers\` is not an array. Fix it, then generate again.`,
      );
    }
    if (!Array.isArray(existingModels) && !isRecord(existingModels)) {
      throw new Error(
        `Vibe config at ${filePath}: \`models\` is neither an array nor a table. Fix it, then generate again.`,
      );
    }
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "vibe",
    });
    const fragments = global ? await readVibeConfigFragmentsForWarning({ outputRoot, logger }) : [];
    const isMistralReplaced = replacesBuiltInProvider([
      ...fragments.map((fragment) => fragment.config),
      config,
    ]);
    const generated = toVibeEntries({ providers, isMistralReplaced, logger });
    const { models, aliases } = mergeVibeModels({
      existing: existingModels,
      generated: generated.models,
      logger,
    });
    const activeModel =
      defaultValue &&
      toActiveModel({ defaultValue, providers, generated, isMistralReplaced, aliases, logger });
    const patch = {
      ...(generated.providers.size > 0 && {
        providers: mergeVibeProviders({
          existing: existingProviders,
          generated: generated.providers,
          logger,
        }),
      }),
      ...(generated.models.length > 0 && { models }),
      ...(activeModel !== undefined && { active_model: activeModel }),
    };
    if (global) {
      warnOnVibeModelsFragments({
        fragments,
        consequence:
          "They still apply below what rulesync writes into ~/.vibe/config.toml: a provider there replaces the fragments' provider of the same name whole, and a model there is merged over the fragments' model of the same alias.",
        logger,
      });
    }
    return new VibeModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent:
        Object.keys(patch).length === 0
          ? existingContent
          : applySharedConfigPatch({
              fileKey: VIBE_CONFIG_SHARED_FILE_KEY,
              feature: "models",
              existingContent,
              patch,
              filePath,
              logger,
            }),
      validate,
      global,
      logger,
    });
  }

  hasModelsContent(): boolean {
    const { providers, default: defaultValue } = this.readModels();
    return Object.keys(providers).length > 0 || defaultValue !== undefined;
  }

  /** Read once, so that import reports each warning once. */
  private readModels(): ImportedVibeModels {
    this.imported ??= fromVibeConfig({ config: this.config, logger: this.logger });
    return this.imported;
  }

  toRulesyncModels(): RulesyncModels {
    return this.toRulesyncModelsDefault({ json: this.readModels() });
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolModelsForDeletionParams): VibeModels {
    return new VibeModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
