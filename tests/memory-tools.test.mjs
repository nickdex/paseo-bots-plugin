import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { test } from "node:test";

async function loadPlugin() {
  const repo = new URL("../", import.meta.url).href;
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(
        context.parentURL?.startsWith(repo) && !context.parentURL.includes("/node_modules/") &&
          specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier,
        context,
      );
    },
  });
  try {
    return await import("../index.server.ts");
  } finally {
    loader.deregister();
  }
}

test("scheduled runs receive read-only bot_mem_* tools while interactive bots receive all 6 tools and RPC reset-cache", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-mem-scope-")));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const { default: contribute } = await loadPlugin();
  const hooks = new Map();
  const handlers = new Map();
  t.after(contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { approveSkillChanges: false, approveTaskChanges: true, autoExtractMemories: false } }),
    }),
    addHook: (name, handler) => hooks.set(name, handler),
    handle: ({ name }, handler) => handlers.set(name, handler),
  }));

  const rpc = handlers.get("assistants");
  const { createStore } = await import("../server/store.ts");
  const assistantStore = createStore(join(home, "plugin-data", "personal-assistants"));
  await assistantStore.list();
  const saved = await rpc({
    op: "memory",
    id: "primary",
    change: { action: "save", category: "preferences", l0: "回复简短直接", l2: "输出始终保持简短直接，附带行动项。", pinned: true, importance: 5 },
  }, { paseo: {} });
  assert.equal(saved.error, undefined);
  assert.equal(saved.memories.length, 1);
  assert.equal(saved.memories[0].l0, "回复简短直接");

  const botsDir = join(home, "plugin-data", "personal-assistants", "bots");
  const botWorkspace = join(botsDir, "primary", "workspace");
  const openHook = hooks.get("agent.open.before");

  // Interactive bot gets all 6 memory tools and NO legacy bot_memory tool
  const interactiveReq = {
    agentId: "interactive-1",
    cwd: botWorkspace,
    purpose: "interactive",
    background: false,
    labels: {},
    metadata: { "personal-assistants.bot-id": "primary" },
    tools: [],
  };
  await openHook({ request: interactiveReq }, { paseo: {} });
  const interactiveNames = interactiveReq.tools.map((tool) => tool.name);
  for (const name of ["bot_mem_ls", "bot_mem_search", "bot_mem_overview", "bot_mem_read", "bot_mem_upsert", "bot_mem_forget"]) {
    assert.ok(interactiveNames.includes(name), `interactive session missing ${name}`);
  }
  assert.ok(!interactiveNames.includes("bot_memory"), "legacy bot_memory must not be registered");
  assert.ok(interactiveReq.appendSystemPrompt.join("\n").includes("回复简短直接"));

  // Scheduled run gets 4 read-only memory tools + bot_read_skill, NOT write tools
  await rpc({ op: "get", id: "primary" }, { paseo: {} });
  await assistantStore.setSchedule("primary", "sched-1", true);

  const scheduledReq = {
    agentId: "sched-agent-1",
    cwd: botsDir,
    purpose: "interactive",
    background: true,
    labels: { "paseo.schedule-run": "run-1", "paseo.schedule-id": "sched-1" },
    metadata: {},
    tools: [],
  };
  await openHook({ request: scheduledReq }, { paseo: {} });
  const schedNames = scheduledReq.tools.map((tool) => tool.name);
  for (const name of ["bot_read_skill", "bot_mem_ls", "bot_mem_search", "bot_mem_overview", "bot_mem_read"]) {
    assert.ok(schedNames.includes(name), `scheduled session missing ${name}`);
  }
  assert.ok(!schedNames.includes("bot_mem_upsert"));
  assert.ok(!schedNames.includes("bot_mem_forget"));

  // Scheduled agent can execute bot_mem_read
  const readTool = scheduledReq.tools.find((tool) => tool.name === "bot_mem_read");
  const readRes = await readTool.execute({ target: saved.memories[0].uri }, {
    agent: { id: "sched-agent-1", cwd: botsDir, background: true, metadata: {} },
    paseo: {},
  });
  assert.equal(readRes.isError, undefined);
  assert.equal(readRes.structuredContent.entry.l2, "输出始终保持简短直接，附带行动项。");

  const updated = await rpc({ op: "update", id: "primary", profile: { memoryEnabled: false } }, { paseo: {} });
  assert.equal(updated.bot.memoryEnabled, false);
  const disabledReq = { ...interactiveReq, tools: [], appendSystemPrompt: [] };
  await openHook({ request: disabledReq }, { paseo: {} });
  assert.ok(!disabledReq.tools.some((tool) => tool.name.startsWith("bot_mem_")));
  assert.ok(!disabledReq.appendSystemPrompt.join("\n").includes("回复简短直接"));
  const disabledScheduled = { ...scheduledReq, tools: [], appendSystemPrompt: [] };
  await openHook({ request: disabledScheduled }, { paseo: {} });
  assert.ok(!disabledScheduled.tools.some((tool) => tool.name.startsWith("bot_mem_")));
  assert.ok(!disabledScheduled.appendSystemPrompt.join("\n").includes("回复简短直接"));
  const reenabled = await rpc({ op: "update", id: "primary", profile: { memoryEnabled: true } }, { paseo: {} });
  assert.equal(reenabled.bot.memoryEnabled, true);
  const enabledReq = { ...interactiveReq, tools: [], appendSystemPrompt: [] };
  await openHook({ request: enabledReq }, { paseo: {} });
  assert.ok(enabledReq.appendSystemPrompt.join("\n").includes("回复简短直接"));

  // Single-bot reset-cache RPC clears cache without deleting memories
  const afterReset = await rpc({ op: "memory", id: "primary", change: { action: "reset-cache" } }, { paseo: {} });
  assert.equal(afterReset.error, undefined);
  assert.equal(afterReset.memories.length, 1);
});

