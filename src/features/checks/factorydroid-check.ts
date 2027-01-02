import { basename, dirname, join } from "node:path";

import {
  FACTORYDROID_REVIEW_GUIDELINES_DIR_NAME,
  FACTORYDROID_REVIEW_GUIDELINES_DIR_PATH,
  FACTORYDROID_SECURITY_REVIEW_GUIDELINES_DIR_NAME,
  FACTORYDROID_SKILLS_DIR_PATH,
} from "../../constants/factorydroid-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { type ToolTarget } from "../../types/tool-targets.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  hasHandWrittenPreamble,
  isOnlyGeneratedSections,
  renderCheckFile,
  splitCheckFile,
} from "./aggregated-check-file.js";
import { AggregatedToolCheck, type AggregatedToolCheckConfig } from "./aggregated-tool-check.js";
import { checkStem, uniqueCheckName } from "./check-slug.js";
import { RulesyncCheck } from "./rulesync-check.js";
import {
  type ToolCheck,
  type ToolCheckFromFileParams,
  type ToolCheckFromRulesyncChecksParams,
  type ToolCheckSettablePaths,
} from "./tool-check.js";

/** The reviews of Factory Droid that read a guidelines skill of their own. */
const REVIEWS = ["code", "security"] as const;
type Review = (typeof REVIEWS)[number];

const GUIDELINES: Record<Review, { dirName: string; description: string }> = {
  code: {
    dirName: FACTORYDROID_REVIEW_GUIDELINES_DIR_NAME,
    description: "Repository-specific rules for code review.",
  },
  security: {
    dirName: FACTORYDROID_SECURITY_REVIEW_GUIDELINES_DIR_NAME,
    description: "Repository-specific security review rules for this codebase.",
  },
};

const guidelinesDirPath = (review: Review): string =>
  join(FACTORYDROID_SKILLS_DIR_PATH, GUIDELINES[review].dirName);

const reviewOfDirPath = (relativeDirPath: string): Review =>
  basename(relativeDirPath) === GUIDELINES.security.dirName ? "security" : "code";

/** Whether `file` holds nothing but what rulesync wrote. */
const isGeneratedFile = (file: ToolCheck): boolean =>
  isOnlyGeneratedSections(
    withoutGeneratedFrontmatter(file.getFileContent(), reviewOfDirPath(file.getRelativeDirPath())),
  );

/** The reviews `factorydroid.review` of a check names; `code` when unset. */
function reviewsOf(rulesyncCheck: RulesyncCheck, logger: Logger | undefined): readonly Review[] {
  const block = rulesyncCheck.getFrontmatter().factorydroid;
  const value = isRecord(block) ? block.review : undefined;
  if (value === undefined || value === "code") return ["code"];
  if (value === "security") return ["security"];
  if (value === "both") return REVIEWS;
  warnWithFallback(
    logger,
    `Factory Droid checks: \`factorydroid.review\` of the check ` +
      `${quoteValueForWarning(checkStem(rulesyncCheck))} is ${quoteValueForWarning(value)}, not ` +
      `"code", "security" or "both", so the check is written for code review.`,
  );
  return ["code"];
}

/** The skill metadata Factory requires, with the values of its documented examples. */
const generatedFrontmatter = (review: Review): string =>
  stringifyFrontmatter("", {
    name: GUIDELINES[review].dirName,
    description: GUIDELINES[review].description,
  }).trimEnd();

/**
 * The file without the frontmatter rulesync puts ahead of the sections, so that
 * it does not count as hand-written. Any other frontmatter stays and does.
 */
function withoutGeneratedFrontmatter(fileContent: string, review: Review): string {
  const content = fileContent.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const frontmatter = `${generatedFrontmatter(review)}\n`;
  return content.startsWith(frontmatter) ? content.slice(frontmatter.length) : fileContent;
}

