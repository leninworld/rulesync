import { isDeepStrictEqual } from "node:util";

import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { structuredValuesEquivalent } from "../../utils/content-equivalence.js";
import { matchesGlob } from "../../utils/glob.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import { keepLastMatchOrder } from "./last-match-import-order.js";
import {
  asPatternRules,
  canonicalCategoryScope,
  existingToolBlockPermission,
  NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS,
  PERMISSION_OVERRIDE_KEY_ALIASES,
  type PermissionCategoryScope,
} from "./rulesync-permissions.js";
import { isStricterAction } from "./single-action-collapse.js";

/**
 * Merge an imported canonical document into the one already on disk, so
 * importing from a second tool does not discard what the first contributed.
 *
 * The rule mirrors {@link RulesyncPermissions.forTarget}: categories merge
 * **per category**. A category the import carries replaces the existing
 * category (the imported tool is authoritative for what it maps), or, with
 * a `baseline`, takes the changes made in the tool (see below); a category
 * it does not carry is kept. An imported category with no rules
 * never replaces an existing one, because an empty category reads as
 * "Rulesync manages this category and it has no rules" and would make the
 * next `generate` delete rules another tool's import produced.
 *
 * The importing tool's own override block (`toolTarget`, resolved through
 * `PERMISSION_OVERRIDE_KEY_ALIASES`) is replaced wholesale, and removed when
 * the import does not produce one: only that tool's import ever writes it, so
 * a setting removed from the tool's own config has to disappear here too.
 * Every other top-level key — `$schema` included — is kept unless the import
 * names it, in which case the imported value replaces it. No importer emits
 * another tool's override block, so those blocks are never touched here.
 *
 * The one exception to the per-category rule is a category that block
 * shaped (`{toolname}.permission`): generate overlaid the block on the
 * shared categories for that tool alone, so the rules it gave come back as
 * the tool's own and go back into the block rather than replacing the
 * shared category every other tool reads. `categoryScope` names the block
 * keys an imported category can carry (see {@link routeImportedPermission}),
 * and an import that would still loosen a shared `deny` or `ask` is
 * reported.
 *
 * `baseline` is what the import reads back from a generate of the existing
 * document, computed in memory: `full` from the document as it is (and
 * `fullBlock` its `permission` in the tool's own block), `shared` from the
 * document without the tool's `permission` block. An import equal
 * to `full` changed nothing in the tool, so the document is kept as it is;
 * otherwise a category is compared with `shared`, so that what the tool's
 * format cannot carry is not mistaken for a change the user made there.
 * `addedRestrictions` are the rules the import added to the shared block
 * itself (see `ToolPermissions.getAddedRestrictions`): on a pattern the
 * document has a stricter rule for, the document's rule is kept, and a
 * category of nothing but added rules keeps the document's other patterns.
 * `lastMatchKeyOrder` is given for a tool whose file decides by its order
 * (see `ToolPermissions.getLastMatchKeyOrder`): an import then changed
 * nothing only when the order is the same too, and a rule the file overrides
 * with a later catch-all stays overridden (see `keepLastMatchOrder`).
 *
 * A target listed in {@link IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS}
 * reads an override block another target also reads from a *different* file
 * (Qoder CN shares the `qoder` block but keeps its user settings in
 * `~/.qoder-cn/`). Its import leaves that block untouched — present or
 * absent — and imports only the canonical rules, so it never puts its values
 * into the other target's output. The override keys it skipped, and the
 * categories the block scoped (which it imports into neither block), are
 * reported with a warning.
 */
export function mergeImportedJson({
  existing,
  imported,
  toolTarget,
  categoryScope = canonicalCategoryScope,
  keptBlock,
  baseline,
  addedRestrictions = {},
  lastMatchKeyOrder,
  logger,
}: {
  existing: Record<string, unknown>;
  imported: Record<string, unknown>;
  toolTarget: ToolTarget;
  /**
   * How the importing tool's own block names an imported category (the
   * translator's `importedCategoryScope`). Without it every block key is
   * taken to be the canonical category name.
   */
  categoryScope?: (category: string) => PermissionCategoryScope;
  /**
   * The values of the tool's own block the tool's files gave no reading of
   * (the translator's `getOverrideValuesNotRead`), given the existing block:
   * they are kept rather than dropped with the rest of the block.
   */
  keptBlock?: KeptBlock;
  baseline?: PermissionsImportBaseline | undefined;
  addedRestrictions?: Record<string, Record<string, PermissionAction>>;
  lastMatchKeyOrder?: readonly string[] | undefined;
  logger?: Logger;
}): Record<string, unknown> {
  const ownOverrideKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
  const unchanged = unchangedLastMatchDocument({
    existing,
    imported,
    blockKey: ownOverrideKey,
    baseline,
    categoryScope,
    ordered: lastMatchKeyOrder !== undefined,
  });
  if (unchanged !== undefined) return unchanged;
  const skipsSharedBlock = IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS.has(toolTarget);
  const blockPermission = existingToolBlockPermission({ existing, ownOverrideKey });
  const merged: Record<string, unknown> = { ...existing };
  if (!skipsSharedBlock) {
    delete merged[ownOverrideKey];
  }
  const warnings: string[] = [];
  let scopedImported: Record<string, unknown> = {};
  const importedJson = {
    ...imported,
    permission: withStricterExistingRules({
      permission: imported.permission,
      existingShared: existing.permission,
      added: addedRestrictions,
    }),
  };
  for (const [key, value] of Object.entries(importedJson)) {
    const current = merged[key];
    if (key === "permission") {
      const { shared, scoped } = isSameAsBaseline({ permission: value, baseline, categoryScope })
        ? { shared: {}, scoped: blockPermission }
        : routeImportedPermission({
            permission: value,
            existingShared: isRecord(current) ? current : {},
            blockPermission,
            importedBlock: imported[ownOverrideKey],
            categoryScope,
            baseline: isRecord(baseline?.shared) ? baseline.shared : undefined,
            context: { toolTarget, blockKey: ownOverrideKey, skipsSharedBlock, warnings },
          });
      scopedImported = scoped;
      merged[key] = mergePermissionCategories({ existing: current, imported: shared });
    } else if (skipsSharedBlock && key === ownOverrideKey) {
      warnSkippedSharedOverrideKeys({
        block: value,
        blockKey: ownOverrideKey,
        toolTarget,
        logger,
      });
    } else if (key === ownOverrideKey) {
      merged[key] = withSharedRestrictions({
        block: value,
        existingShared: existing.permission,
        // What the import wrote itself, before the document's patterns were
        // filled in around its added rules.
        importedShared: imported.permission,
        baselineShared: baseline?.shared,
        categoryScope,
      });
    } else {
      merged[key] = value;
    }
  }
  if (Object.keys(scopedImported).length > 0) {
    if (skipsSharedBlock) {
      warnSkippedScopedCategories({
        categories: scopedImported,
        blockPermission,
        blockKey: ownOverrideKey,
        toolTarget,
        logger,
      });
    } else {
      merged[ownOverrideKey] = withScopedPermission({
        block: merged[ownOverrideKey],
        categories: scopedImported,
      });
    }
  }
  if (!skipsSharedBlock) {
    // Fails the import for a block it cannot keep (an unknown sandbox key).
    keepUnreadBlockValues({ merged, existing, blockKey: ownOverrideKey, keptBlock });
  }
  for (const warning of warnings) warnWithFallback(logger, warning);
  return keepLastMatchOrder({
    document: merged,
    existing,
    importedPermission: imported.permission,
    baseline,
    blockKey: ownOverrideKey,
    nativeKeys: lastMatchKeyOrder,
    categoryScope,
    toolTarget,
    logger,
  });
}

