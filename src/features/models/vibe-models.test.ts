import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import {
  CREDENTIAL_BASE_URLS,
  expectRefusedBaseUrlWarnings,
  rulesyncModelsFixture,
  warnedMessages,
} from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { VibeModels } from "./vibe-models.js";

const LOCAL_PROVIDER = {
  name: "local",
  api_base: "http://127.0.0.1:5678/v1",
  api_key_env_var: "LOCAL_MODELS_KEY",
  api_style: "openai",
  backend: "generic",
};
const LOCAL_MODEL = {
  name: "ollama/qwen3-coder:30b",
  provider: "local",
  alias: "local/qwen3-coder",
  display_name: "Qwen3 Coder 30B",
  max_context_length: 131072,
  max_output_tokens: 16384,
  supports_images: false,
};
const API = "https://p.example/v1";

describe("Vibe models mapping", () => {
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

  const writeConfig = (config: Record<string, unknown>, path = "config.toml") =>
    writeFileContent(join(testDir, ".vibe", path), smolToml.stringify(config));

  const generateContent = async ({
    source,
    logger = createMockLogger(),
    global = false,
  }: {
    source?: unknown;
    logger?: ReturnType<typeof createMockLogger>;
    global?: boolean;
  } = {}): Promise<string> =>
    (
      await VibeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, source),
        logger,
        global,
      })
    ).getFileContent();

  const generate = async (params: Parameters<typeof generateContent>[0] = {}) =>
    JSON.parse(JSON.stringify(smolToml.parse(await generateContent(params))));

  const load = (logger = createMockLogger(), global = false) =>
    VibeModels.fromFile({ outputRoot: testDir, logger, global });

  const importModels = async (logger = createMockLogger(), global = false) =>
    (await load(logger, global)).toRulesyncModels().getJson();

  it("writes providers, models and the default, and keeps every other setting", async () => {
    const other = {
      theme: "dark",
      mcp_servers: [{ name: "s", transport: "stdio", command: "x" }],
      tools: { bash: { permission: "ask" } },
    };
    await writeConfig(other);

    expect(await generate()).toEqual({
      ...other,
      providers: [LOCAL_PROVIDER],
      models: [LOCAL_MODEL],
      active_model: "local/qwen3-coder",
    });
  });

  it("writes the same content again over its own output", async () => {
    const first = await generateContent();
    await writeFileContent(join(testDir, ".vibe", "config.toml"), first);
    const logger = createMockLogger();

    expect(await generateContent({ logger })).toBe(first);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("maps packages to API styles and backends, and skips what it cannot map", async () => {
    const logger = createMockLogger();
    const { providers } = await generate({
      logger,
      source: {
        providers: {
          plain: { api: API },
          responses: { npm: "@ai-sdk/openai", api: API, env: ["A", "B"] },
          eu: { npm: "@ai-sdk/mistral", api: API },
          mistral: { api: API },
          claude: { npm: "@ai-sdk/anthropic", api: API },
          google: { npm: "@ai-sdk/google", api: API },
          noApi: { models: { m: { id: "m" } } },
          braced: { api: "https://${HOST}/v1" },
          bare: { api: "https://$HOST/v1" },
          env: { api: "{env:BASE_URL}" },
          "a/b": { api: API },
        },
      },
    });

    expect(providers).toEqual([
      { name: "plain", api_base: API, api_style: "openai", backend: "generic" },
      {
        name: "responses",
        api_base: API,
        api_key_env_var: "A",
        api_style: "openai-responses",
        backend: "generic",
      },
      { name: "eu", api_base: API, backend: "mistral" },
      { name: "mistral", api_base: API, backend: "mistral" },
    ]);
    const messages = warnedMessages(logger);
    expect(messages).toHaveLength(7);
    for (const id of ["claude", "google", "noApi", "braced", "bare", "env", "a/b"]) {
      expect(messages.filter((message) => message.includes(`provider "${id}"`))).toHaveLength(1);
    }
  });

  it("maps prices, limits and image input, and leaves out values Vibe refuses", async () => {
    const { models } = await generate({
      source: {
        providers: {
          p: {
            api: API,
            models: {
              full: {
                id: "full",
                modalities: { input: ["text", "image"] },
                cost: { input: 0.5, output: 2, cache_read: 0.05, cache_write: 1 },
                temperature: true,
                reasoning: true,
              },
              odd: { id: "odd", limit: { context: 0, output: -1 }, cost: { input: -1 } },
            },
          },
        },
      },
    });

    expect(models).toEqual([
      {
        name: "full",
        provider: "p",
        alias: "p/full",
        supports_images: true,
        input_price: 0.5,
        output_price: 2,
        cached_input_price: 0.05,
      },
      { name: "odd", provider: "p", alias: "p/odd" },
    ]);
  });

  it("merges by name and alias, keeping undeclared entries and unmapped fields", async () => {
    const otherProvider = { name: "other", api_base: "https://other.example/v1" };
    const otherModel = { name: "mine", provider: "other", alias: "mine" };
    const tuning = { alias: "mistral-large-4-0", thinking: "low" };
    await writeConfig({
      providers: [
        otherProvider,
        {
          ...LOCAL_PROVIDER,
          // Only the trailing slash differs, so the endpoint is the same.
          api_base: "http://127.0.0.1:5678/v1/",
          env_http_headers: { "x-project": "PROJECT" },
          tool_result_images: false,
        },
      ],
      models: [
        otherModel,
        tuning,
        {
          ...LOCAL_MODEL,
          display_name: "Old",
          input_price: 3,
          thinking: "high",
          thinking_levels: ["low", "high"],
          max_images: 4,
        },
      ],
    });
    const logger = createMockLogger();

    const { providers, models } = await generate({ logger });

    expect(providers).toEqual([
      otherProvider,
      {
        ...LOCAL_PROVIDER,
        env_http_headers: { "x-project": "PROJECT" },
        tool_result_images: false,
      },
    ]);
    expect(models).toEqual([
      otherModel,
      tuning,
      { ...LOCAL_MODEL, thinking: "high", thinking_levels: ["low", "high"], max_images: 4 },
    ]);
    const messages = warnedMessages(logger);
    expect(messages).toEqual([
      expect.stringContaining("updating model(s) in config.toml with the generated entries"),
      expect.stringContaining("updating provider(s) in config.toml with the generated entries"),
    ]);
    expect(messages[0]).toContain('"local/qwen3-coder"');
    expect(messages[1]).toContain('"local"');
  });

  it("drops the fields that may hold a credential when the endpoint changes", async () => {
    await writeConfig({
      providers: [
        {
          ...LOCAL_PROVIDER,
          api_base: "https://old.example/v1",
          credential_command: ["print-token", "LITERAL"],
          extra_headers: { authorization: "LITERAL" },
          env_http_headers: { "x-key": "OLD_KEY" },
          reasoning_field_name: "reasoning",
        },
      ],
    });
    const logger = createMockLogger();

    const { providers } = await generate({ logger });

    expect(providers).toEqual([{ ...LOCAL_PROVIDER, reasoning_field_name: "reasoning" }]);
    const messages = warnedMessages(logger);
    expect(messages[0]).toContain(
      "loses the `credential_command`, `extra_headers`, `env_http_headers`",
    );
    expect(messages.join("\n")).not.toContain("LITERAL");
  });

  it("warns when a kept credential_command overrides the key variable", async () => {
    await writeConfig({ providers: [{ ...LOCAL_PROVIDER, credential_command: ["print-token"] }] });
    const logger = createMockLogger();

    const { providers } = await generate({ logger });

    expect(providers).toEqual([{ ...LOCAL_PROVIDER, credential_command: ["print-token"] }]);
    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining("keeps its `credential_command`, which Vibe uses instead of"),
    ]);
  });

  it("keeps a models table in its form", async () => {
    await writeConfig({
      models: {
        "mistral-large-4-0": { thinking: "low" },
        "local/qwen3-coder": { thinking: "high" },
      },
    });

    expect((await generate()).models).toEqual({
      "mistral-large-4-0": { thinking: "low" },
      "local/qwen3-coder": { ...LOCAL_MODEL, thinking: "high" },
    });
  });

  it.each([
    [{ providers: { local: {} } }, "`providers` is not an array"],
    [{ models: "x" }, "`models` is neither an array nor a table"],
  ])("refuses to replace %j", async (config, message) => {
    await writeConfig(config);
    await expect(generate()).rejects.toThrow(message);
  });

  it.each([
    ["a model key", { provider: "p", model: "key" }, "p/key"],
    ["a model id", { provider: "p", model: "vendor/id" }, "p/key"],
    ["a built-in Mistral model", { provider: "mistral", model: "devstral" }, "devstral"],
    ["an undeclared model", { provider: "p", model: "other" }, undefined],
    ["an undeclared provider", { provider: "openai", model: "gpt" }, undefined],
    ["a skipped provider", { provider: "claude", model: "c" }, undefined],
  ])("writes the default for %s", async (_case, defaultValue, expected) => {
    const logger = createMockLogger();
    const config = await generate({
      logger,
      source: {
        providers: {
          p: { api: API, models: { key: { id: "vendor/id" } } },
          claude: { npm: "@ai-sdk/anthropic", api: API, models: { c: { id: "c" } } },
        },
        default: defaultValue,
      },
    });

    expect(config.active_model).toBe(expected);
    expect(
      warnedMessages(logger).filter((message) => message.includes("not writing the default model")),
    ).toHaveLength(expected === undefined ? 1 : 0);
  });

  it("uses the vibe block of the source and writes nothing without content", async () => {
    const source = {
      providers: {},
      vibe: { providers: { p: { api: API, models: { m: { id: "m" } } } } },
    };
    expect((await generate({ source })).models).toEqual([
      { name: "m", provider: "p", alias: "p/m" },
    ]);
    expect(await generateContent({ source: { providers: {} } })).toBe("");
  });

  it("imports what it writes", async () => {
    await writeFileContent(join(testDir, ".vibe", "config.toml"), await generateContent());
    const logger = createMockLogger();

    expect(await importModels(logger)).toEqual({
      providers: {
        local: {
          api: "http://127.0.0.1:5678/v1",
          env: ["LOCAL_MODELS_KEY"],
          npm: "@ai-sdk/openai-compatible",
          models: {
            "qwen3-coder": {
              id: "ollama/qwen3-coder:30b",
              name: "Qwen3 Coder 30B",
              limit: { context: 131072, output: 16384 },
              modalities: { input: ["text"] },
            },
          },
        },
      },
      default: { provider: "local", model: "qwen3-coder" },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("imports a hand-written model and generates it back under its own alias", async () => {
    const config = {
      active_model: "fast",
      providers: [{ name: "p", api_base: API, api_style: "openai-responses", backend: "generic" }],
      models: [
        { name: "big", provider: "p", alias: "big", input_price: 1, cached_input_price: 0.1 },
        { name: "vendor/small", provider: "p", alias: "fast", thinking: "low" },
      ],
    };
    await writeConfig(config);
    const source = await importModels();

    expect(source).toEqual({
      providers: {
        p: {
          api: API,
          npm: "@ai-sdk/openai",
          models: {
            big: { id: "big", cost: { input: 1, cache_read: 0.1 } },
            fast: { id: "vendor/small" },
          },
        },
      },
      default: { provider: "p", model: "fast" },
    });
    expect(await generate({ source })).toEqual(config);
  });

  it("imports no credential, and names the fields it leaves out", async () => {
    await writeConfig({
      providers: [
        {
          ...LOCAL_PROVIDER,
          api_key_env_var: "sk-LITERAL",
          extra_headers: { authorization: "LITERAL" },
          credential_command: ["echo", "LITERAL"],
        },
      ],
      models: [{ ...LOCAL_MODEL, thinking: "high" }],
    });
    const logger = createMockLogger();

    const imported = await importModels(logger);

    expect(imported.providers.local?.env).toBeUndefined();
    const messages = warnedMessages(logger);
    expect(messages).toEqual([
      expect.stringContaining('"api_key_env_var", "credential_command", "extra_headers"'),
      expect.stringContaining('model fields "thinking"'),
    ]);
    expect(JSON.stringify([imported, messages])).not.toContain("LITERAL");
  });

  it("skips providers whose base URL may hold a key", async () => {
    const entries = Object.values(CREDENTIAL_BASE_URLS).map((api_base, index) => ({
      name: `p${index}`,
      api_base,
    }));
    await writeConfig({ providers: entries });
    const logger = createMockLogger();

    expect((await load(logger)).hasModelsContent()).toBe(false);
    expectRefusedBaseUrlWarnings({
      messages: warnedMessages(logger),
      providerIds: entries.map(({ name }) => name),
    });
  });

  it("skips providers and models it cannot express, and their default", async () => {
    await writeConfig({
      active_model: "c",
      providers: [
        { name: "claude", api_base: API, api_style: "anthropic" },
        { name: "mistral", api_base: API },
        { name: "broken" },
      ],
      models: [
        { name: "c", provider: "claude" },
        { name: "elsewhere", provider: "undeclared" },
        { alias: "mistral-large-4-0", thinking: "low" },
        { name: "x", provider: "mistral", alias: "x" },
        { name: "y", provider: "mistral", alias: "mistral/x" },
      ],
    });
    const logger = createMockLogger();

    expect(await importModels(logger)).toEqual({
      providers: {
        mistral: { api: API, npm: "@ai-sdk/openai-compatible", models: { x: { id: "y" } } },
      },
    });
    const messages = warnedMessages(logger);
    expect(messages).toHaveLength(4);
    expect(messages[0]).toContain('provider "claude" is not imported');
    expect(messages[1]).toContain('provider "broken" is not imported');
    expect(messages[2]).toContain('not importing the model(s) "c", "elsewhere", "x"');
    expect(messages[3]).toContain('not importing the `active_model` "c"');
  });

  it.each([
    ["mistral-large-4-0", { provider: "mistral", model: "mistral-large-4-0" }],
    ["other/model", undefined],
    ["", undefined],
  ])("imports the undeclared active_model %j as %j", async (active_model, expected) => {
    await writeConfig({ active_model });
    const models = await load();

    expect(models.hasModelsContent()).toBe(expected !== undefined);
    expect(models.toRulesyncModels().getJson().default).toEqual(expected);
  });

  it("imports nothing from a config without models settings", async () => {
    await writeConfig({ theme: "dark" });
    expect((await load()).hasModelsContent()).toBe(false);
  });

  it("merges the user config's fragments on a global import only", async () => {
    await writeConfig(
      {
        active_model: "local/qwen3-coder",
        providers: [
          { ...LOCAL_PROVIDER, api_base: "https://old.example/v1" },
          { name: "team", api_base: API },
        ],
        models: [{ ...LOCAL_MODEL, display_name: "Old", input_price: 1 }],
      },
      join("config.d", "team.toml"),
    );
    await writeConfig({
      providers: [LOCAL_PROVIDER],
      models: [{ alias: "local/qwen3-coder", display_name: "New" }],
    });
    const logger = createMockLogger();

    const imported = await importModels(logger, true);

    expect(Object.keys(imported.providers)).toEqual(["local", "team"]);
    expect(imported.providers.local?.api).toBe("http://127.0.0.1:5678/v1");
    expect(imported.providers.local?.models?.["qwen3-coder"]).toMatchObject({
      name: "New",
      cost: { input: 1 },
    });
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining('"team.toml" (providers, models, active_model)'),
    ]);
    expect(Object.keys((await importModels()).providers)).toEqual(["local"]);
  });

  it("warns on a global generate that fragments still apply", async () => {
    await writeConfig({ providers: [LOCAL_PROVIDER] }, join("config.d", "team.toml"));
    const logger = createMockLogger();

    await generate({ logger, global: true });

    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining('"team.toml" (providers). They still apply below'),
    ]);
  });

  it("keeps models of different providers apart when an alias looks like the other's", async () => {
    await writeConfig({
      active_model: "openai/gpt-5",
      providers: [
        { name: "openrouter", api_base: API },
        { name: "openai", api_base: API, api_style: "openai-responses" },
      ],
      models: [
        { name: "openai/gpt-5", provider: "openrouter", temperature: 0.3 },
        { name: "gpt-5", provider: "openai", thinking: "high" },
      ],
    });
    const source = JSON.parse((await load()).toRulesyncModels().getFileContent());
    const { models, active_model } = await generate({ source });

    expect(active_model).toBe("openai/gpt-5");
    expect(models).toEqual([
      { name: "openai/gpt-5", provider: "openrouter", alias: "openai/gpt-5", temperature: 0.3 },
      { name: "gpt-5", provider: "openai", alias: "gpt-5", thinking: "high" },
    ]);
  });

  it("does not take over an alias another provider's model has", async () => {
    await writeConfig({ models: [{ name: "openai/gpt-5", provider: "openrouter" }] });
    const logger = createMockLogger();
    const { models } = await generate({
      source: { providers: { openai: { api: API, models: { "gpt-5": { id: "gpt-5" } } } } },
      logger,
    });

    expect(models).toEqual([{ name: "openai/gpt-5", provider: "openrouter" }]);
    expect(warnedMessages(logger).join()).toContain("for a model of another provider");
  });

  it("writes a built-in default also when the source replaces the mistral provider", async () => {
    const config = await generate({
      source: {
        providers: { mistral: { api: API, npm: "@ai-sdk/openai-compatible" } },
        default: { provider: "mistral", model: "mistral-large-4-0" },
      },
    });

    expect(config).toEqual({
      providers: [{ name: "mistral", api_base: API, api_style: "openai", backend: "generic" }],
      active_model: "mistral-large-4-0",
    });
  });

  it("writes no default for a mistral provider it skips", async () => {
    const config = await generate({
      source: {
        providers: { mistral: { api: "https://${HOST}/v1" } },
        default: { provider: "mistral", model: "mistral-large-4-0" },
      },
    });

    expect(config).toEqual({});
  });

  it("round-trips models of the built-in mistral provider", async () => {
    const source = {
      providers: {
        mistral: { npm: "@ai-sdk/mistral", models: { cod: { id: "devstral-latest" } } },
      },
      default: { provider: "mistral", model: "cod" },
    };
    const config = await generate({ source });
    expect(config).toEqual({
      models: [{ name: "devstral-latest", provider: "mistral", alias: "mistral/cod" }],
      active_model: "mistral/cod",
    });

    await writeConfig(config);
    expect(JSON.parse((await load()).toRulesyncModels().getFileContent())).toMatchObject(source);
  });

  it.each([
    ["with credentials", "https://user:secret@p.example/v1"],
    ["with a variable", "https://p.example/${KEY}/v1"],
  ])("does not import the default of a mistral provider %s", async (_name, api_base) => {
    await writeConfig({
      active_model: "devstral-small",
      providers: [{ name: "mistral", api_base }],
    });
    const logger = createMockLogger();
    const imported = (await load(logger)).toRulesyncModels().getFileContent();

    expect(imported).not.toContain("mistral");
    expect(warnedMessages(logger).join()).toContain("`active_model`");
    expect(warnedMessages(logger).join()).not.toContain("secret");
  });

  it("names the fields an update removes", async () => {
    await writeConfig({ providers: [{ name: "p", api_base: API, api_key_env_var: "HAND_KEY" }] });
    const logger = createMockLogger();
    await generate({ source: { providers: { p: { api: API } } }, logger });

    expect(warnedMessages(logger).join()).toContain('"p" (removing "api_key_env_var")');
  });

  it("keeps two models of a provider whose keys differ only by its ID", async () => {
    const config = await generate({
      source: {
        providers: {
          p: { api: API, models: { auto: { id: "my/auto" }, "p/auto": { id: "p/auto" } } },
        },
        default: { provider: "p", model: "auto" },
      },
    });

    expect(config.active_model).toBe("p/auto");
    expect(config.models).toEqual([
      { name: "my/auto", provider: "p", alias: "p/auto" },
      { name: "p/auto", provider: "p", alias: "p/p/auto" },
    ]);
  });

  it("skips a model when the last entry of its alias is another provider's", async () => {
    const models = [
      { name: "x", provider: "p", alias: "p/x" },
      { name: "x", provider: "q", alias: "p/x" },
    ];
    await writeConfig({ models });
    const config = await generate({
      source: {
        providers: { p: { api: API, models: { x: { id: "x2" } } } },
        default: { provider: "p", model: "x" },
      },
    });

    expect(config.models).toEqual(models);
    expect(config.active_model).toBeUndefined();
  });

  it.each([
    ["config.toml", "config.toml", false],
    ["a fragment", "config.d/10.toml", true],
  ])(
    "does not send built-in Mistral models to the endpoint %s sets",
    async (_name, path, global) => {
      const existing = { providers: [{ name: "mistral", api_base: API }] };
      await writeConfig(existing, path);
      const logger = createMockLogger();
      const config = await generate({
        source: {
          providers: { mistral: { npm: "@ai-sdk/mistral", models: { cod: { id: "devstral" } } } },
          default: { provider: "mistral", model: "cod" },
        },
        logger,
        global,
      });

      expect(config).toEqual(global ? {} : existing);
      expect(warnedMessages(logger).join()).toContain("skipping the models of provider");
      expect(warnedMessages(logger).join()).toContain(
        'not writing the default model "mistral/cod"',
      );
    },
  );

  it("adds no backend to an entry without one, which may sign in through the browser", async () => {
    await writeConfig({ providers: [{ name: "mistral", api_base: API, api_style: "openai" }] });
    const { providers } = await generate({
      source: { providers: { mistral: { api: API, npm: "@ai-sdk/openai-compatible" } } },
    });

    expect(providers).toEqual([{ name: "mistral", api_base: API, api_style: "openai" }]);
  });
});