/**
 * Drop the YAML frontmatter of a hand-authored `review-guidelines` skill before
 * the file is split into checks.
 *
 * Whether rulesync or a user wrote it, that block is the skill's metadata
 * rather than review instructions. Left in place it would be carried into the body of
 * the check written to `.rulesync/checks/` as a block of YAML right behind
 * that file's own frontmatter, where a `severity: bogus` copied out of a skill
 * looks like the check's own setting to anyone reading or editing it.
 *
 * The block is therefore found the way `parseFrontmatter` finds it rather than
 * by parsing it, so that what the parser would have read as frontmatter is
 * what goes: the opening delimiter may carry a language name (`---yaml`), but
 * four dashes are a horizontal rule the parser itself skips. The one
 * deliberate difference is a fence nothing closes: the parser would take the
 * rest of the file, so only the rule line goes and the prose under it is kept.
 */
// `(?!-)` mirrors the parser's own "next character is a delimiter, so this is
// not front matter" test; the rest of the line is the language name it reads.
const FRONTMATTER_OPEN_PATTERN = /^\uFEFF?---(?!-)[^\r\n]*\r?\n/;
// The parser ends the block at the first `\n---`, with no requirement that the
// delimiter be alone on its line, and drops one newline after it. It starts
// that search at the newline of the opening line, which the opening pattern
// above has already consumed — so `^---` is the same delimiter seen from here,
// and without it an empty block (`---` on two adjacent lines) would look
// unclosed.
const FRONTMATTER_CLOSE_PATTERN = /^---|\r?\n---/;
const LEADING_BLANK_LINE_PATTERN = /^[^\S\r\n]*\r?\n/;

function stripSkillFrontmatter(fileContent: string): string {
  let content = fileContent;
  // A loop, not a single pass: the parser takes only the leading block, so a
  // second one written immediately behind the first would be left leading the
  // check's body. A block further down is ordinary content and the loop stops
  // before it.
  for (;;) {
    const opening = FRONTMATTER_OPEN_PATTERN.exec(content);
    if (!opening) {
      return content;
    }
    const rest = content.slice(opening[0].length);
    const closing = FRONTMATTER_CLOSE_PATTERN.exec(rest);
    if (!closing) {
      // Nothing closes the fence, so this is prose under a horizontal rule and
      // only the rule itself goes. Reading it as frontmatter would leave an
      // empty body, and the warning on the generate side tells people to import
      // this file precisely to keep what it holds.
      return rest;
    }
    content = rest.slice(closing.index + closing[0].length).replace(LEADING_BLANK_LINE_PATTERN, "");
  }
}

function handWrittenWarning({
  filePath,
  displayName,
  toolTarget,
}: {
  filePath: string;
  displayName: string;
  toolTarget: ToolTarget;
}): string {
  const dirName = basename(dirname(filePath));
  return (
    `${displayName} checks: ${filePath} holds instructions rulesync did not write, so it is ` +
    `left as it is and no checks were generated into it. Run ` +
    `\`rulesync import --targets ${toolTarget} --features checks\` to bring them into ` +
    `\`.rulesync/checks/\` and then delete the file, so the next generate writes it back ` +
    `from there; delete it outright if you no longer want it, or rename the directory if ` +
    `it is an ordinary skill rather than review guidelines. Importing alone leaves this ` +
    `file as it is, so it keeps blocking generation until it is gone. A rulesync skill ` +
    `named \`${dirName}\` is no longer generated here — ` +
    `Factory's reviewer reads this path, so the checks feature owns it — but a directory ` +
    `an older rulesync wrote can still be sitting there.`
  );
}

const withReview = ({
  check,
  review,
  name = checkStem(check),
}: {
  check: RulesyncCheck;
  review: Review | "both";
  name?: string;
}): RulesyncCheck =>
  new RulesyncCheck({
    outputRoot: check.getOutputRoot(),
    relativeDirPath: check.getRelativeDirPath(),
    relativeFilePath: `${name}.md`,
    frontmatter: { ...check.getFrontmatter(), factorydroid: { review } },
    body: check.getBody(),
  });

