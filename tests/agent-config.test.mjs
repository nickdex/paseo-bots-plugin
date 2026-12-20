import assert from "node:assert/strict";
import { test } from "node:test";
import { preferredAgentConfig, selectAgentConfig } from "../server/agent-config.ts";

test("uses the first usable provider and its default model from Paseo when no preference is given", async () => {
  const calls = [];
  const providers = {
    listAvailable: async () => ({
      providers: [
        { provider: "offline", available: false },
        { provider: "empty", available: true },
        { provider: "custom", available: true },
      ],
    }),
    listModels: async (provider, options) => {
      calls.push([provider, options.cwd]);
      return provider === "empty"
        ? { models: [{ id: "hidden", isSelectable: false }] }
        : { models: [{ id: "fallback" }, { id: "vendor/default", isDefault: true }] };
    },
  };
  assert.deepEqual(await selectAgentConfig(providers, "/workspace"), { provider: "custom/vendor/default" });
  assert.deepEqual(calls, [["empty", "/workspace"], ["custom", "/workspace"]]);
});

test("preserves preferred provider/model/thinking/mode and degrades gracefully when partially unavailable", async () => {
  const providers = {
    listAvailable: async () => ({
      providers: [
        { provider: "codex", available: true },
        { provider: "antigravity", available: true },
      ],
    }),
    listModels: async (provider) => provider === "codex"
      ? { models: [{ id: "lite/gpt-6.2-sol", isDefault: true }] }
      : { models: [{ id: "gemini-4-hydrogen", isDefault: false, thinkingOptions: [{ id: "high" }] }] },
    listModes: async () => ({ modes: [{ id: "default" }, { id: "full-access" }] }),
  };

  assert.deepEqual(
    await selectAgentConfig(providers, "/workspace", {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "high",
      modeId: "full-access",
    }),
    {
      provider: "antigravity/gemini-4-hydrogen",
      thinkingOptionId: "high",
      modeId: "full-access",
    },
  );

  // Invalid thinking/mode are dropped while keeping the preferred provider/model.
  assert.deepEqual(
    await selectAgentConfig(providers, "/workspace", {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "removed",
      modeId: "removed",
    }),
    { provider: "antigravity/gemini-4-hydrogen" },
  );

  // Unavailable preferred provider falls back to default catalog selection.
  assert.deepEqual(
    await selectAgentConfig(providers, "/workspace", {
      provider: "missing",
      model: "some-model",
      thinkingOptionId: "high",
      modeId: "full-access",
    }),
    { provider: "codex/lite/gpt-6.2-sol" },
  );
});

test("extracts preferred provider/model/thinking/mode from a previous agent snapshot", () => {
  assert.equal(preferredAgentConfig(null), null);
  assert.deepEqual(
    preferredAgentConfig({
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "medium",
      effectiveThinkingOptionId: "high",
      currentModeId: "full-access",
      runtimeInfo: { provider: "antigravity", model: "gemini-4-hydrogen", thinkingOptionId: "low", modeId: "default" },
    }),
    {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "high",
      modeId: "full-access",
    },
  );
});

test("saved Bot config validates explicit settings and schedule defaults exclude permissions and provider options", async () => {
  const { resolveBotConfig } = await import("../server/agent-config.ts");
  const { scheduleAgentDefaults } = await import("../shared/bots.ts");
  const providers = {
    listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
    listModels: async () => ({ models: [{ id: "default", isDefault: true }, { id: "chosen", thinkingOptions: [{ id: "high" }] }] }),
    listModes: async () => ({ modes: [{ id: "auto" }] }),
    listControls: async () => ({ controls: [{ type: "toggle", key: "fast" }] }),
  };
  const saved = { provider: "codex", model: "chosen", thinkingOptionId: "high", modeId: "auto", options: { fast: false } };
  assert.deepEqual(await resolveBotConfig(providers, "/workspace", saved), {
    provider: "codex/chosen", thinkingOptionId: "high", modeId: "auto", options: { fast: false },
  });
  assert.deepEqual(scheduleAgentDefaults(saved), { provider: "codex", model: "chosen", thinkingOptionId: "high" });
  await assert.rejects(resolveBotConfig(providers, "/workspace", { ...saved, model: "removed" }), /BOT_MODEL_UNAVAILABLE/);
  await assert.rejects(resolveBotConfig(providers, "/workspace", { ...saved, provider: "removed" }), /BOT_PROVIDER_UNAVAILABLE/);
  await assert.rejects(resolveBotConfig(providers, "/workspace", { ...saved, thinkingOptionId: "removed" }), /BOT_THINKING_UNAVAILABLE/);
  await assert.rejects(resolveBotConfig(providers, "/workspace", { ...saved, modeId: "removed" }), /BOT_MODE_UNAVAILABLE/);
  await assert.rejects(
    resolveBotConfig({ ...providers, listModes: async () => ({ modes: [] }) }, "/workspace", saved),
    /BOT_MODE_UNAVAILABLE/,
  );
});