/**
 * The merged document without the keys the import wrote into the tool's
 * block with the value a generate of the merged shared rules alone reads
 * back there (`readBack`, the read-back of the document without the
 * tool's `permission` block): such a key (the shared `external_directory`
 * OpenCode reads back as its own key, DeepCode's `apply_patch` derived from
 * `edit`) is the shared rule seen through the tool, and keeping it would
 * freeze that rule in the block. The read-back is of the document *after*
 * the import, so a key whose source the import changed (DeepCode's
 * `apply_patch` when `edit` was loosened) differs from it and stays. A key
 * the existing document's block held stays too. A block left empty is
 * removed.
 */
export function withoutReadBackBlockKeys({
  document,
  existing,
  readBack,
  toolTarget,
}: {
  document: Record<string, unknown>;
  existing: Record<string, unknown>;
  readBack: Record<string, unknown>;
  toolTarget: ToolTarget;
}): Record<string, unknown> {
  const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
  const block = document[blockKey];
  const readBackBlock = readBack[blockKey];
  if (
    IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS.has(toolTarget) ||
    !isRecord(block) ||
    !isRecord(block.permission) ||
    !isRecord(readBackBlock) ||
    !isRecord(readBackBlock.permission)
  ) {
    return document;
  }
  const existingBlock = existingToolBlockPermission({ existing, ownOverrideKey: blockKey });
  const readBackPermission = readBackBlock.permission;
  const permission = Object.fromEntries(
    Object.entries(block.permission).filter(
      ([key, value]) =>
        Object.hasOwn(existingBlock, key) ||
        !Object.hasOwn(readBackPermission, key) ||
        !isDeepStrictEqual(value, readBackPermission[key]),
    ),
  );
  const { permission: _readBack, ...rest } = block;
  const kept = Object.keys(permission).length > 0 ? { ...rest, permission } : rest;
  const { [blockKey]: _block, ...others } = document;
  return Object.keys(kept).length > 0 ? { ...document, [blockKey]: kept } : others;
}

/**
 * Put back each `deny` and `ask` the tool's files have (`imported`, the
 * imported document) that a generate of the merged document would no
 * longer give the tool (`readBack`, the read-back of that document) and
 * that the document does not carry itself: a rule generate derived from
 * another one the import changed, such as the `*` restriction OpenCode
 * restates into `bash`, which a loosened `*` no longer restates. It goes to
 * the tool's block key for the category if the block has one, else to the
 * shared category, with a warning naming it. A block key the import wrote
 * itself is the tool's own value and is left alone (Amp's own rules leave
 * out, on purpose, the restriction its entry enforces).
 */