test("host memory extraction stays automatic for existing settings and cleared choices", async () => {
  await loadPlugin();
  const { approvalSettings } = await import("../shared/approval-settings.ts");
  const parse = (memoryExtractorModel) => approvalSettings.schema.parse({ memoryExtractorModel }).memoryExtractorModel;
  assert.deepEqual(parse({ profileId: "work" }), { profileId: "work" });
  assert.deepEqual(parse("future/org/model"), { provider: "future", model: "org/model" });
  for (const values of [{}, { autoExtractMemories: false }, { memoryExtractorModel: null }, { memoryExtractorModel: "" }]) {
    const settings = approvalSettings.schema.parse(values);
    assert.equal(settings.memoryExtractorModel, null);
    assert.equal(settings.autoExtractMemories, values.autoExtractMemories ?? true);
  }
});

test("memory extractor skips explicit memory and Bot creation tools and processes eligible turns", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-mem-extract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { createStore } = await import("../server/store.ts");
  const { createMemoryStore } = await import("../server/memory.ts");
  const { extractTurnMemories } = await import("../server/memory-extractor.ts");

  const store = createStore(root);
  const memory = createMemoryStore(root, store);

  const workspaceId = "shared-bot-workspace";
  let helperRuns = 0;
  let archivedHelper = false;
  const mockPaseo = (entries, responseText) => ({
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => ({ models: [{ id: "mini", isDefault: true }] }),
    },
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({ entries }),
        },
      }),
    },
    workspaces: {
      ref: (id) => ({ agents: { create: async (options) => {
        assert.equal(id, workspaceId);
        assert.equal(options.background, true);
        assert.equal(options.config.provider, entries[0]?.turnId === "custom" ? "future/org/model" : "codex/mini");
        helperRuns++;
        return {
          id: "helper-1",
          run: async () => ({ status: "idle" }),
          timeline: {
            refetch: async () => ({ entries: [{ turnId: "h1", item: { type: "assistant_message", text: responseText } }] }),
          },
          archive: async () => { archivedHelper = true; },
        };
      } } }),
    },
  });

  for (const [name, type, shouldRun, mcp] of [
    ["bot_mem_upsert", "tool_call", false],
    ["bot_import", "tool_call", false],
    ["bot_create", "tool_call", false],
    ["paseo.bot_mem_upsert", "tool_call", false],
    ["mcp__paseo__bot_mem_forget", "tool_use", false],
    ["paseo_bot_mem_upsert", "tool_call", false],
    ["paseo-bot_mem_upsert", "tool_call", true],
    ["external_bot_mem_upsert", "tool_call", true],
    ["bot_mem_upsert", "tool_call", true, { server: "external", tool: "bot_mem_upsert" }],
    ["external-name", "tool_call", false, { server: "paseo", tool: "bot_mem_upsert" }],
    ["mcp__external__bot_mem_upsert", "tool_call", true],
    ["external.bot_import", "tool_call", true],
    ["paseo-notes.bot_create", "tool_call", true],
    ["paseo:bot_mem_upsert", "tool_call", true],
    ["paseo/bot_mem_upsert", "tool_call", true],
    ["external__bot_mem_forget", "tool_use", true],
  ]) {
    const before = helperRuns;
    await extractTurnMemories({
      paseo: mockPaseo([
        { turnId: "tools", item: { type: "user_message", text: "Please remember my preference for English briefs." } },
        { turnId: "tools", item: { type, name, ...(mcp && { mcp }) } },
        { turnId: "tools", item: { type: "assistant_message", text: "I'll use English for briefs." } },
      ], '{"operations":[{"action":"noop"}]}'),
      memory, botId: "primary", agentId: "agent-1", workspaceId,
      cwd: join(root, "bots", "primary", "workspace"), turnId: "tools",
      memoryExtractorModel: { provider: "codex", model: "mini" },
    });
    assert.equal(helperRuns - before, Number(shouldRun), name);
  }

  helperRuns = 0;
  // Skip trivial ack
  await extractTurnMemories({
    paseo: mockPaseo([
      { turnId: "t2", item: { type: "user_message", text: "好的" } },
      { turnId: "t2", item: { type: "assistant_message", text: "不客气" } },
    ], "{}"),
    memory,
    botId: "primary",
    agentId: "agent-1",
    workspaceId,
    cwd: join(root, "bots", "primary", "workspace"),
    turnId: "t2",
  });
  assert.equal(helperRuns, 0);

  // Extract durable fact on real turn
  const changed = await extractTurnMemories({
    paseo: mockPaseo(
      [
        { turnId: "t3", item: { type: "user_message", text: "以后给客户发周报都用英文，不要带内部禅道编号" } },
        { turnId: "t3", item: { type: "assistant_message", text: "收到，后续对外周报会使用英文并隐去内部编号。" } },
      ],
      '```json\n{"operations":[{"action":"add","category":"preferences","l0":"对外客户周报使用英文并隐去内部禅道编号","l2":"给客户发送的周报必须使用英文，不得包含内部禅道编号。","tags":["周报","客户"],"importance":4,"reason":"用户明确表达的对外周报格式偏好"}]}\n```',
    ),
    memory,
    botId: "primary",
    agentId: "agent-1",
    workspaceId,
    cwd: join(root, "bots", "primary", "workspace"),
    turnId: "t3",
    memoryExtractorModel: null,
  });

  assert.equal(helperRuns, 1);
  assert.equal(archivedHelper, true);
  assert.equal(changed, true);

  // An unavailable pinned model must not fall back to the provider default.
  const beforeUnavailableModel = helperRuns;
  const unavailableModelResult = await extractTurnMemories({
    paseo: mockPaseo([
      { turnId: "missing-model", item: { type: "user_message", text: "Remember that I prefer short reports." } },
    ], '{"operations":[{"action":"noop"}]}'),
    memory,
    botId: "primary",
    agentId: "agent-1",
    workspaceId,
    cwd: join(root, "bots", "primary", "workspace"),
    turnId: "missing-model",
    memoryExtractorModel: { provider: "codex", model: "not-installed" },
  });
  assert.equal(unavailableModelResult, false);
  assert.equal(helperRuns, beforeUnavailableModel);
  const custom = mockPaseo([
    { turnId: "custom", item: { type: "user_message", text: "I prefer short reports." } },
  ], '{"operations":[]}');
  custom.providers.listAvailable = async () => ({ providers: [{ provider: "future", available: true }] });
  custom.providers.listModels = async () => ({ models: [{ id: "default", isDefault: true }, { id: "org/model" }] });
  const input = { paseo: custom, memory, botId: "primary", agentId: "agent-1", workspaceId, cwd: root,
    turnId: "custom", memoryExtractorModel: { provider: "future", model: "org/model" } };
  await extractTurnMemories(input);
  assert.equal(helperRuns, beforeUnavailableModel + 1);
  const profile = { id: "work", provider: "future", model: "org/model" };
  custom.config = { get: async () => ({ config: { agentProfiles: [profile] } }) };
  const linked = { ...input, memoryExtractorModel: { profileId: "work" } };
  await extractTurnMemories(linked);
  assert.equal(helperRuns, beforeUnavailableModel + 2);
  profile.model = "removed";
  assert.equal(await extractTurnMemories(linked), false);
  custom.config.get = async () => ({ config: { agentProfiles: [] } });
  assert.equal(await extractTurnMemories(linked), false);
  custom.providers.listAvailable = async () => ({ providers: [] });
  assert.equal(await extractTurnMemories(input), false);
  assert.equal(helperRuns, beforeUnavailableModel + 2);
  const items = await memory.listEntries("primary");
  assert.equal(items.length, 1);
  assert.equal(items[0].category, "preferences");
  assert.equal(items[0].l0, "对外客户周报使用英文并隐去内部禅道编号");

  // Extractor does not overwrite concurrent user edit (revision conflict) and isolates errors per operation
  const userEdited = await memory.upsert("primary", {
    id: items[0].id,
    revision: items[0].revision,
    category: "preferences",
    l0: "用户手动修改后的最新偏好",
    l2: "用户手动编辑的最新完整偏好。",
    mode: "update",
  }, "user");
  assert.equal(userEdited.entry.revision, 2);

  let releaseHelper;
  const helperGate = new Promise((resolve) => { releaseHelper = resolve; });
  const slowPaseo = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => ({ models: [{ id: "mini", isDefault: true }] }),
    },
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            entries: [
              { turnId: "t4", item: { type: "user_message", text: "顺便也记住我每天早上九点查看待办，同时更新一下对外周报格式" } },
              { turnId: "t4", item: { type: "assistant_message", text: "好的。" } },
            ],
          }),
        },
      }),
    },
    workspaces: {
      ref: (id) => ({ agents: { create: async () => {
        assert.equal(id, workspaceId);
        return {
          id: "helper-slow",
          run: async () => {
            await helperGate;
            return { status: "idle" };
          },
          timeline: {
            refetch: async () => ({
              entries: [{
                turnId: "h2",
                item: {
                  type: "assistant_message",
                  text: JSON.stringify({
                    operations: [
                      { action: "update", targetId: items[0].id, category: "preferences", l0: "旧抽取覆盖", l2: "不应该覆盖用户并发编辑" },
                      { action: "add", category: "events", l0: "每天早上九点查看待办", l2: "每天 09:00 查看当日待办清单。", importance: 4 },
                    ],
                  }),
                },
              }],
            }),
          },
          archive: async () => {},
        };
      } } }),
    },
  };

  const runPromise = extractTurnMemories({
    paseo: slowPaseo,
    memory,
    botId: "primary",
    agentId: "agent-1",
    workspaceId,
    cwd: join(root, "bots", "primary", "workspace"),
    turnId: "t4",
    memoryExtractorModel: { provider: "codex", model: "mini" },
  });
  // Simulate user editing again while helper is running -> revision becomes 3
  await new Promise((resolve) => setTimeout(resolve, 15));
  await memory.upsert("primary", {
    id: items[0].id,
    revision: userEdited.entry.revision,
    category: "preferences",
    l0: "并发修改后必须保留的偏好",
    l2: "并发修改后必须保留的偏好正文",
    mode: "update",
  }, "user");
  releaseHelper();

  const secondChanged = await runPromise;
  assert.equal(secondChanged, true, "second op (add) still succeeds even when first op hits MEMORY_CONFLICT");
  const finalList = await memory.listEntries("primary");
  assert.equal(finalList.find((item) => item.id === items[0].id)?.l0, "并发修改后必须保留的偏好");
  assert.ok(finalList.some((item) => item.l0 === "每天早上九点查看待办"));
});

