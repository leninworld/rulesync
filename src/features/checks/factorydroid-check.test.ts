import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FACTORYDROID_REVIEW_GUIDELINES_DIR_PATH } from "../../constants/factorydroid-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, readFileContentOrNull, writeFileContent } from "../../utils/file.js";
import { FactorydroidCheck } from "./factorydroid-check.js";
import { RulesyncCheck } from "./rulesync-check.js";

const GUIDELINES_DIR = join(".factory", "skills", "review-guidelines");
const SECURITY_DIR = join(".factory", "skills", "security-review-guidelines");

const checkOf = ({
  name,
  body,
  description,
  review,
}: {
  name: string;
  body: string;
  description?: string;
  review?: string;
}): RulesyncCheck =>
  new RulesyncCheck({
    outputRoot: ".",
    relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
    relativeFilePath: `${name}.md`,
    frontmatter: {
      targets: ["*"],
      ...(description !== undefined && { description }),
      ...(review !== undefined && { factorydroid: { review } }),
    },
    body,
  });

describe("FactorydroidCheck", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const writeGuidelines = async (content: string, dir = GUIDELINES_DIR): Promise<void> => {
    await ensureDir(join(testDir, dir));
    await writeFileContent(join(testDir, dir, SKILL_FILE_NAME), content);
  };
  const generate = (rulesyncChecks: RulesyncCheck[], logger = createMockLogger()) =>
    FactorydroidCheck.fromRulesyncChecks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
      rulesyncChecks,
      logger,
    });

  describe("the security review", () => {
    it("writes each check to the reviews its factorydroid.review names", async () => {
      const logger = createMockLogger();
      const files = await generate(
        [
          checkOf({ name: "a", body: "A." }),
          checkOf({ name: "b", body: "B.", review: "security" }),
          checkOf({ name: "c", body: "C.", review: "both" }),
          checkOf({ name: "d", body: "D.", review: "other" }),
        ],
        logger,
      );

      expect(files.map((file) => file.getRelativeDirPath())).toEqual([
        GUIDELINES_DIR,
        SECURITY_DIR,
      ]);
      const [code, security] = files.map((file) => file.getFileContent());
      expect(code!.match(/^## .$/gm)).toEqual(["## a", "## c", "## d"]);
      expect(security!.match(/^## .$/gm)).toEqual(["## b", "## c"]);
      expect(security).toMatch(/^---\nname: security-review-guidelines\ndescription: /);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"d" is "other"'));
    });

    it("leaves only the hand-written one of the two files alone", async () => {
      await writeGuidelines("Ours.\n", SECURITY_DIR);
      const logger = createMockLogger();

      const files = await generate([checkOf({ name: "a", body: "A.", review: "both" })], logger);

      expect(files.map((file) => file.getRelativeDirPath())).toEqual([GUIDELINES_DIR]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("named `security-review-guidelines`"),
      );
      const canDelete = (relativeDirPath: string) =>
        FactorydroidCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir, relativeDirPath });
      expect(await canDelete(SECURITY_DIR)).toBe(false);
      expect(await canDelete(GUIDELINES_DIR)).toBe(true);
    });

    it("joins a check of both files on import and keeps different ones apart", () => {
      const load = (relativeDirPath: string, fileContent: string) =>
        new FactorydroidCheck({
          outputRoot: testDir,
          relativeDirPath,
          relativeFilePath: SKILL_FILE_NAME,
          fileContent,
        });
      const section = (name: string, body: string) =>
        `<!-- rulesync:check:${name} -->\n## ${name}\n\n${body}\n\n`;

      const logger = createMockLogger();
      const merged = FactorydroidCheck.importToolChecks({
        toolChecks: [
          load(GUIDELINES_DIR, section("same", "S.") + section("diff", "One.")),
          load(SECURITY_DIR, section("same", "S.") + section("diff", "Two.") + section("x", "X.")),
        ],
        overwritesSources: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('imported as "diff-security"'),
      );

      expect(
        merged.map((check) => [
          check.getRelativeFilePath(),
          check.getBody(),
          check.getFrontmatter().factorydroid,
        ]),
      ).toEqual([
        ["same.md", "S.", { review: "both" }],
        ["diff.md", "One.", undefined],
        ["diff-security.md", "Two.", { review: "security" }],
        ["x.md", "X.", { review: "security" }],
      ]);
    });
  });

  it("imports only the hand-written file beside a generated one", async () => {
    const [generated] = await generate([checkOf({ name: "a", body: "A." })]);
    const handWritten = new FactorydroidCheck({
      outputRoot: testDir,
      relativeDirPath: SECURITY_DIR,
      relativeFilePath: SKILL_FILE_NAME,
      fileContent: "---\nname: security-review-guidelines\ndescription: Mine\n---\n\nOurs.\n",
    });
    const logger = createMockLogger();

    const toolChecks = [generated!, handWritten];
    const checks = FactorydroidCheck.importToolChecks({
      toolChecks,
      overwritesSources: true,
      logger,
    });

    expect(checks.map((check) => check.getRelativeFilePath())).toEqual([
      "security-review-guidelines.md",
    ]);
    expect(checks[0]!.getFrontmatter().factorydroid).toEqual({ review: "security" });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('not importing "a", found only in a guidelines file'),
    );
    // A conversion overwrites no source, so it reads both.
    expect(
      FactorydroidCheck.importToolChecks({ toolChecks, overwritesSources: false, logger }),
    ).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps a check of both files when text was added to one of them", async () => {
    const [code, security] = await generate([
      checkOf({ name: "x", body: "X.", review: "both" }),
      checkOf({ name: "y", body: "Y.", review: "security" }),
    ]);
    const importWith = (codeContent: string) =>
      FactorydroidCheck.importToolChecks({
        toolChecks: [
          new FactorydroidCheck({
            outputRoot: testDir,
            relativeDirPath: GUIDELINES_DIR,
            relativeFilePath: SKILL_FILE_NAME,
            fileContent: codeContent,
          }),
          security!,
        ],
        overwritesSources: true,
        logger: createMockLogger(),
      }).map((check) => [
        check.getRelativeFilePath(),
        check.getBody(),
        check.getFrontmatter().factorydroid,
      ]);
    const edited = code!.getFileContent().replace("<!--", "Intro.\n\n<!--");

    expect(importWith(edited)).toEqual([
      ["review-guidelines.md", "Intro.", undefined],
      ["x.md", "X.", { review: "both" }],
    ]);
    expect(importWith(edited.replace("X.", "Edited."))).toEqual([
      ["review-guidelines.md", "Intro.", undefined],
      ["x.md", "Edited.", undefined],
      ["x-security.md", "X.", { review: "security" }],
    ]);
    // A blank file is not a hand-written one.
    expect(importWith("").map(([name]) => name)).toEqual(["x.md", "y.md"]);
  });

  it("recognizes a generated file with a byte order mark", async () => {
    const checks = [checkOf({ name: "a", body: "A." })];
    const [file] = await generate(checks);
    await writeGuidelines(`\uFEFF${file!.getFileContent()}`);

    expect(await generate(checks)).toHaveLength(1);
  });

  it.each(["\n", "\r\n"])(
    "treats the file it wrote as generated with line ending %j",
    async (eol) => {
      const checks = [checkOf({ name: "a", body: "A." })];
      const [file] = await generate(checks);
      await writeGuidelines(file!.getFileContent().replaceAll("\n", eol));

      expect(await generate(checks)).toHaveLength(1);
      expect(await FactorydroidCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(true);
    },
  );

  it("protects text below the generated frontmatter", async () => {
    await writeGuidelines(
      "---\nname: review-guidelines\ndescription: Repository-specific rules for code review.\n---\n\nOurs.\n",
    );

    expect(await generate([checkOf({ name: "a", body: "A." })])).toEqual([]);
    expect(await FactorydroidCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(false);
  });

  describe("getSettablePaths", () => {
    it("should point at the two guidelines skills in both scopes", () => {
      const additionalFiles = [
        { relativeDirPath: SECURITY_DIR, relativeFilePath: SKILL_FILE_NAME },
      ];
      expect(FactorydroidCheck.getSettablePaths()).toEqual({
        relativeDirPath: GUIDELINES_DIR,
        relativeFilePath: SKILL_FILE_NAME,
        additionalFiles,
      });
      expect(FactorydroidCheck.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: GUIDELINES_DIR,
        relativeFilePath: SKILL_FILE_NAME,
        additionalFiles,
      });
    });
  });

  describe("fromRulesyncChecks", () => {
    it("should aggregate every check into one skill file", async () => {
      const [check] = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          checkOf({ name: "hooks-rules", body: "Flag React hooks rules violations." }),
          checkOf({ name: "public-types", body: "Flag missing types on public APIs." }),
        ],
      });

      const content = check!.getFileContent();
      // Factory ignores a skill without a name and a description.
      expect(content).toMatch(
        /^---\nname: review-guidelines\ndescription: Repository-specific rules for code review\.\n---\n\n<!--/,
      );
      expect(content).toContain("<!-- rulesync:check:hooks-rules -->");
      expect(content).toContain("## hooks-rules");
      expect(content).toContain("Flag React hooks rules violations.");
      expect(content).toContain("Flag missing types on public APIs.");
      expect(check!.getRelativeDirPath()).toBe(GUIDELINES_DIR);
      expect(check!.getRelativeFilePath()).toBe(SKILL_FILE_NAME);
    });

    it("should fall back to the description when a check has no body", async () => {
      const [check] = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [checkOf({ name: "typing", body: "", description: "No any." })],
      });

      expect(check!.getFileContent()).toContain("No any.");
    });

    it("should write nothing when no check targets Factory Droid", async () => {
      expect(
        await FactorydroidCheck.fromRulesyncChecks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
          rulesyncChecks: [],
        }),
      ).toEqual([]);
    });

    it("should leave a hand-authored review-guidelines skill in place", async () => {
      const handWritten = "---\nname: review-guidelines\n---\n\nOur own guidelines.\n";
      await writeGuidelines(handWritten);
      const logger = createMockLogger();

      const generated = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [checkOf({ name: "hooks-rules", body: "Flag hooks violations." })],
        logger,
      });

      // The path has one owner, and a file somebody hand-wrote there holds
      // review prose rulesync cannot rebuild: nothing is written and the
      // warning points at `rulesync import`.
      expect(generated).toEqual([]);
      expect(
        await readFileContentOrNull(
          join(testDir, FACTORYDROID_REVIEW_GUIDELINES_DIR_PATH, SKILL_FILE_NAME),
        ),
      ).toBe(handWritten);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("rulesync did not write"));
      // Importing copies the text out but leaves this file alone, so saying
      // "import it" on its own would send people round a loop that never ends.
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("and then delete the file"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("keeps blocking generation"),
      );
      // The tool's own name and target come from this adapter's config rather
      // than from a literal in the message, so the message is read back whole.
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Factory Droid checks:"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("--targets factorydroid"));
    });

    it("should stay quiet when the existing file is only generated sections", async () => {
      const [generated] = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [checkOf({ name: "hooks-rules", body: "Flag hooks violations." })],
      });
      await writeGuidelines(generated!.getFileContent());
      const logger = createMockLogger();

      await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [checkOf({ name: "hooks-rules", body: "Flag hooks violations." })],
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("canDeleteAuxiliaryFiles", () => {
    it("should allow deletion when the file does not exist", async () => {
      expect(await FactorydroidCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(true);
    });

    it("should refuse deletion when a user authored the skill by hand", async () => {
      await writeGuidelines("Our own guidelines.\n");

      expect(await FactorydroidCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(false);
    });

    it("should allow deletion when the file is only generated sections", async () => {
      const [generated] = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [checkOf({ name: "hooks-rules", body: "Flag hooks violations." })],
      });
      await writeGuidelines(generated!.getFileContent());

      expect(await FactorydroidCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(true);
    });
  });

  describe("toRulesyncChecks", () => {
    it("should split generated sections back into one check each", async () => {
      const [generated] = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          checkOf({ name: "hooks-rules", body: "Flag React hooks rules violations." }),
          checkOf({ name: "public-types", body: "Flag missing types on public APIs." }),
        ],
      });
      await writeGuidelines(generated!.getFileContent());

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      expect(imported.map((check) => check.getRelativeFilePath())).toEqual([
        "hooks-rules.md",
        "public-types.md",
      ]);
      expect(imported[0]!.getBody()).toBe("Flag React hooks rules violations.");
      expect(imported[0]!.getFrontmatter().targets).toEqual(["*"]);
    });

    it("should import a hand-written skill as a single review-guidelines check", async () => {
      await writeGuidelines("Additional checks for this codebase:\n- Prisma query performance\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      expect(imported).toHaveLength(1);
      expect(imported[0]!.getRelativeFilePath()).toBe("review-guidelines.md");
      expect(imported[0]!.getBody()).toContain("Prisma query performance");
    });

    it("should drop a hand-authored skill's frontmatter", async () => {
      await writeGuidelines(
        "---\nname: review-guidelines\nseverity: bogus\n---\n\nCheck Prisma queries.\n",
      );

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // Skill metadata is not review prose, and `severity: bogus` would fail
      // the checks schema on the very file rulesync had just written.
      expect(imported).toHaveLength(1);
      expect(imported[0]!.getBody()).toBe("Check Prisma queries.");
      expect(imported[0]!.getFrontmatter()).toEqual({ targets: ["*"] });
    });

    it("should drop a frontmatter block whose YAML does not parse", async () => {
      await writeGuidelines("---\nname: [unclosed\n---\n\nCheck Prisma queries.\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // Writing the check back out re-parses whatever leads the body, so a
      // block left in place would make the import throw.
      expect(imported[0]!.getBody()).toBe("Check Prisma queries.");
    });

    it("should keep prose under a fence nothing closes", async () => {
      await writeGuidelines("---\n\n# Guidelines\n\nCheck Prisma queries.\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // Reading an unclosed fence as frontmatter would empty the file, and the
      // generate-side warning sends people here to keep what it holds.
      expect(imported).toHaveLength(1);
      expect(imported[0]!.getBody()).toContain("# Guidelines");
      expect(imported[0]!.getBody()).toContain("Check Prisma queries.");
    });

    it("should drop a block whose closing delimiter carries trailing text", async () => {
      await writeGuidelines("---\nname: [unclosed\n---extra\nCheck Prisma queries.\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // The frontmatter parser closes the block at the first `\n---` whatever follows it on
      // that line, so the strip has to end there too or the broken YAML stays.
      expect(imported[0]!.getBody()).toBe("extra\nCheck Prisma queries.");
    });

    it("should drop a block whose delimiter carries a language name", async () => {
      await writeGuidelines("---yaml\nseverity: bogus\n---\n\nCheck Prisma queries.\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // The frontmatter parser reads the rest of that line as a language name and parses
      // the block, so a `---yaml` fence left in place leaks its keys too.
      expect(imported[0]!.getBody()).toBe("Check Prisma queries.");
      expect(imported[0]!.getFrontmatter()).toEqual({ targets: ["*"] });
    });

    it("should drop an empty frontmatter block", async () => {
      await writeGuidelines("---\n---\n\nCheck Prisma queries.\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // The frontmatter parser looks for the closing `\n---` from the newline of the
      // opening line, so two adjacent delimiters are an empty block rather
      // than a fence nothing closes.
      expect(imported[0]!.getBody()).toBe("Check Prisma queries.");
      expect(imported[0]!.getFrontmatter()).toEqual({ targets: ["*"] });
    });

    it("should drop an empty frontmatter block written with CRLF", async () => {
      await writeGuidelines("---\r\n---\r\n\r\nCheck Prisma queries.\r\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      expect(imported[0]!.getBody()).toBe("Check Prisma queries.");
    });

    it("should keep a horizontal rule of four or more dashes", async () => {
      await writeGuidelines("----------\n\nCheck Prisma queries.\n");

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // The frontmatter parser stops at a fourth dash, so this is content, not a fence.
      expect(imported[0]!.getBody()).toContain("----------");
    });

    it("should drop a block written immediately behind the first", async () => {
      await writeGuidelines(
        "---\nname: review-guidelines\n---\n---\nseverity: bogus\n---\nRule.\n",
      );

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      // A second adjacent block would otherwise be left leading the check's
      // body, so it goes too.
      expect(imported[0]!.getBody()).toBe("Rule.");
      expect(imported[0]!.getFrontmatter()).toEqual({ targets: ["*"] });
    });

    it("should round-trip a body that contains a marker line", async () => {
      const body = "Example:\n\n<!-- rulesync:check:example -->";
      const [generated] = await FactorydroidCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [checkOf({ name: "docs", body })],
      });
      await writeGuidelines(generated!.getFileContent());

      const imported = (
        await FactorydroidCheck.fromFile({
          outputRoot: testDir,
          relativeFilePath: SKILL_FILE_NAME,
        })
      ).toRulesyncChecks();

      expect(imported).toHaveLength(1);
      expect(imported[0]!.getBody()).toBe(body);
    });

    it("should throw from toRulesyncCheck when the file is empty", async () => {
      const check = await FactorydroidCheck.fromFile({
        outputRoot: testDir,
        relativeFilePath: SKILL_FILE_NAME,
      });

      expect(() => check.toRulesyncCheck()).toThrow(/No check instructions found/);
    });
  });

  describe("isTargetedByRulesyncCheck", () => {
    it("should respect the targets list", () => {
      const targeted = new RulesyncCheck({
        outputRoot: ".",
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        relativeFilePath: "a.md",
        frontmatter: { targets: ["factorydroid"] },
        body: "b",
      });
      const notTargeted = new RulesyncCheck({
        outputRoot: ".",
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        relativeFilePath: "b.md",
        frontmatter: { targets: ["cursor"] },
        body: "b",
      });

      expect(FactorydroidCheck.isTargetedByRulesyncCheck(targeted)).toBe(true);
      expect(FactorydroidCheck.isTargetedByRulesyncCheck(notTargeted)).toBe(false);
    });
  });

  describe("fromRulesyncCheck", () => {
    it("should refuse per-check conversion", () => {
      expect(() =>
        FactorydroidCheck.fromRulesyncCheck({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
          rulesyncCheck: checkOf({ name: "a", body: "b" }),
        }),
      ).toThrow(/fromRulesyncChecks/);
    });
  });

  describe("forDeletion", () => {
    it("should build an empty instance at the given path", () => {
      const check = FactorydroidCheck.forDeletion({
        outputRoot: testDir,
        relativeDirPath: GUIDELINES_DIR,
        relativeFilePath: SKILL_FILE_NAME,
      });

      expect(check.getFileContent()).toBe("");
      expect(check.validate()).toEqual({ success: true, error: null });
    });
  });
});