export function keepToolRestrictions({
  document,
  imported,
  readBack,
  readBackScope,
  toolTarget,
  categoryScope = canonicalCategoryScope,
  logger,
}: {
  document: Record<string, unknown>;
  imported: unknown;
  readBack: Record<string, unknown>;
  /** How the file read back names its categories, where that depends on the file. */
  readBackScope?: ((category: string) => PermissionCategoryScope) | undefined;
  toolTarget: ToolTarget;
  categoryScope?: (category: string) => PermissionCategoryScope;
  logger?: Logger;
}): Record<string, unknown> {
  const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
  if (!isRecord(imported) || !isRecord(imported.permission)) {
    return document;
  }
  const importedBlockPermission = blockPermissionOf({ json: imported, blockKey });
  const readBackPermission = isRecord(readBack.permission) ? readBack.permission : {};
  const result: Record<string, unknown> = { ...document };
  const shared: Record<string, unknown> = isRecord(document.permission)
    ? { ...document.permission }
    : {};
  const blockPermission = { ...blockPermissionOf({ json: document, blockKey }) };
  const kept: string[] = [];
  for (const [category, value] of Object.entries(imported.permission)) {
    const rules = asPatternRules(value);
    const key = categoryScope(category).overrideKey;
    if (rules === undefined || Object.hasOwn(importedBlockPermission, key)) continue;
    const inBlock = asPatternRules(blockPermission[key]) !== undefined;
    // An alias keeps restrictions on unscoped categories but never writes the shared block.
    if (inBlock && IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS.has(toolTarget)) continue;
    const targetKey = inBlock ? key : category;
    const label = inBlock ? `${blockKey}.permission.${key}` : category;
    const patterns = putBackRestrictions({
      rules,
      // Rules read from another key of the tool say nothing about this one.
      readBackRules:
        (readBackScope === undefined || readBackScope(category).overrideKey === key
          ? asPatternRules(readBackPermission[category])
          : undefined) ?? {},
      target: inBlock ? blockPermission : shared,
      targetKey,
    });
    kept.push(...patterns.map((pattern) => `${label} ${JSON.stringify(pattern)}`));
  }
  if (kept.length === 0) {
    return document;
  }
  result.permission = shared;
  if (Object.keys(blockPermission).length > 0) {
    result[blockKey] = {
      ...(document[blockKey] as Record<string, unknown>),
      permission: blockPermission,
    };
  }
  warnWithFallback(
    logger,
    `Import from ${toolTarget}: kept ${kept.join(", ")}, restrictions the tool's files have that a generate of the merged .rulesync/permissions.jsonc would no longer give it, since the import changed the rule generate derived them from.`,
  );
  return result;
}

/**
 * `json` without `toolTarget`'s own `permission` block: the document a
 * generate of the shared rules alone, for that tool, starts from (see the
 * `baseline` of {@link mergeImportedJson}). A block that holds no categories
 * (Vibe's) is kept, since it shapes the shared ones.
 */
export function withoutToolScopedPermission({
  json,
  toolTarget,
}: {
  json: Record<string, unknown>;
  toolTarget: ToolTarget;
}): Record<string, unknown> {
  const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
  const block = json[blockKey];
  if (
    NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS.has(blockKey as ToolTarget) ||
    !isRecord(block) ||
    !Object.hasOwn(block, "permission")
  ) {
    return json;
  }
  const { permission: _permission, ...rest } = block;
  return { ...json, [blockKey]: rest };
}

/**
 * Targets whose import never writes the override block they share with
 * another target (through `PERMISSION_OVERRIDE_KEY_ALIASES`), because the two
 * read that block from different files. `qodercn` shares the `qoder` block, but
 * in global mode it imports `~/.qoder-cn/` while `qoder` imports `~/.qoder/`:
 * writing Qoder CN values there would make the next `qoder` generate apply
 * them to Qoder too, possibly loosening its settings.
 */
const IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS: ReadonlySet<ToolTarget> = new Set<ToolTarget>([
  "qodercn",
  // Same for `rovo`: it shares the `rovodev` block but imports `~/.rovo/`.
  "rovo",
]);

/** The values of the tool's block to keep; see `ToolPermissions.getOverrideValuesNotRead`. */
export type KeptBlock = (blocks: {
  existing: Record<string, unknown>;
  existingBlock: Record<string, unknown>;
  importedBlock: Record<string, unknown>;
}) => Record<string, unknown>;

/**
 * What an import of the tool reads back from a generate of the existing
 * document; see {@link mergeImportedJson}.
 */
export type PermissionsImportBaseline = {
  full: unknown;
  fullBlock?: unknown;
  /** How the file behind `full` names its categories, where that depends on the file. */
  fullScope?: ((category: string) => PermissionCategoryScope) | undefined;
  shared: unknown;
};

/**
 * Whether the imported categories are those of the baseline, whatever their
 * order, each from the same key of the tool's file: the same rules read from
 * another key are a change (MiMo Code's `agent` is read from `task` where the
 * file has no `actor`).
 */
function isSameAsBaseline({
  permission,
  baseline,
  categoryScope,
}: {
  permission: unknown;
  baseline: PermissionsImportBaseline | undefined;
  categoryScope: (category: string) => PermissionCategoryScope;
}): boolean {
  if (baseline === undefined || !isDeepStrictEqual(permission, baseline.full)) return false;
  const { fullScope } = baseline;
  return (
    fullScope === undefined ||
    !isRecord(permission) ||
    Object.keys(permission).every(
      (category) => fullScope(category).overrideKey === categoryScope(category).overrideKey,
    )
  );
}

/**
 * The merged document when a tool that applies the last matching rule
 * (`ordered`) changed no permission rule, shared or in its own block, else
 * `undefined`: the existing document with everything else the import carries.
 * The imported rules hold the restrictions generate restated into other keys,
 * which would otherwise go into the block as the tool's own.
 */
function unchangedLastMatchDocument({
  existing,
  imported,
  blockKey,
  baseline,
  categoryScope,
  ordered,
}: {
  existing: Record<string, unknown>;
  imported: Record<string, unknown>;
  blockKey: string;
  baseline: PermissionsImportBaseline | undefined;
  categoryScope: (category: string) => PermissionCategoryScope;
  ordered: boolean;
}): Record<string, unknown> | undefined {
  if (
    !ordered ||
    baseline === undefined ||
    !isSameAsBaseline({ permission: imported.permission, baseline, categoryScope }) ||
    !structuredValuesEquivalent({
      expected: [imported.permission, blockPermissionOf({ json: imported, blockKey })],
      existing: [baseline.full, baseline.fullBlock ?? {}],
      orderedKeyPaths: [[]],
    })
  ) {
    return undefined;
  }
  const { permission: _permission, [blockKey]: importedBlock, ...rest } = imported;
  const { [blockKey]: existingBlock, ...others } = existing;
  const { permission: _blockPermission, ...block } = isRecord(importedBlock) ? importedBlock : {};
  if (isRecord(existingBlock) && Object.hasOwn(existingBlock, "permission")) {
    block.permission = existingBlock.permission;
  }
  return { ...others, ...rest, ...(Object.keys(block).length > 0 && { [blockKey]: block }) };
}