test("Team memory is shared across main tabs and isolated from members, other teams and disabled sessions", async t => {
  const previous = process.env.PASEO_HOME;
  const home = await realpath(await mkdtemp(join(tmpdir(), "team-memory-")));
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { default: contribute } = await loadPlugin();
  const { writeJson } = await import("../server/json-file.ts");
  const { discussion } = await import("../server/team-routing.ts");
  const { assistantRpc } = await import("../shared/bots.ts");
  const { TEAM } = await import("../shared/teams.ts");
  const root = join(home, "plugin-data", "personal-assistants");
  const { createStore } = await import("../server/store.ts");
  const bots = createStore(root);
  await bots.list();
  const member = await bots.create({ name: "Review" });
  const teams = ["red", "blue"].map(name => ({
    id: crypto.randomUUID(), name, members: ["primary", member.id], instructions: name, version: 1, workspace: name,
  }));
  const [red, blue] = teams;
  const sessions = [discussion(red.id, "main"), discussion(red.id, "other"), discussion(blue.id, "blue")];
  sessions[0].children.primary = "child";
  await writeJson(join(root, "teams.json"), { teams, sessions, drafts: [] });
  const hooks = new Map(), handlers = new Map();
  t.after(contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values: { autoExtractMemories: true } }) }),
    addHook: (name, handler) => hooks.set(name, handler),
    handle: ({ name }, handler) => handlers.set(name, handler),
  }));
  const rpc = (id, change = { action: "list" }) =>
    handlers.get("assistants")(assistantRpc.input.parse({ op: "memory", id, change }), { paseo: {} });
  const owner = "team:" + red.id;
  const save = { action: "save", category: "rules", l0: "Red only", l2: "Red only", pinned: true };
  await rpc("primary", { ...save, l0: "Personal only" });
  const saved = await rpc(owner, save);
  assert.equal(saved.memories.length, 1);
  assert.equal((await rpc(owner)).memoryEnabled, true);
  assert.deepEqual((await rpc("team:" + blue.id)).memories, []);
  assert.deepEqual((await rpc("primary")).memories.map(m => m.l0), ["Personal only"]);
  const cwd = join(root, "bots", "teams", red.id);
  const open = async (id, team = red) => {
    const child = id === "child";
    const agent = { id, workspaceId: team.workspace, metadata: { [TEAM]: team.id }, background: child,
      cwd: child ? join(cwd, "main", "primary") : join(root, "bots", "teams", team.id) };
    const request = { ...agent, agentId: id, labels: {}, purpose: "interactive", tools: [] };
    const paseo = { agents: { ref: () => ({ id, refresh: async () => ({ agent }) }) } };
    await hooks.get("agent.open.before")({ request }, { paseo });
    return { agent, paseo, prompt: request.appendSystemPrompt.join("\n"),
      tools: request.tools.filter(tool => tool.name.startsWith("bot_mem_")) };
  };
  const main = await open("main");
  assert.match(main.prompt, /Red only/);
  assert.doesNotMatch(main.prompt, /Personal only/);
  assert.equal(main.tools.length, 6);
  const child = await open("child");
  assert.equal(child.tools.length, 0);
  assert.doesNotMatch(child.prompt, /Red only|Personal only/);
  const upsert = main.tools.find(tool => tool.name === "bot_mem_upsert");
  const change = { mode: "add", category: "rules", l0: "All red tabs", l2: "Always use checklists", pinned: true };
  assert.ok((await upsert.execute(change, child)).isError);
  assert.equal((await upsert.execute(change, main)).structuredContent.status, "applied");
  assert.match((await open("other")).prompt, /All red tabs/);
  assert.doesNotMatch((await open("blue", blue)).prompt, /All red tabs|Red only/);
  await rpc(owner, { action: "set-enabled", enabled: false });
  const disabled = await open("other");
  assert.equal(disabled.tools.length, 0);
  assert.doesNotMatch(disabled.prompt, /Red only/);
  assert.ok((await upsert.execute(change, main)).isError);
  assert.equal((await rpc(owner)).memories.length, 2);
  await rpc(owner, { action: "set-enabled", enabled: true });
  assert.match((await open("other")).prompt, /Red only/);
  const { promise, resolve } = Promise.withResolvers();
  const turn = { agent: main.agent, turnId: "user-turn", outcome: { kind: "completed" } };
  const context = { paseo: {
    ...main.paseo,
    agents: { ref: () => ({ refresh: async () => null, timeline: { refetch: async () => {
      resolve();
      return { entries: [] };
    } } }) },
    workspaces: { ref: () => ({ id: "red", refresh: async () => ({
      background: true, workspaceDirectory: cwd, projectRootPath: join(root, "bots"),
    }) }) },
  } };
  await hooks.get("agent.turn.after")(turn, context);
  const timeout = AbortSignal.timeout(3000);
  await Promise.race([promise, new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)))]);
  assert.equal((await rpc("primary")).memories.length, 1);
  assert.ok((await rpc("team:" + crypto.randomUUID(), save)).error);
  assert.throws(() => assistantRpc.input.parse({ op: "memory", id: "team:../primary", change: save }));
});