test("saved modes distinguish an unavailable catalog from a confirmed missing mode", async () => {
  const { resolveAgentSelection, resolveBotConfig } = await import("../server/agent-config.ts");
  const saved = { provider: "custom", model: "chosen", modeId: "limited" };
  let catalog = async () => ({ modes: [{ id: "limited" }] });
  const providers = {
    listAvailable: async () => ({ providers: [{ provider: "custom", available: true }] }),
    listModels: async () => ({ models: [{ id: "chosen" }] }),
    listModes: (provider, options) => {
      assert.equal(provider, "custom");
      assert.equal(options.cwd, "/workspace");
      return catalog();
    },
  };
  const paseo = { providers, config: { get: async () => ({ config: { agentProfiles: [{ id: "work", ...saved }] } }) } };
  const profile = { profileId: "work" };
  assert.deepEqual(await resolveAgentSelection(paseo, "/workspace", profile, true, true), {
    provider: "custom/chosen", modeId: "limited",
  });
  for (const unavailable of [
    async () => ({ error: "catalog down" }),
    async () => ({}),
    async () => { throw new Error("transport down"); },
    () => { throw new Error("adapter unavailable"); },
  ]) {
    catalog = unavailable;
    await assert.rejects(resolveBotConfig(providers, "/workspace", saved), { message: "BOT_AGENT_UNAVAILABLE" });
    await assert.rejects(resolveAgentSelection(paseo, "/workspace", profile, true, true), { message: "BOT_AGENT_UNAVAILABLE" });
  }
  catalog = async () => ({ modes: [] });
  await assert.rejects(resolveAgentSelection(paseo, "/workspace", profile, true, true), { message: "BOT_MODE_UNAVAILABLE" });
  await assert.rejects(resolveBotConfig(providers, "/workspace", saved), { message: "BOT_MODE_UNAVAILABLE" });
  assert.deepEqual(await resolveBotConfig({ ...providers, listModes: undefined }, "/workspace", saved), {
    provider: "custom/chosen", modeId: "limited",
  });
  assert.deepEqual(await resolveBotConfig({
    ...providers, listModes: () => assert.fail("no saved mode to validate"),
  }, "/workspace", { provider: "custom", model: "chosen" }), { provider: "custom/chosen" });
});

test("provider-only drafts query provider controls with the host's default model", async () => {
  const { listAgentOptions } = await import("../server/agent-config.ts");
  const providers = {
    listModels: async () => ({ models: [{ id: "first" }, { id: "preferred", isDefault: true }] }),
    listModes: async () => assert.fail("model options must load independently of modes"),
    listControls: async ({ provider }) => {
      assert.equal(provider, "codex/preferred");
      return { controls: [{ type: "toggle", key: "fast" }], options: { fast: true, privateSetting: "internal" } };
    },
  };
  const options = await listAgentOptions({ providers }, "/workspace", { provider: "codex" });
  assert.deepEqual(options.options, { fast: true });
});

test("a saved Profile reference resolves the latest host settings on each event launch", async () => {
  const { resolveAgentSelection } = await import("../server/agent-config.ts");
  const saved = { profileId: "work" };
  let profiles = [{ id: "work", name: "Work", provider: "pi", model: "first", options: { fast: false } }];
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "pi", available: true }] }),
      listModels: async () => ({ models: [{ id: "first" }, { id: "second" }] }),
    },
  };
  assert.deepEqual(await resolveAgentSelection(paseo, "/workspace", saved, true), {
    provider: "pi/first", options: { fast: false },
  });
  profiles = [{ id: "work", name: "Renamed", provider: "pi", model: "second", modeId: "custom" }];
  assert.deepEqual(await resolveAgentSelection(paseo, "/workspace", saved, true), {
    provider: "pi/second", modeId: "custom",
  });
  profiles = [{ id: "work", name: "Renamed", provider: "pi" }];
  await assert.rejects(resolveAgentSelection(paseo, "/workspace", saved, true), /BOT_MODEL_UNAVAILABLE/);
  profiles = [];
  await assert.rejects(resolveAgentSelection(paseo, "/workspace", saved, true), /BOT_PROFILE_UNAVAILABLE/);
});

test("configuration inputs reject a reference mixed with manual settings", async () => {
  const { botAgentConfig, taskAction } = await import("../shared/bots.ts");
  const { eventAgent } = await import("../shared/agent-selection.ts");
  const manual = { provider: "codex", model: "existing", modeId: "full-access" };
  for (const schema of [botAgentConfig, eventAgent]) {
    assert.deepEqual(schema.parse(manual), manual);
    assert.equal(schema.safeParse({ ...manual, profileId: "work" }).success, false);
  }
  const task = { action: "save", cron: "0 9 * * 1", timezone: "UTC", prompt: "Report" };
  assert.equal(taskAction.safeParse({ ...task, agent: { ...manual, inherit: true } }).success, false);
});

test("the host Profile catalog carries the model fields used to prefill a schedule", async () => {
  const { listAgentOptions } = await import("../server/agent-config.ts");
  const { assistantRpc } = await import("../shared/bots.ts");
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: [{
      id: "review", name: "Review", provider: "codex", model: "example", thinkingOptionId: "high",
      modeId: "full-access", options: { fast: true },
    }] } }) },
    providers: { listAvailable: async () => ({ providers: [
      { provider: "codex", available: true }, { provider: "offline", available: false },
    ] }) },
  };
  const agentOptions = await listAgentOptions(paseo, "/workspace");
  assert.deepEqual(assistantRpc.output.parse({ agentOptions }).agentOptions.availableProviders, ["codex"]);
  assert.deepEqual(assistantRpc.output.parse({ agentOptions }).agentOptions.profiles, [{
    id: "review", name: "Review", provider: "codex", model: "example", thinkingOptionId: "high",
  }]);
});