/** Report the override keys a shared-block import did not bring in. */
function warnSkippedSharedOverrideKeys({
  block,
  blockKey,
  toolTarget,
  logger,
}: {
  block: unknown;
  blockKey: string;
  toolTarget: ToolTarget;
  logger?: Logger;
}): void {
  if (!isRecord(block) || Object.keys(block).length === 0) {
    return;
  }
  const keys = Object.keys(block).map((key) => `${blockKey}.${key}`);
  warnWithFallback(
    logger,
    `Importing ${toolTarget} did not import ${keys.join(", ")}: the "${blockKey}" block is shared with the ${blockKey} target, which reads its own settings file, so ${toolTarget}'s values are not written there. Add them under "${blockKey}" by hand if you want them for both targets.`,
  );
}

/** Whether `block` holds a category the import repeats there; see `isRepeatedInBlock`. */
function isRepeatedIn({
  block,
  scope,
}: {
  block: Record<string, unknown>;
  scope: PermissionCategoryScope;
}): boolean {
  return scope.isRepeatedInBlock === true && Object.hasOwn(block, scope.overrideKey);
}

type RouteContext = {
  toolTarget: ToolTarget;
  blockKey: string;
  skipsSharedBlock: boolean;
  /** Collects the warnings: they say what was imported, so they wait until the merge holds. */
  warnings: string[];
};

/**
 * Split an imported `permission` block between the shared block and the
 * importing tool's own block (`blockPermission` is that block as the existing
 * document has it):
 *
 * - A category whose {@link PermissionCategoryScope.overrideKey} the block
 *   scopes is the tool's own value and goes back under that key whole.
 * - A category a scoped block key folds into is split by pattern (see
 *   {@link splitFoldedRules}).
 * - A category the import itself put in the tool's block (Amp does) keeps
 *   that value there, and its shared value goes to the shared block.
 * - Any other category goes to the shared block, unless it is looser there
 *   (see {@link loosenedRules}) while the tool has a block: generate shaped
 *   the tool's files with that block, and a block key can come back under
 *   another category's name in ways no mapping lists, so the looser value
 *   is the tool's own as far as rulesync can tell. The shared category is
 *   then kept, and the imported value goes to the block, with a warning. A
 *   tool with no block loosens the shared category, as the import of a
 *   category always did, with a warning.
 */
function routeImportedPermission({
  permission,
  existingShared,
  blockPermission,
  importedBlock,
  categoryScope,
  baseline,
  context,
}: {
  permission: unknown;
  existingShared: Record<string, unknown>;
  blockPermission: Record<string, unknown>;
  importedBlock: unknown;
  categoryScope: (category: string) => PermissionCategoryScope;
  baseline: Record<string, unknown> | undefined;
  context: RouteContext;
}): { shared: unknown; scoped: Record<string, unknown> } {
  if (!isRecord(permission)) {
    return { shared: permission, scoped: {} };
  }
  const shared: Record<string, unknown> = {};
  const scoped: Record<string, unknown> = {};
  const importedBlockPermission =
    isRecord(importedBlock) && isRecord(importedBlock.permission) ? importedBlock.permission : {};
  const sharedScopes = new Map<string, PermissionCategoryScope>();
  for (const [category, rules] of Object.entries(permission)) {
    const scope = categoryScope(category);
    if (
      Object.hasOwn(importedBlockPermission, scope.overrideKey) &&
      !isRepeatedIn({ block: blockPermission, scope })
    ) {
      shared[category] = rules;
      sharedScopes.set(category, scope);
      continue;
    }
    if (Object.hasOwn(blockPermission, scope.overrideKey)) {
      addScopedRules({ scoped, key: scope.overrideKey, rules });
      continue;
    }
    // A key the import wrote into the block itself was read apart, not folded.
    const owners = scope.foldedKeys.filter(
      (key) =>
        Object.hasOwn(blockPermission, key) &&
        !Object.hasOwn(importedBlockPermission, key) &&
        asPatternRules(blockPermission[key]) !== undefined,
    );
    if (owners.length > 0 && isRecord(rules)) {
      const sharedRules = splitFoldedRules({
        rules,
        owners,
        blockPermission,
        existingRules: existingShared[category],
        scoped,
      });
      // Every rule was the block's: an empty category would state that the
      // shared block manages it with no rules, which a generate applies to
      // every other tool.
      if (Object.keys(sharedRules).length === 0) {
        continue;
      }
      shared[category] = sharedRules;
    } else {
      shared[category] = rules;
    }
    sharedScopes.set(category, scope);
  }

  // A key the import writes into the block itself (a tool-only category) is
  // no sign the user shaped the tool's files through the block.
  const hasBlock = Object.keys(blockPermission).some(
    (key) => !Object.hasOwn(importedBlockPermission, key),
  );
  for (const [category, scope] of sharedScopes) {
    const judged =
      baseline === undefined
        ? judgeAgainstShared({
            existing: existingShared[category],
            imported: shared[category],
            hasBlock,
          })
        : judgeAgainstBaseline({
            existing: existingShared[category],
            base: baseline[category],
            imported: shared[category],
          });
    if (judged === undefined) {
      delete shared[category];
      continue;
    }
    const { toolValue, keptShared, loosened } = judged;
    if (loosened.length === 0) {
      shared[category] = toolValue;
      continue;
    }
    if (!hasBlock && !isRepeatedIn({ block: importedBlockPermission, scope })) {
      shared[category] = toolValue;
      warnLoosenedSharedCategory({ category, overrideKey: scope.overrideKey, loosened, context });
      continue;
    }
    if (!context.skipsSharedBlock) {
      addScopedRules({ scoped, key: scope.overrideKey, rules: toolValue });
    }
    if (keptShared === undefined) {
      delete shared[category];
    } else {
      shared[category] = keptShared;
    }
    warnKeptSharedCategory({ category, overrideKey: scope.overrideKey, loosened, context });
  }
  return { shared, scoped: restoreBareActions({ scoped, blockPermission }) };
}

