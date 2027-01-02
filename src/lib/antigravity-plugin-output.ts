import type { Config } from "../config/config.js";
import {
  ANTIGRAVITY_PLUGIN_FORMAT_OPTION,
  type AntigravityPluginFormat,
  resolveAntigravityPluginFormat,
} from "../features/shared/antigravity-plugin-format.js";
import type { AiFile } from "../types/ai-file.js";
import type { FeatureProcessor } from "../types/feature-processor.js";
import { ALL_FEATURES } from "../types/features.js";
import type { RulesyncFile } from "../types/rulesync-file.js";
import { fileContentsEquivalent } from "../utils/content-equivalence.js";
import { quoteForLog } from "../utils/control-characters.js";
import { displayPath, readFileContentOrNull } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import type { FeatureGenerateResult } from "../utils/result.js";
import type { OrphanSweepPlan } from "./orphan-sweep.js";

const TARGET = "antigravity-plugin";

/**
 * The plugin format the configuration asks for. Read from the configuration
 * file even when `--targets` replaced its per-target options, since the run
 * would otherwise be refused, or write a plugin of the other format.
 */
export function getConfiguredAntigravityPluginFormat(config: Config): AntigravityPluginFormat {
  return resolveAntigravityPluginFormat(
    ALL_FEATURES.map((feature) => {
      const options = config.getFeatureOptions(TARGET, feature);
      return [
        feature,
        options !== undefined && ANTIGRAVITY_PLUGIN_FORMAT_OPTION in options
          ? options
          : config.getConfigFileFeatureOptions(TARGET, feature),
      ] as const;
    }),
  );
}

const showPaths = (files: readonly AiFile[]): string =>
  files.map((file) => quoteForLog(displayPath({ filePath: file.getFilePath() }))).join(", ");

/**
 * Queue the `--delete` of what the other format of the plugin left behind. That
 * format's paths are not this run's own, and one of them may be a file of the
 * user's, so only a file that is exactly what Rulesync would generate there
 * now is deleted. Any other one is kept and reported.
 */
export function deferOtherFormatSweep({
  config,
  sweepPlan,
  processor,
  otherFormatProcessor,
  rulesyncFiles,
  logger,
}: {
  config: Config;
  sweepPlan: OrphanSweepPlan;
  /** The processor that loaded `rulesyncFiles`, which deletes and reports. */
  processor: FeatureProcessor;
  /** The same feature in the other format, with a logger nobody reads. */
  otherFormatProcessor: FeatureProcessor;
  rulesyncFiles: RulesyncFile[];
  logger: Logger;
}): void {
  if (!config.getDelete() || !processor.mayRemoveOrphans()) return;
  sweepPlan.defer({
    sweep: async () => {
      const generated =
        rulesyncFiles.length > 0
          ? await otherFormatProcessor.convertRulesyncFilesToToolFiles(rulesyncFiles)
          : [];
      const expected = new Map(generated.map((file) => [file.getFilePath(), file]));
      const candidates = await sweepPlan.rejectClaimed({
        items: await otherFormatProcessor.loadToolFiles({ forDeletion: true }),
        getPath: (file) => file.getFilePath(),
      });
      const stale: AiFile[] = [];
      const kept: AiFile[] = [];
      for (const candidate of candidates) {
        const filePath = candidate.getFilePath();
        const existing = await readFileContentOrNull(filePath);
        if (existing === null) continue;
        const file = expected.get(filePath);
        const isUnchanged =
          file !== undefined &&
          fileContentsEquivalent({ filePath, expected: file.getFileContent(), existing });
        (isUnchanged ? stale : kept).push(candidate);
      }
      if (kept.length > 0) {
        logger.warn(
          `Kept ${showPaths(kept)}: antigravity-plugin does not write ${kept.length === 1 ? "this file" : "these files"} in the configured plugin format, and the content is not what Rulesync would generate for the other format now, so it may be yours. Delete it by hand if it was left by an earlier run.`,
        );
      }
      const removed = await processor.removeOrphanAiFiles(stale, []);
      return removed > 0 || processor.hasFailedRemoval();
    },
    reportDeleted: () => processor.getRemovedPaths(),
    reportFailedRemoval: () => processor.hasFailedRemoval(),
  });
}

/**
 * The step of a feature the Agent Plugins format has no component for (rules,
 * subagents): say what is left out, and sweep what the native format wrote.
 */
export async function skipPortablePluginFeature({
  config,
  sweepPlan,
  featureName,
  processor,
  nativeProcessor,
  rulesyncFiles,
  logger,
}: {
  config: Config;
  sweepPlan: OrphanSweepPlan;
  featureName: "rules" | "subagents";
  processor: FeatureProcessor;
  nativeProcessor: FeatureProcessor;
  rulesyncFiles: RulesyncFile[];
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  const dropped =
    rulesyncFiles.length > 0
      ? await nativeProcessor.convertRulesyncFilesToToolFiles(rulesyncFiles)
      : [];
  if (dropped.length > 0) {
    logger.warn(
      `Skipped ${featureName} for antigravity-plugin: ${dropped.map((file) => quoteForLog(file.getRelativePathFromCwd())).join(", ")}. Antigravity does not document that a plugin in the Agent Plugins format loads ${featureName}. Write them as skills, or generate a native plugin.`,
    );
  }
  deferOtherFormatSweep({
    config,
    sweepPlan,
    processor,
    otherFormatProcessor: nativeProcessor,
    rulesyncFiles,
    logger,
  });
  return {
    count: 0,
    paths: [],
    hasDiff: false,
    sourceLoadFailed: processor.hasRulesyncSourceLoadFailure(),
  };
}