/**
 * Checks adapter for Factory Droid's review guidelines
 * (`.factory/skills/review-guidelines/SKILL.md`).
 *
 * Factory's automated code review has no dedicated instruction file: it reads
 * "repository-specific review guidelines" from a skill named
 * `review-guidelines` and injects them into every review run. That makes the
 * output a single aggregated file like Cursor Bugbot's and Rovo Dev's, so every
 * `.rulesync/checks/*.md` targeting Factory Droid collapses into it via the
 * `fromRulesyncChecks` below, each check written as a marked section (see `aggregated-check-file.ts` for the marker convention the
 * three aggregated adapters share).
 *
 * Factory's Security Review reads a skill of its own the same way,
 * `security-review-guidelines`, and only that one: a check goes to it, or to
 * both, with `factorydroid.review`.
 *
 * Each file starts with the frontmatter Factory requires of a skill, since an
 * invalid skill is ignored. It is always the same block, which is how the file
 * is still told from a hand-written one (see
 * {@link withoutGeneratedFrontmatter}). Files an earlier rulesync wrote without
 * it are recognized too.
 *
 * Droid reads the sections as free prose, so a check's `severity` and `tools`
 * have no equivalent there: they are not written and do not come back on
 * import. Neither does `description` whenever the check also has a body.
 *
 * Project scope only — the reviewer runs against a repository and reads the
 * file out of it, so there is no user-level equivalent to write.
 *
 * The output lives inside the same `.factory/skills/` tree the `skills` feature
 * writes, so a user-authored `review-guidelines` skill collides with it. The
 * path has one owner rather than a merge rule, and the owner is this feature:
 * generating leaves a file holding anything rulesync did not write untouched —
 * the `skip` policy below — and the base's `canDeleteAuxiliaryFiles` refuses to
 * remove one.
 * Their content is somebody's own writing and rulesync cannot reconstruct it,
 * so neither direction guesses. That is stricter than Cursor Bugbot's
 * replace-and-warn, and deliberately: `.cursor/BUGBOT.md` is a path only the
 * reviewer reads, so rewriting it replaces review instructions with review
 * instructions, while a file here may be an ordinary skill written for Droid's
 * skill loader that has nothing to do with reviews.
 *
 * @see https://docs.factory.com/automations/code-review-ci
 * @see https://docs.factory.com/automations/security-review#custom-guidelines
 */