/**
 * What an imported category, compared with the shared one alone, gives: the
 * tool's value (`toolValue`, the imported category), the shared value to keep
 * when it is looser (`keptShared`, `undefined` for the existing one), and the
 * rules that make it looser (see {@link loosenedRules}). Without a block, a new
 * `allow` is the ordinary way to share a rule, so only a stricter shared rule
 * it overrides counts.
 */
function judgeAgainstShared({
  existing,
  imported,
  hasBlock,
}: {
  existing: unknown;
  imported: unknown;
  hasBlock: boolean;
}): { toolValue: unknown; keptShared?: Record<string, unknown>; loosened: string[] } {
  return {
    toolValue: imported,
    loosened: loosenedRules({ existing, imported, absentIsDefault: hasBlock }),
  };
}

/**
 * What an imported category, compared with `base` (the import's reading of
 * the shared category generated alone), gives, or `undefined` when the tool
 * changed nothing in it. The changes (patterns added, changed or removed since
 * `base`) are applied to the existing shared rules, which keeps what the
 * tool's format could not carry: all of them give the tool's value
 * (`toolValue`), the ones that do not loosen it the shared value to keep
 * (`keptShared`) when some do. `loosened` lists what the changes loosen.
 */
function judgeAgainstBaseline({
  existing,
  base,
  imported,
}: {
  existing: unknown;
  base: unknown;
  imported: unknown;
}): { toolValue: unknown; keptShared?: Record<string, unknown>; loosened: string[] } | undefined {
  if (!isRecord(imported)) {
    return { toolValue: imported, loosened: [] };
  }
  const changes = toolChanges({ base, imported });
  if (changes.length === 0) {
    return undefined;
  }
  const toolValue = withChanges({ rules: existing, changes });
  const loosened = loosenedRules({ existing, imported: toolValue, absentIsDefault: true });
  if (loosened.length === 0) {
    return { toolValue, loosened };
  }
  const tightening = changes.filter(
    (change) =>
      loosenedRules({
        existing,
        imported: withChanges({ rules: existing, changes: [change] }),
        absentIsDefault: true,
      }).length === 0,
  );
  const keptShared = withChanges({ rules: existing, changes: tightening });
  return {
    toolValue,
    keptShared: isDeepStrictEqual(keptShared, isRecord(existing) ? existing : {})
      ? undefined
      : keptShared,
    loosened,
  };
}

/** A pattern the tool added or changed (with its action) or removed (`undefined`). */
type ToolChange = [pattern: string, action: unknown];

/** The patterns `imported` adds, changes or removes relative to `base`. */
function toolChanges({
  base,
  imported,
}: {
  base: unknown;
  imported: Record<string, unknown>;
}): ToolChange[] {
  const baseRules = isRecord(base) ? base : {};
  const changes: ToolChange[] = [];
  for (const [pattern, action] of Object.entries(imported)) {
    if (!Object.hasOwn(baseRules, pattern) || !isDeepStrictEqual(baseRules[pattern], action)) {
      changes.push([pattern, action]);
    }
  }
  for (const pattern of Object.keys(baseRules)) {
    if (!Object.hasOwn(imported, pattern)) {
      changes.push([pattern, undefined]);
    }
  }
  return changes;
}

/**
 * `rules` with `changes` applied: a changed pattern keeps its place and a new
 * one comes last, as the edit of the canonical JSONC file writes it anyway.
 * Generate orders the rules for the targets where the last matching rule wins
 * (a stricter rule after the looser ones it overlaps), so the order here does
 * not loosen them.
 */
function withChanges({
  rules,
  changes,
}: {
  rules: unknown;
  changes: readonly ToolChange[];
}): Record<string, unknown> {
  const result: Record<string, unknown> = isRecord(rules) ? { ...rules } : {};
  for (const [pattern, action] of changes) {
    if (action === undefined) {
      delete result[pattern];
    } else {
      result[pattern] = action;
    }
  }
  return result;
}

/**
 * The shared part of a category scoped block keys (`owners`) fold into. Each
 * pattern one of them carried goes back to that key with its imported action,
 * which is the tool's own; a pattern the existing shared category carried
 * too keeps the existing shared action there, since the import cannot tell
 * which of the two the tool's file still reflects. The patterns no owner
 * carried go to the shared category as imported.
 */
function splitFoldedRules({
  rules,
  owners,
  blockPermission,
  existingRules,
  scoped,
}: {
  rules: Record<string, unknown>;
  owners: readonly string[];
  blockPermission: Record<string, unknown>;
  existingRules: unknown;
  scoped: Record<string, unknown>;
}): Record<string, unknown> {
  const sharedRules: Record<string, unknown> = {};
  for (const [pattern, action] of Object.entries(rules)) {
    const patternOwners = owners.filter((key) => {
      const ownerRules = asPatternRules(blockPermission[key]);
      return ownerRules !== undefined && Object.hasOwn(ownerRules, pattern);
    });
    for (const key of patternOwners) {
      addScopedRules({ scoped, key, rules: { [pattern]: action } });
    }
    if (patternOwners.length === 0) {
      sharedRules[pattern] = action;
    } else if (isRecord(existingRules) && Object.hasOwn(existingRules, pattern)) {
      sharedRules[pattern] = existingRules[pattern];
    }
  }
  return sharedRules;
}

