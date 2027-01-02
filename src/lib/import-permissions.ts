import {
  mergeImportedJson,
  withoutReadBackBlockKeys,
  keepToolRestrictions,
  withoutToolScopedPermission,
} from "../features/permissions/permissions-import-merge.js";
import type {
  KeptBlock,
  PermissionsImportBaseline,
} from "../features/permissions/permissions-import-merge.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import {
  type PermissionCategoryScope,
  RulesyncPermissions,
} from "../features/permissions/rulesync-permissions.js";
import { serializeSharedConfig } from "../features/shared/shared-config-gateway.js";
import type { PermissionAction } from "../types/permissions.js";
import type { RulesyncFile } from "../types/rulesync-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { formatError } from "../utils/error.js";
import { fileExists, readFileContent } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { isRecord } from "../utils/type-guards.js";

/**
 * What the import reads back from a generate of the existing document, as it
 * is (`full`) and without the tool's own `permission` block (`shared`), for
 * `mergeImportedJson`; `undefined` when either cannot be
 * worked out, which leaves the merge to compare with the shared block itself.
 */
async function readBackPermissionsBaseline({
  processor,
  existing,
  withContent,
  tool,
}: {
  processor: PermissionsProcessor | undefined;
  existing: Record<string, unknown>;
  withContent: (fileContent: string) => RulesyncPermissions;
  tool: ToolTarget;
}): Promise<PermissionsImportBaseline | undefined> {
  if (processor === undefined) {
    return undefined;
  }
  let fullScope: PermissionsImportBaseline["fullScope"];
  const readBack = (
    json: Record<string, unknown>,
    onCategoryScope?: (categoryScope: (category: string) => PermissionCategoryScope) => void,
  ) =>
    processor.readBackGenerated({
      rulesyncPermissions: withContent(JSON.stringify(json)),
      ...(onCategoryScope && { onCategoryScope }),
    });
  const generated = await readBack(existing, (categoryScope) => {
    fullScope = categoryScope;
  });
  const sharedOnly = await readBack(
    withoutToolScopedPermission({ json: existing, toolTarget: tool }),
  );
  const full = generated?.permission;
  const shared = sharedOnly?.permission;
  if (full === undefined || shared === undefined) return undefined;
  const block: unknown = generated?.[tool];
  return { full, fullBlock: isRecord(block) ? block.permission : undefined, fullScope, shared };
}

/**
 * Check the merged document against what a generate of it reads back: the
 * keys the import wrote into the tool's block that only read back the merged
 * shared rules are left out (`withoutReadBackBlockKeys`),
 * and a restriction the tool's files have that the merged document would no
 * longer give the tool is put back (`keepToolRestrictions`).
 * Both read back the document after the import, so a rule derived from one
 * the import changed is judged against what the change gives. Without a
 * read-back the merged document is returned as it is.
 */
async function settleAgainstReadBack({
  merged,
  existing,
  imported,
  processor,
  withContent,
  categoryScope,
  tool,
  logger,
}: {
  merged: Record<string, unknown>;
  existing: Record<string, unknown>;
  imported: unknown;
  processor: PermissionsProcessor | undefined;
  withContent: (fileContent: string) => RulesyncPermissions;
  categoryScope: ((category: string) => PermissionCategoryScope) | undefined;
  tool: ToolTarget;
  logger: Logger;
}): Promise<Record<string, unknown>> {
  if (processor === undefined) {
    return merged;
  }
  let readBackScope: ((category: string) => PermissionCategoryScope) | undefined;
  const readBack = (json: Record<string, unknown>, withCategories = false) =>
    processor.readBackGenerated({
      rulesyncPermissions: withContent(JSON.stringify(json)),
      withCategories,
      onCategoryScope: (scope) => {
        readBackScope = scope;
      },
    });
  const sharedReadBack = await readBack(
    withoutToolScopedPermission({ json: merged, toolTarget: tool }),
    true,
  );
  const pruned =
    sharedReadBack === undefined
      ? merged
      : withoutReadBackBlockKeys({
          document: merged,
          existing,
          readBack: sharedReadBack,
          toolTarget: tool,
        });
  const fullReadBack = await readBack(pruned);
  return fullReadBack === undefined
    ? pruned
    : keepToolRestrictions({
        document: pruned,
        imported,
        readBack: fullReadBack,
        readBackScope,
        toolTarget: tool,
        categoryScope,
        logger,
      });
}

/**
 * Fold each imported permissions document into the canonical file already on
 * disk (see `mergeImportedJson`), so importing from one
 * tool keeps the categories an earlier import from another tool produced. The
 * existing file is validated first: one that cannot be read is an error rather
 * than something to overwrite. Comments in a JSONC source are kept wherever
 * the edit allows.
 */
export async function mergeIntoExistingPermissions({
  files,
  keptBlock,
  addedRestrictions,
  lastMatchKeyOrder,
  categoryScope,
  processor,
  tool,
  logger,
}: {
  files: RulesyncFile[];
  keptBlock: KeptBlock;
  addedRestrictions: Record<string, Record<string, PermissionAction>>;
  lastMatchKeyOrder: readonly string[] | undefined;
  categoryScope: ((category: string) => PermissionCategoryScope) | undefined;
  processor: PermissionsProcessor | undefined;
  tool: ToolTarget;
  logger: Logger;
}): Promise<RulesyncFile[]> {
  const first = files[0];
  if (!first || !(await fileExists(first.getFilePath()))) {
    return files;
  }

  const withContent = (fileContent: string): RulesyncPermissions =>
    new RulesyncPermissions({
      outputRoot: first.getOutputRoot(),
      relativeDirPath: first.getRelativeDirPath(),
      relativeFilePath: first.getRelativeFilePath(),
      fileContent,
      validate: true,
    });

  const existingContent = await readFileContent(first.getFilePath());
  let existing: Record<string, unknown>;
  try {
    existing = withContent(existingContent).getJson();
  } catch (error) {
    throw new Error(
      `Cannot merge imported permissions into ${first.getRelativePathFromCwd()}: the existing file is invalid (${formatError(error)}). Fix or remove it, then import again.`,
      { cause: error },
    );
  }

  const baseline = await readBackPermissionsBaseline({
    processor,
    existing,
    withContent,
    tool,
  });
  const merged = files.reduce(
    (document, file) =>
      file instanceof RulesyncPermissions
        ? mergeImportedJson({
            existing: document,
            imported: file.getJson(),
            toolTarget: tool,
            categoryScope,
            keptBlock,
            baseline,
            addedRestrictions,
            lastMatchKeyOrder,
            logger,
          })
        : document,
    existing,
  );
  const settled = await settleAgainstReadBack({
    merged,
    existing,
    imported: files.find((file) => file instanceof RulesyncPermissions)?.getJson(),
    processor,
    withContent,
    categoryScope,
    tool,
    logger,
  });
  const fileContent = serializeSharedConfig({
    format: "jsonc",
    document: settled,
    existingContent,
    // The merge decided the order of these for a tool that reads its rules in
    // order; for any other tool the file's own order (and comments) stays.
    orderedKeys: lastMatchKeyOrder === undefined ? [] : ["permission", tool],
    filePath: first.getRelativePathFromCwd(),
    logger,
  });
  return [withContent(fileContent)];
}