export class FactorydroidCheck extends AggregatedToolCheck {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCheckSettablePaths {
    return {
      relativeDirPath: FACTORYDROID_REVIEW_GUIDELINES_DIR_PATH,
      relativeFilePath: SKILL_FILE_NAME,
      additionalFiles: [
        { relativeDirPath: guidelinesDirPath("security"), relativeFilePath: SKILL_FILE_NAME },
      ],
    };
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath = FACTORYDROID_REVIEW_GUIDELINES_DIR_PATH,
    global = false,
  }: ToolCheckFromFileParams): Promise<FactorydroidCheck> {
    return new FactorydroidCheck({
      outputRoot,
      relativeDirPath,
      relativeFilePath: SKILL_FILE_NAME,
      fileContent:
        (await readFileContentOrNull(join(outputRoot, relativeDirPath, SKILL_FILE_NAME))) ?? "",
      global,
    });
  }

  static override async canDeleteAuxiliaryFiles({
    outputRoot,
    relativeDirPath = FACTORYDROID_REVIEW_GUIDELINES_DIR_PATH,
  }: {
    outputRoot: string;
    relativeDirPath?: string;
  }): Promise<boolean> {
    const fileContent = await readFileContentOrNull(
      join(outputRoot, relativeDirPath, SKILL_FILE_NAME),
    );
    return (
      fileContent === null ||
      isOnlyGeneratedSections(
        withoutGeneratedFrontmatter(fileContent, reviewOfDirPath(relativeDirPath)),
      )
    );
  }

  static override async fromRulesyncChecks({
    outputRoot = process.cwd(),
    rulesyncChecks,
    global = false,
    logger,
  }: ToolCheckFromRulesyncChecksParams): Promise<FactorydroidCheck[]> {
    const checks = rulesyncChecks.map((check) => ({ check, reviews: reviewsOf(check, logger) }));
    const files: FactorydroidCheck[] = [];
    for (const review of REVIEWS) {
      const reviewChecks = checks
        .filter(({ reviews }) => reviews.includes(review))
        .map(({ check }) => check);
      if (reviewChecks.length === 0) continue;

      const relativeDirPath = guidelinesDirPath(review);
      const filePath = join(outputRoot, relativeDirPath, SKILL_FILE_NAME);
      const existingContent = (await readFileContentOrNull(filePath)) ?? "";
      if (hasHandWrittenPreamble(withoutGeneratedFrontmatter(existingContent, review))) {
        const { displayName, toolTarget } = this.getAggregatedCheckConfig();
        logger?.warn(handWrittenWarning({ filePath, displayName, toolTarget }));
        continue;
      }
      files.push(
        new FactorydroidCheck({
          outputRoot,
          relativeDirPath,
          relativeFilePath: SKILL_FILE_NAME,
          fileContent: `${generatedFrontmatter(review)}\n\n${renderCheckFile(reviewChecks)}`,
          global,
        }),
      );
    }
    return files;
  }

  override toRulesyncChecks(): RulesyncCheck[] {
    const review = reviewOfDirPath(this.getRelativeDirPath());
    const checks = splitCheckFile({
      fileContent: stripSkillFrontmatter(this.getFileContent()),
      fallbackName: GUIDELINES[review].dirName,
    });
    return review === "code" ? checks : checks.map((check) => withReview({ check, review }));
  }

  /**
   * Make one check of a section both files hold with the same text. Sections
   * that only share the name are two checks, so the security one is renamed.
   *
   * An import overwrites the sources, which say more than the files do
   * (`targets`, `severity`). One is usually run for a hand-written file that
   * blocks generation, so beside such a file the checks found only in a
   * generated one are left out.
   */
  static importToolChecks({
    toolChecks,
    overwritesSources,
    logger,
  }: {
    toolChecks: ToolCheck[];
    overwritesSources: boolean;
    logger?: Logger;
  }): RulesyncCheck[] {
    const files = toolChecks
      .map((file) => ({ checks: file.toRulesyncChecks(), isGenerated: isGeneratedFile(file) }))
      .filter(({ checks }) => checks.length > 0);
    const handWrittenNames = new Set(
      files.filter((file) => !file.isGenerated).flatMap((file) => file.checks.map(checkStem)),
    );
    const leavesOut = (name: string) =>
      overwritesSources && handWrittenNames.size > 0 && !handWrittenNames.has(name);

    const result = new Map<string, RulesyncCheck>();
    const used = new Set(files.flatMap((file) => file.checks.map(checkStem)));
    const leftOut = new Set<string>();
    for (const check of files.flatMap((file) => file.checks)) {
      const name = checkStem(check);
      const earlier = result.get(name);
      if (leavesOut(name)) {
        leftOut.add(name);
      } else if (earlier === undefined) {
        result.set(name, check);
      } else if (earlier.getBody() === check.getBody()) {
        result.set(name, withReview({ check, review: "both" }));
      } else {
        const renamed = uniqueCheckName({ preferred: `${name}-security`, used });
        warnWithFallback(
          logger,
          `Factory Droid checks: both guidelines files hold a check ${quoteValueForWarning(name)} ` +
            `with different text, so the security one is imported as ${quoteValueForWarning(renamed)}.`,
        );
        result.set(renamed, withReview({ check, review: "security", name: renamed }));
      }
    }
    if (leftOut.size > 0) {
      warnWithFallback(
        logger,
        `Factory Droid checks: not importing ${[...leftOut].map((name) => quoteValueForWarning(name)).join(", ")}, found only in a ` +
          `guidelines file that rulesync generated, to keep the settings of the checks it was ` +
          `generated from. If those are gone, move the hand-written guidelines file away and ` +
          `import again.`,
      );
    }
    return [...result.values()];
  }

  protected static override getAggregatedCheckConfig(): AggregatedToolCheckConfig {
    return {
      displayName: "Factory Droid",
      toolTarget: "factorydroid",
      // The skill's own name: an import that finds no marked section attributes
      // the whole file to one check named after it.
      fallbackCheckName: FACTORYDROID_REVIEW_GUIDELINES_DIR_NAME,
      // Stricter than Cursor Bugbot's replace-and-warn, and deliberately: a
      // file here may be an ordinary skill written for Droid's skill loader
      // that has nothing to do with reviews.
      handWrittenPreamble: "skip",
      handWrittenWarning,
      // The only aggregated adapter that needs one: this path can also hold a
      // hand-authored skill, and a skill carries frontmatter.
      transformImportedContent: stripSkillFrontmatter,
    };
  }
}