/**
 * The rebuilt block keys with a key the existing block held as a bare action
 * (`task: "allow"`) written back that way when its rules are still that one
 * action on `*`.
 */
function restoreBareActions({
  scoped,
  blockPermission,
}: {
  scoped: Record<string, unknown>;
  blockPermission: Record<string, unknown>;
}): Record<string, unknown> {
  const restored: Record<string, unknown> = { ...scoped };
  for (const [key, rules] of Object.entries(scoped)) {
    const original = Object.hasOwn(blockPermission, key) ? blockPermission[key] : undefined;
    if (
      isPermissionAction(original) &&
      isRecord(rules) &&
      Object.keys(rules).length === 1 &&
      isPermissionAction(rules["*"])
    ) {
      restored[key] = rules["*"];
    }
  }
  return restored;
}

/**
 * Add `rules` under `key` of the block being rebuilt. Two imported categories
 * can land on one key (a Claude Code `write` read back both as itself and,
 * through its path rules, as part of `edit`); their patterns are combined,
 * the stricter action winning a pattern both name.
 */
function addScopedRules({
  scoped,
  key,
  rules,
}: {
  scoped: Record<string, unknown>;
  key: string;
  rules: unknown;
}): void {
  const current = scoped[key];
  if (!isRecord(current) || !isRecord(rules)) {
    scoped[key] = rules;
    return;
  }
  const combined: Record<string, unknown> = { ...current };
  for (const [pattern, action] of Object.entries(rules)) {
    const existing = combined[pattern];
    if (
      !Object.hasOwn(combined, pattern) ||
      (isPermissionAction(action) &&
        isPermissionAction(existing) &&
        isStricterAction({ action, existing }))
    ) {
      combined[pattern] = action;
    }
  }
  scoped[key] = combined;
}

/**
 * The rules of `imported` that loosen the `existing` shared category (absent
 * counts as no rules), spelled for a warning:
 *
 * - an existing `deny` or `ask` no imported rule at least as strict keeps, by
 *   the same pattern or one whose glob covers it;
 * - a new imported pattern that a stricter existing glob covers (an `allow`
 *   for `git *` inside an `ask` for `*`);
 * - with `absentIsDefault`, also a new imported `allow` no existing rule
 *   covers: the shared block gave it the default, which no tool reads as
 *   `allow`.
 *
 * A pattern-level reading, not an evaluation of either tool's matching: it is
 * used to report and to keep the shared category, never to change a rule.
 */
function loosenedRules({
  existing,
  imported,
  absentIsDefault,
}: {
  existing: unknown;
  imported: unknown;
  absentIsDefault: boolean;
}): string[] {
  if (!isRecord(imported) || Object.keys(imported).length === 0) {
    return [];
  }
  const existingRules = isRecord(existing) ? existing : {};
  const actionsOf = (rules: Record<string, unknown>): Array<[string, PermissionAction]> =>
    Object.entries(rules).filter((entry): entry is [string, PermissionAction] =>
      isPermissionAction(entry[1]),
    );
  const existingActions = actionsOf(existingRules);
  const restrictions = existingActions.filter(([, action]) => action !== "allow");
  const importedRules = actionsOf(imported);
  const loosened: string[] = [];
  for (const [pattern, action] of restrictions) {
    const kept = importedRules.some(
      ([rule, ruleAction]) =>
        !isStricterAction({ action, existing: ruleAction }) &&
        (rule === pattern || matchesGlob(rule, pattern)),
    );
    if (!kept) {
      const now = Object.hasOwn(imported, pattern) ? imported[pattern] : "no rule";
      loosened.push(`${JSON.stringify(pattern)}: ${action} -> ${String(now)}`);
    }
  }
  for (const [pattern, action] of importedRules) {
    if (Object.hasOwn(existingRules, pattern)) {
      continue;
    }
    const carved = restrictions.find(
      ([restriction, restrictionAction]) =>
        isStricterAction({ action: restrictionAction, existing: action }) &&
        matchesGlob(restriction, pattern),
    );
    if (carved) {
      loosened.push(
        `${JSON.stringify(pattern)}: ${action} inside ${JSON.stringify(carved[0])}: ${carved[1]}`,
      );
    } else if (
      absentIsDefault &&
      action === "allow" &&
      !existingActions.some(
        ([rule, ruleAction]) => ruleAction === "allow" && matchesGlob(rule, pattern),
      )
    ) {
      loosened.push(`${JSON.stringify(pattern)}: no rule -> allow`);
    }
  }
  return loosened;
}

/** Report an import that loosened a shared category every tool reads. */
function warnLoosenedSharedCategory({
  category,
  overrideKey,
  loosened,
  context,
}: {
  category: string;
  overrideKey: string;
  loosened: readonly string[];
  context: RouteContext;
}): void {
  context.warnings.push(
    `Importing ${context.toolTarget} loosened the shared "permission.${category}" rules every tool is generated from (${loosened.join(", ")}). If the looser rules are meant for ${context.toolTarget} alone, move them to "${context.blockKey}.permission.${overrideKey}" and restore the shared rules.`,
  );
}

/**
 * Report a shared category an import left as it was because its looser value
 * may be the tool's own (see {@link routeImportedPermission}).
 */
function warnKeptSharedCategory({
  category,
  overrideKey,
  loosened,
  context,
}: {
  category: string;
  overrideKey: string;
  loosened: readonly string[];
  context: RouteContext;
}): void {
  const target = `${context.blockKey}.permission.${overrideKey}`;
  const destination = context.skipsSharedBlock
    ? `was not imported: the "${context.blockKey}" block is shared with the ${context.blockKey} target, which reads its own settings file`
    : `went to "${target}" instead, where it stays: while it is there, ${context.toolTarget} keeps this copy, which can be lossy where ${context.toolTarget} merges categories, and changes to the shared "permission.${category}" no longer reach ${context.toolTarget}`;
  context.warnings.push(
    `Importing ${context.toolTarget} kept the shared "permission.${category}" rules: the imported ones are looser (${loosened.join(", ")}), and the "${context.blockKey}" block shapes what rulesync generates for ${context.toolTarget}, so they may be its own rules read back under this name. The imported value ${destination}. Move the rules to "permission.${category}" by hand if every tool should get them, or delete "${target}" if ${context.toolTarget} should follow the shared rules.`,
  );
}

/**
 * Put back into the rebuilt block the values `keptBlock` keeps of the
 * existing block, where the import did not give them: the tool's files no
 * longer hold what they were generated into (Amp's generate removes the
 * legacy `amp.permissions`), so the existing values are the only record of
 * them. An object value is filled in entry by entry, so a category the import
 * routed into the block keeps the imported value.
 */
function keepUnreadBlockValues({
  merged,
  existing,
  blockKey,
  keptBlock,
}: {
  merged: Record<string, unknown>;
  existing: Record<string, unknown>;
  blockKey: string;
  keptBlock: KeptBlock | undefined;
}): void {
  if (keptBlock === undefined) {
    return;
  }
  const existingBlock = isRecord(existing[blockKey]) ? existing[blockKey] : {};
  const block: Record<string, unknown> = isRecord(merged[blockKey]) ? { ...merged[blockKey] } : {};
  for (const [key, kept] of Object.entries(
    keptBlock({ existing, existingBlock, importedBlock: block }),
  )) {
    const current = Object.hasOwn(block, key) ? block[key] : undefined;
    if (current === undefined) {
      block[key] = kept;
    } else if (isRecord(current) && isRecord(kept)) {
      block[key] = { ...kept, ...current };
    }
  }
  if (Object.keys(block).length > 0) {
    merged[blockKey] = block;
  }
}

/**
 * The pattern-map `permission` block of `json[blockKey]`, or none for a
 * block of another shape (Vibe's).
 */
function blockPermissionOf({
  json,
  blockKey,
}: {
  json: Record<string, unknown>;
  blockKey: string;
}): Record<string, unknown> {
  const block = json[blockKey];
  return !NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS.has(blockKey as ToolTarget) &&
    isRecord(block) &&
    isRecord(block.permission)
    ? block.permission
    : {};
}

/** Whether `action` is stricter than `other`, which counts as none unless it is an action. */
function isStricterThan(action: PermissionAction, other: unknown): boolean {
  return isStricterAction({ action, existing: isPermissionAction(other) ? other : undefined });
}

/**
 * Write into `target[targetKey]` each `deny` and `ask` of `rules` that is
 * stricter than the read-back (`readBackRules`) and than what the target
 * has on the pattern; returns the patterns written.
 */
function putBackRestrictions({
  rules,
  readBackRules,
  target,
  targetKey,
}: {
  rules: Record<string, unknown>;
  readBackRules: Record<string, unknown>;
  target: Record<string, unknown>;
  targetKey: string;
}): string[] {
  const written: string[] = [];
  for (const [pattern, action] of Object.entries(rules)) {
    if (!isPermissionAction(action) || action === "allow") continue;
    const targetRules = asPatternRules(target[targetKey]) ?? {};
    if (
      !isStricterThan(action, readBackRules[pattern]) ||
      !isStricterThan(action, targetRules[pattern])
    ) {
      continue;
    }
    target[targetKey] = { ...targetRules, [pattern]: action };
    written.push(pattern);
  }
  return written;
}

/**
 * The imported `permission` block with the rules the import added itself
 * (`added`, see `ToolPermissions.getAddedRestrictions`) merged into the
 * document's shared rules pattern by pattern: where the document has a
 * stricter rule on the pattern, it is kept, so an added `ask` never replaces
 * a `deny`; and a category holding nothing but added rules keeps the
 * document's other patterns, since the tool said nothing about them. The
 * result is then judged like any other import, so an added rule is never a
 * loosening.
 */
function withStricterExistingRules({
  permission,
  existingShared,
  added,
}: {
  permission: unknown;
  existingShared: unknown;
  added: Record<string, Record<string, PermissionAction>>;
}): unknown {
  if (!isRecord(permission) || !isRecord(existingShared)) {
    return permission;
  }
  const result: Record<string, unknown> = { ...permission };
  for (const [category, addedRules] of Object.entries(added)) {
    const importedRules = result[category];
    const existingRules = asPatternRules(existingShared[category]);
    if (!isRecord(importedRules) || existingRules === undefined) {
      continue;
    }
    const rules: Record<string, unknown> = { ...importedRules };
    for (const pattern of Object.keys(addedRules)) {
      const existingAction = existingRules[pattern];
      const action = rules[pattern];
      if (
        isPermissionAction(existingAction) &&
        isPermissionAction(action) &&
        isStricterAction({ action: existingAction, existing: action })
      ) {
        rules[pattern] = existingAction;
      }
    }
    const onlyAdded = Object.keys(importedRules).every((pattern) =>
      Object.hasOwn(addedRules, pattern),
    );
    if (!onlyAdded) {
      result[category] = rules;
      continue;
    }
    const filled = { ...existingRules, ...rules };
    // Nothing changed: keep the document's own spelling (a bare action).
    result[category] = isDeepStrictEqual(filled, existingRules) ? existingShared[category] : filled;
  }
  return result;
}

/**
 * The tool's imported block, with the shared restrictions a key the import
 * writes there for its own rules would otherwise keep from the tool. Such a
 * key (Amp's `amp.permission["*"]`, say) replaces the shared category for
 * the tool, while the import writes the category's value for the other
 * tools to the shared block beside it, so a `deny` or `ask` the user or
 * another tool's import put in that shared category would no longer reach
 * the tool. Each one goes into the key too, on every import, so a copy an
 * earlier import made stays and a restriction added to the shared category
 * since reaches the key, except:
 *
 * - a key for a category the import does not write to the shared block (a
 *   tool-only key such as OpenCode's `skill`), whose value is the tool's
 *   own setting;
 * - a pattern the key names with any action, or the import carries in the
 *   shared category itself (a restriction it wrote there for the other
 *   tools, which the key keeps from the tool on purpose);
 * - a pattern the baseline has but the import does not, which the tool
 *   removed in its own files.
 *
 * A key holding a bare action, or anything but a pattern map, is left as it
 * is. The rules added are a copy: a later change to the shared category does
 * not reach the key.
 */
function withSharedRestrictions({
  block,
  existingShared,
  importedShared,
  baselineShared,
  categoryScope,
}: {
  block: unknown;
  existingShared: unknown;
  importedShared: unknown;
  baselineShared: unknown;
  categoryScope: (category: string) => PermissionCategoryScope;
}): unknown {
  if (
    !isRecord(block) ||
    !isRecord(block.permission) ||
    !isRecord(existingShared) ||
    !isRecord(importedShared)
  ) {
    return block;
  }
  const permission: Record<string, unknown> = { ...block.permission };
  for (const [category, rules] of Object.entries(existingShared)) {
    const key = categoryScope(category).overrideKey;
    const blockRules = permission[key];
    // Only a pattern map takes rules: Vibe's block holds `sensitive_patterns`.
    if (
      !Object.hasOwn(importedShared, category) ||
      !isRecord(rules) ||
      !isRecord(blockRules) ||
      !Object.values(blockRules).every((action) => isPermissionAction(action))
    ) {
      continue;
    }
    const carried = asPatternRules(importedShared[category]) ?? {};
    const removed = (isRecord(baselineShared) && asPatternRules(baselineShared[category])) || {};
    const added: Record<string, unknown> = { ...blockRules };
    for (const [pattern, action] of Object.entries(rules)) {
      if (
        !isPermissionAction(action) ||
        action === "allow" ||
        Object.hasOwn(blockRules, pattern) ||
        Object.hasOwn(carried, pattern) ||
        Object.hasOwn(removed, pattern)
      ) {
        continue;
      }
      added[pattern] = action;
    }
    permission[key] = added;
  }
  return { ...block, permission };
}

/**
 * The importing tool's own block with the scoped categories put back into its
 * `permission` block, beside any tool-only categories the import itself
 * routed there (OpenCode and Kilo do).
 */
function withScopedPermission({
  block,
  categories,
}: {
  block: unknown;
  categories: Record<string, unknown>;
}): Record<string, unknown> {
  const base = isRecord(block) ? block : {};
  const permission = isRecord(base.permission) ? { ...base.permission } : {};
  // A key the import wrote into the block itself is the tool's own value.
  for (const [key, rules] of Object.entries(categories)) {
    if (!Object.hasOwn(permission, key)) {
      permission[key] = rules;
    }
  }
  return { ...base, permission };
}

/**
 * Report the scoped categories a shared-block import (Qoder CN) left out: the
 * block that scopes them is not its own to write, and the shared block would
 * give them to every tool. A category whose imported value is the block's
 * own is not reported, since nothing was lost.
 */
function warnSkippedScopedCategories({
  categories,
  blockPermission,
  blockKey,
  toolTarget,
  logger,
}: {
  categories: Record<string, unknown>;
  blockPermission: Record<string, unknown>;
  blockKey: string;
  toolTarget: ToolTarget;
  logger?: Logger;
}): void {
  const keys = Object.entries(categories)
    .filter(
      ([category, rules]) =>
        !Object.hasOwn(blockPermission, category) ||
        !isDeepStrictEqual(blockPermission[category], rules),
    )
    .map(([category]) => JSON.stringify(`${blockKey}.permission.${category}`));
  if (keys.length === 0) {
    return;
  }
  warnWithFallback(
    logger,
    `Importing ${toolTarget} did not import ${keys.join(", ")}: the "${blockKey}" block scopes ${keys.length === 1 ? "that category" : "those categories"} to the ${blockKey} target too, which reads its own settings file, and the shared "permission" block would give ${toolTarget}'s values to every tool. Change them under "${blockKey}.permission" by hand if you want them.`,
  );
}

/**
 * Per-category merge used by {@link mergeImportedJson}. A
 * value that is not a record on either side is taken from the import as is,
 * since there are no categories to merge.
 */
function mergePermissionCategories({
  existing,
  imported,
}: {
  existing: unknown;
  imported: unknown;
}): unknown {
  if (!isRecord(imported)) {
    return imported;
  }
  const merged: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  for (const [category, rules] of Object.entries(imported)) {
    if (isRecord(rules) && Object.keys(rules).length === 0 && Object.hasOwn(merged, category)) {
      continue;
    }
    merged[category] = rules;
  }
  return merged;
}
