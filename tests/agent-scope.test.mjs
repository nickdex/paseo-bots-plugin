import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { mockObsidianCli } from "./fixtures/obsidian-cli.mjs";
import { mockSkillGit } from "./fixtures/skill-git.mjs";
import { z } from "zod";
import { createEventTasks, EVENT_RUN_KEY } from "../server/event-tasks.ts";
import { createScheduleReportStore } from "../server/schedule-reports.ts";
import { createStore } from "../server/store.ts";
import { DELEGATION_BOT_KEY, DELEGATION_TASK_KEY } from "../shared/delegation.ts";

test("only the Bot's bound or pending Agent receives its prompt and tools", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-scope-")));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const repo = new URL("../", import.meta.url).href;
  const loader = registerHooks({ resolve(specifier, context, nextResolve) {
    return nextResolve(context.parentURL?.startsWith(repo) && !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier, context);
  } });
  let contribute;
  try {
    ({ default: contribute } = await import("../index.server.ts"));
  } finally {
    loader.deregister();
  }
  const hooks = new Map();
  let approvalValues = { approveSkillChanges: false, approveTaskChanges: true, autoExtractMemories: false };
  let approvalReady = true;
  let sharedSettings = {};
  const handlers = new Map();
  let assistantContract;
  const startPlugin = (hooks, handlers) => contribute({
    registerSettings: ({ id, schema }) => ({
      read: async () => id === "global-context" ? { status: "ready", values: schema.parse(sharedSettings) }
        : approvalReady ? { status: "ready", values: schema.parse(approvalValues) } : { status: "error" },
    }),
    addHook: (name, handler) => hooks.set(name, handler),
    handle: (contract, handler) => {
      if (contract.name === "assistants") assistantContract = contract;
      handlers.set(contract.name, handler);
    },
  });
  t.after(startPlugin(hooks, handlers));
  const root = join(home, "plugin-data", "personal-assistants", "bots");
  const cwd = join(root, "primary", "workspace");
  const metadata = { "personal-assistants.bot-id": "primary" };
  const createBefore = hooks.get("agent.create.before");
  const open = hooks.get("agent.open.before");
  const permissionBefore = hooks.get("agent.permission.before");
  const permissionAfter = hooks.get("agent.permission.after");
  const turnBefore = hooks.get("agent.turn.before");
  const turnAfter = hooks.get("agent.turn.after");
  const closeAfter = hooks.get("agent.close.after");
  const metadataUpdates = [];
  const toolNames = (req) => req.tools.map(({ name }) => name).filter((name) => !name.startsWith("mail")).sort();
  const readers = ["bot_delegation_status", "bot_list"];
  const writers = [...readers, "bot_delegate"].sort();
  function request(agentId, tags = metadata, overrides = {}) {
    return { agentId, cwd, workspaceId: "wks-1", metadata: tags, purpose: "interactive", labels: {}, tools: [], ...overrides };
  }
  let opened;
  const reportEntries = [];
  const sentConnectQueries = [];
  let mcpTurnItem = { type: "user_message", text: "Please edit my MCP server." };
  const createdWorkspaces = [];
  const workspace = { id: "wks-1", agents: { async create({ agentId, metadata }) {
    const extra = request("extra", metadata, { background: true });
    await open({ request: extra }, { paseo });
    assert.deepEqual(toolNames(extra), ["bot_connect", ...readers].sort());
    assert.ok(!extra.appendSystemPrompt.join(" ").includes("a personal bot in Paseo"));
    opened = request(agentId, metadata);
    await open({ request: opened }, { paseo });
    return { id: agentId, address: { serverId: "host" } };
  } } };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "self", label: "Self" }, hosts: [] }) },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => ({ models: [{ id: "model" }] }),
    },
    projects: { list: async () => ({ projects: [{ projectId: "project", projectRootPath: root }] }) },
    workspaces: {
      list: async () => ({ entries: [] }),
      ref: (id) => ({
        ...workspace,
        refresh: async () => ({ id, background: true, title: "Bot", projectRootPath: id === workspace.id ? root : home, workspaceDirectory: cwd }),
      }),
      create: async (options) => {
        createdWorkspaces.push(options.source);
        return workspace;
      },
    },
    agents: {
      ref: (id) => ({
        id, address: { serverId: "self", agentId: id },
        send: async (text, options) => { sentConnectQueries.push({ id, text, options }); },
        setMetadata: async (patch) => { metadataUpdates.push({ id, patch }); },
        refresh: async () => ({ agent: { id, cwd, workspaceId: workspace.id, background: false, parentAgentId: null, metadata, activeTurn: { turnId: "mcp-user-turn" } } }),
        timeline: {
          append: async (item) => { reportEntries.push({ item }); },
          refetch: async (options) => options?.projection === "projected" && options.wholeTurns
            ? { entries: [{ item: mcpTurnItem, turnId: "mcp-user-turn" }], hasOlder: false }
            : { entries: reportEntries, hasOlder: false },
        },
      }),
    },
  };

  const rpc = handlers.get("assistants");
  await t.test("defers the default Bot while an app-known host cannot be checked", async () => {
    assert.deepEqual((await rpc({ op: "list", knownHostIds: ["self", "home"] }, { paseo })).bots, []);
    assert.deepEqual(await rpc({ op: "list", local: true }, { paseo }), { bots: [], initialized: false });
  });
  await t.test("first load stays empty locally when a peer already has a custom Bot", async () => {
    const cache = join(home, "plugin-data", "personal-assistants", "host-bots-cache.json");
    await writeFile(cache, JSON.stringify({ home: { bots: [{ id: "d02a7fa1-59fa-4220-8026-fce8db520114", name: "Home research", primary: false }] } }));
    const peerPaseo = { ...paseo, hosts: { list: async () => ({
      self: { serverId: "self", label: "Self" }, hosts: [{ serverId: "home", label: "Home", status: "offline", enabled: true }],
    }) } };
    assert.deepEqual((await rpc({ op: "list", local: true }, { paseo: peerPaseo })).bots, []);
    assert.deepEqual((await rpc({ op: "list" }, { paseo: peerPaseo })).bots.map(({ name }) => name), ["Home research"]);
    assert.deepEqual((await rpc({ op: "list" }, { paseo })).bots, []);
    await unlink(cache);
    await unlink(join(home, "plugin-data", "personal-assistants", "assistants.json"));
  });
  await rpc({ op: "list" }, { paseo });
  await t.test("lists all Bots and omits only invalid stored delegation notes", async (t) => {
    const file = join(root, "..", "assistants.json");
    const original = await readFile(file, "utf8");
    t.after(() => writeFile(file, original));
    const [primary] = JSON.parse(original);
    const invalidNotes = ["a".repeat(121), "first\nsecond", 42];
    const stored = [
      { ...primary, delegationNote: "Check sources." },
      ...invalidNotes.map((delegationNote, index) => ({
        ...primary, id: randomUUID(), primary: false, name: "Fixture " + index, delegationNote,
      })),
    ];
    const fixture = JSON.stringify(stored, null, 2);
    await writeFile(file, fixture);

    for (const local of [true, false]) {
      const result = await rpc(assistantContract.input.parse({ op: "list", local }), { paseo });
      const parsed = assistantContract.output.safeParse(result);
      assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
      const { bots } = parsed.data;
      assert.deepEqual(bots.map(({ id }) => id), stored.map(({ id }) => id));
      assert.equal(bots[0].delegationNote, "Check sources.");
      for (const bot of bots.slice(1)) assert.equal(Object.hasOwn(bot, "delegationNote"), false);
    }

    for (const delegationNote of invalidNotes) {
      const profile = { name: "Fixture save", delegationNote };
      assert.equal(assistantContract.input.safeParse({ op: "create", profile }).success, false);
      assert.equal(assistantContract.input.safeParse({ op: "update", id: primary.id, profile }).success, false);
    }
    assert.equal(await readFile(file, "utf8"), fixture);
  });
  await t.test("deletes the built-in Bot with the standard RPC", async () => {
    const deletionPaseo = { ...paseo, agents: { ...paseo.agents, list: async () => ({ entries: [] }) } };
    assert.deepEqual(await rpc({ op: "delete", id: "primary" }, { paseo: deletionPaseo }), {});
    assert.deepEqual((await rpc({ op: "list", local: true }, { paseo: deletionPaseo })).bots, []);
    await unlink(join(home, "plugin-data", "personal-assistants", "assistants.json"));
  });
  await rpc({ op: "list" }, { paseo });
  await t.test("draft starters resolve only a matching private Bot workspace", async () => {
    const starters = handlers.get("starters");
    const snapshot = { id: workspace.id, background: true, workspaceDirectory: cwd, projectRootPath: root };
    const messages = [];
    const tab = { ...paseo.agents.ref("fresh"), send: async text => messages.push(text) };
    const context = { paseo: { ...paseo, workspaces: { ref: () => ({
      refresh: async () => snapshot, agents: { create: async () => tab },
    }) } } };
    const input = { op: "workspace", workspaceId: workspace.id };
    assert.equal((await starters(input, context)).owner, "bot:primary");
    const owner = "bot:primary";
    const { config } = await starters({ op: "save", owner, revision: 0, items: [{ name: "Daily", content: "Review the calendar." }] }, context);
    const start = { ...input, op: "start", owner, id: config.items[0].id, revision: 1, requestId: randomUUID() };
    assert.equal((await starters({ ...start, owner: "team:primary" }, context)).error, "starterUnavailable");
    assert.equal((await starters({ ...start, revision: 0 }, context)).error, "starterStale");
    assert.deepEqual(await starters(start, context), { agentId: "fresh" });
    assert.deepEqual(messages, ["Review the calendar."]);
    snapshot.background = false;
    assert.equal((await starters(input, context)).owner, undefined);
  });
  assert.equal(typeof createBefore, "function", "agent.create.before hook must be registered");
  const createdNewTab = await createBefore({
    request: { config: { provider: "codex", cwd }, metadata: {}, workspaceId: "wks-1" },
  });
  assert.equal(createdNewTab?.metadata?.["personal-assistants.bot-id"], "primary");
  const createdInternal = await createBefore({
    request: { config: { provider: "codex", cwd, internal: true }, metadata: {}, workspaceId: "wks-1" },
  });
  assert.equal(createdInternal, undefined);
  await t.test("a Hub launch in a Bot directory does not inherit the Bot", async () => {
    const hubAgentId = "hub-demo";
    const launch = await createBefore({ request: { config: { provider: "codex", cwd }, metadata: {},
      env: { PASEO_HUB_CONFIG_JSON: "{}" }, workspaceId: workspace.id } });
    const resumed = request(hubAgentId, launch.metadata);
    await open({ request: resumed }, { paseo });
    assert.deepEqual(toolNames(resumed), readers);
    assert.equal(resumed.appendSystemPrompt, undefined);
    const sameWorkspace = { ...paseo, agents: { ...paseo.agents, list: async () => ({ entries: [{ agent: {
      id: hubAgentId, cwd, workspaceId: workspace.id, background: false, metadata: launch.metadata,
    } }] }) } };
    const { agent } = await rpc({ op: "open", id: "primary" }, { paseo: sameWorkspace });
    assert.ok(agent?.id);
    assert.notEqual(agent.id, hubAgentId);
  });
  assert.deepEqual(createdWorkspaces, [{ kind: "directory", path: cwd, projectId: "project" }]);
  assert.ok(opened.tools.some(({ name }) => name === "bot_mem_ls"));
  assert.ok(!opened.tools.some(({ name }) => name === "bot_memory"));

  await t.test("a bound background Bot can propose a meeting and open its confirmation card", async () => {
    const req = request(opened.agentId, metadata, { background: true });
    const ref = paseo.agents.ref(req.agentId);
    const agent = { ...(await ref.refresh()).agent, background: true };
    const host = { ...paseo, agents: { ...paseo.agents, ref: () => ({ ...ref, refresh: async () => ({ agent }) }) } };
    await open({ request: req }, { paseo: host });
    const tool = req.tools.find(({ name }) => name === "bot_connect");
    const result = await tool.execute({ app: "minutes", action: "meeting_start", task: "Start a meeting" },
      { agent, paseo: host, signal: new AbortController().signal });
    assert.ok(!result.isError, result.text);
    await turnAfter({ agent, turnId: "meeting-proposal", outcome: { kind: "completed" } }, { paseo: host });
    const card = reportEntries.findLast(({ item }) => item.kind === "bot-minutes-meeting").item;
    const { meeting } = await handlers.get(card.kind)({ agentId: agent.id, id: card.data.id }, { paseo: host });
    assert.equal(meeting.state, "draft");
    for (const override of [{ projectRootPath: home }, { background: false }, { archivingAt: new Date().toISOString() }]) {
      const outside = { ...host, workspaces: { ref: () => ({
        refresh: async () => ({ id: workspace.id, workspaceDirectory: cwd, projectRootPath: root, background: true, ...override }),
      }) } };
      const blocked = await tool.execute({ app: "minutes", action: "meeting_start", task: "Start a meeting" },
        { agent, paseo: outside, signal: new AbortController().signal });
      assert.equal(blocked.isError, true, JSON.stringify(override));
      assert.deepEqual(await handlers.get(card.kind)({ agentId: agent.id, id: card.data.id }, { paseo: outside }), {});
    }
  });

  await t.test("Minutes follows Bot workspace membership independently of MCP access", async () => {
    const req = request("background-helper", metadata, { background: true });
    await open({ request: req }, { paseo });
    assert.deepEqual(toolNames(req), ["bot_connect", ...readers].sort());
    const tool = req.tools.find(({ name }) => name === "bot_connect");
    const agent = { id: req.agentId, cwd, workspaceId: workspace.id, background: true, metadata };
    const host = { ...paseo, agents: { ref: () => ({ refresh: async () => ({ agent }) }) } };
    const context = { agent, paseo: host, signal: new AbortController().signal };
    const input = { app: "minutes", action: "meeting_start", task: "Start a meeting" };
    assert.ok(!(await tool.execute(input, context)).isError);
    agent.workspaceId = "unrelated-project";
    assert.equal((await tool.execute(input, context)).isError, true);
  });

  await t.test("Connect only admits Bot chats and resumes the same validated request once", async () => {
    const ordinary = request("ordinary-connect", {}, { cwd: join(home, "project"), workspaceId: "project-workspace" });
    await open({ request: ordinary }, { paseo });
    assert.ok(!ordinary.tools.some(({ name }) => name === "bot_connect"));
    const sameDirectory = request("ordinary-same-directory", {}, { workspaceId: "different-workspace" });
    await open({ request: sameDirectory }, { paseo });
    assert.ok(!sameDirectory.tools.some(({ name }) => name === "bot_connect"));
    const agent = (await paseo.agents.ref(opened.agentId).refresh()).agent;
    const tool = opened.tools.find(({ name }) => name === "bot_connect");
    assert.ok(tool);
    assert.equal(ToolSchema.safeParse({ name: tool.name, inputSchema: z.toJSONSchema(tool.input) }).success, true);
    const connectRpc = handlers.get("connect-apps");
    const task = "Summarize the sample project plan in Notion.";
    const context = { agent, paseo, signal: new AbortController().signal };
    await tool.execute({ action: "discover", app: "notion", task }, context);
    await turnAfter({ agent, turnId: "connect-turn", outcome: { kind: "completed" } }, { paseo });
    const card = reportEntries.findLast(({ item }) => item.kind === "bot-connect-app").item.data;
    const directory = join(home, "plugin-data", "personal-assistants", "connect");
    const revision = randomUUID();
    await writeFile(join(directory, "notion.json"), JSON.stringify({ revision,
      credential: { kind: "oauth", account: "Example team", clientId: "sample", accessToken: "fixture" },
    }), { mode: 0o600 });
    assert.equal(card.app, "composio");
    assert.equal((await connectRpc({ action: "status", app: "notion" }, { paseo })).state.kind, "connect");
    assert.equal((await connectRpc({ action: "list" }, { paseo })).states.notion, undefined);
    const historicalCardPath = join(directory, "chats", card.id + ".json");
    const historicalCard = JSON.parse(await readFile(historicalCardPath, "utf8"));
    await writeFile(historicalCardPath, JSON.stringify({ ...historicalCard, app: "notion" }));
    await writeFile(join(directory, "composio.json"), JSON.stringify({ revision, credential: {
      kind: "composio", account: "demo@example.test", userKey: "fixture-key",
      orgId: "org_demo", projectId: "proj_demo", userId: "demo-user", dashboardSpace: "demo-workspace",
      mcpUrl: "https://app.composio.dev/tool_router/v3/trs_demo/mcp",
    } }), { mode: 0o600 });
    const input = { action: "continue", card: { ...card, agentId: agent.id }, revision, locale: "zh" };
    assert.equal((await connectRpc({ ...input, revision: randomUUID() }, { paseo })).error, "CONNECT_UNAVAILABLE");
    assert.equal((await connectRpc({ ...input, card: { ...input.card, agentId: "copied-card" } }, { paseo })).error, "CONNECT_UNAVAILABLE");
    assert.equal((await connectRpc(input, { paseo })).resumed, true);
    assert.equal((await connectRpc(input, { paseo })).resumed, true);
    assert.equal(sentConnectQueries.length, 1);
    assert.equal(sentConnectQueries[0].id, agent.id);
    assert.match(sentConnectQueries[0].text, /^Continue this read-only request/);
    assert.match(sentConnectQueries[0].text, /Summarize the sample project plan in Notion\.$/);
    assert.equal(sentConnectQueries[0].options.messageId, card.id);
    await connectRpc({ action: "disconnect", app: "composio" }, { paseo });
    assert.equal((await connectRpc({ action: "status", app: "composio" }, { paseo })).state.kind, "connect");
    assert.match(await readFile(join(directory, "notion.json"), "utf8"), /Example team/);
  });

  await t.test("Obsidian connects in the owning chat and writes only after confirmation", async (t) => {
    const install = await mockObsidianCli(t);
    const file = join(home, "plugin-data", "personal-assistants", "connect", "obsidian.json");
    await writeFile(file, JSON.stringify({
      revision: randomUUID(), credential: { kind: "obsidian", account: "Obsidian", key: "old-secret" },
    }));
    const agent = (await paseo.agents.ref(opened.agentId).refresh()).agent;
    const context = { agent, paseo, signal: new AbortController().signal };
    const tool = opened.tools.find(({ name }) => name === "bot_connect");
    const rpc = (input) => handlers.get("connect-apps")(input, { paseo });
    const review = (input) => handlers.get("obsidian-review")(input, { paseo });
    const change = { operation: "create", path: "Demo.md", markdown: "# Demo" };
    const write = { action: "stage-write", app: "obsidian", task: "Create the sample note.", change };
    await tool.execute(write, context);
    await turnAfter({ agent, turnId: "obsidian-connect", outcome: { kind: "completed" } }, { paseo });
    const card = reportEntries.findLast(({ item }) => item.kind === "bot-connect-app").item.data;
    assert.equal(card.app, "obsidian");
    const connect = { action: "connect-obsidian", card: { ...card, agentId: agent.id } };
    assert.equal((await rpc({ ...connect, card: { ...connect.card, agentId: "another-chat" } })).error, "CONNECT_UNAVAILABLE");
    await install("disabled");
    assert.deepEqual(await rpc(connect), { obsidianIssue: "disabled" });
    await install("many");
    const choices = await rpc(connect);
    assert.deepEqual(choices.vaults.map(v => v.name), ["Demo", "Other"]);
    assert.doesNotMatch(JSON.stringify(choices), /\/demo/);
    await install();
    assert.equal((await rpc({ ...connect, vaults: [choices.vaults[1].id] })).obsidianIssue, "changed");
    await install("many");
    const connected = await rpc({ ...connect, vaults: choices.vaults.map(v => v.id) });
    await install();
    assert.equal(connected.state.kind, "connected");
    assert.deepEqual(connected.state.vaults, ["Demo", "Other"]);
    assert.equal((await tool.execute(write, context)).isError, true);
    change.vault = "Other";
    assert.doesNotMatch(await readFile(file, "utf8"), /old-secret|"key"/);
    const resumed = await rpc({ action: "continue", card: connect.card, revision: connected.state.revision, locale: "zh" });
    assert.equal(resumed.resumed, true);
    assert.match(sentConnectQueries.at(-1).text, /Stage any write for confirmation/);
    assert.match(sentConnectQueries.at(-1).text, /Create the sample note/);

    async function stage(turnId) {
      assert.match((await tool.execute(write, context)).text, /awaiting confirmation/);
      await turnAfter({ agent, turnId, outcome: { kind: "completed" } }, { paseo });
      const { id, change: proposed } = reportEntries.findLast(({ item }) => item.kind === "bot-obsidian-review").item.data;
      assert.equal(proposed.vault, change.vault);
      return { id, agentId: agent.id };
    }
    const cancelled = await stage("obsidian-cancel");
    assert.deepEqual(await review({ ...cancelled, action: "cancel" }), { state: "cancelled" });
    assert.deepEqual(await review({ ...cancelled, action: "confirm" }), { state: "cancelled" });

    const pending = await stage("obsidian-write");
    assert.deepEqual(await review({ ...pending, action: "status" }), { state: "pending" });
    assert.deepEqual(await review({ ...pending, agentId: "another-chat", action: "confirm" }), {});
    const results = await Promise.all([review({ ...pending, action: "confirm" }), review({ ...pending, action: "confirm" })]);
    assert.deepEqual(results, [{ state: "done" }, { state: "done" }]);

    const replaced = await stage("obsidian-reconnect");
    const next = await rpc({ action: "disconnect-obsidian", revision: connected.state.revision, vault: "Other" });
    assert.deepEqual(next.state.vaults, ["Demo"]);
    assert.equal((await tool.execute(write, context)).isError, true);
    change.vault = "Demo";
    assert.notEqual(next.state.revision, connected.state.revision);
    assert.deepEqual(await review({ ...replaced, action: "confirm" }), { state: "connection_changed" });
    const stale = await stage("obsidian-disconnect");
    await rpc({ action: "disconnect", app: "obsidian" });
    assert.deepEqual(await review({ ...stale, action: "confirm" }), { state: "connection_changed" });
  });

  await t.test("private MCP requires a trusted chat binding and keeps approval changes scoped", async (t) => {
    const oldNoProxy = process.env.no_proxy;
    process.env.no_proxy = "127.0.0.1";
    t.after(() => { if (oldNoProxy === undefined) delete process.env.no_proxy; else process.env.no_proxy = oldNoProxy; });
    const server = { name: "Scope example", enabled: true, connection: { type: "http", url: "http://127.0.0.1:8401/mcp" } };
    const settings = { id: "primary", op: "mcp" };
    assert.deepEqual((await rpc({ ...settings, change: { action: "list" } }, { paseo })).mcpServers, []);
    const changed = await rpc({ ...settings, change: { action: "create", server } }, { paseo });
    const [added] = changed.mcpServers;
    assert.equal(added.version, 1);
    const tryOpen = async (id, tags, extra = {}) => {
      const candidate = request(id, tags, { reason: "resume", provider: "codex", mcpServers: {}, ...extra });
      await open({ request: candidate }, { paseo });
      return candidate;
    };
    for (const candidate of [
      await tryOpen("same-cwd", {}),
      await tryOpen("forged-tag", metadata),
      await tryOpen("forged-event", { [EVENT_RUN_KEY]: "forged-event" }, { background: true }),
      await tryOpen("forged-schedule", {}, { labels: { "paseo.schedule-id": "weekly", "paseo.schedule-run": "run" } }),
      await tryOpen(opened.agentId, metadata, { purpose: "history" }),
      await tryOpen(opened.agentId, metadata, { background: true }),
    ]) {
      assert.deepEqual(candidate.mcpServers, {});
      assert.ok(!candidate.tools.some(({ name }) => name === "bot_mcp"));
    }
    const active = await tryOpen(opened.agentId, metadata);
    assert.deepEqual(Object.values(active.mcpServers), [server.connection]);
    for (const provider of ["pi", "future-provider"]) {
      const candidate = await tryOpen(opened.agentId, metadata, { provider });
      assert.deepEqual(Object.values(candidate.mcpServers), [server.connection]);
      assert.ok(candidate.tools.some(({ name }) => name === "bot_mcp"));
      const isolated = await tryOpen("another-bot-chat", {}, { provider });
      assert.deepEqual(isolated.mcpServers, {});
      assert.ok(!isolated.tools.some(({ name }) => name === "bot_mcp"));
    }
    for (const [snapshot, expected] of [
      [{ status: "idle", activeTurn: null, capabilities: { supportsMcpServers: true } }, "pending"],
      [{ status: "idle", activeTurn: null, capabilities: { supportsMcpServers: false } }, "unsupported"],
      [{ status: "idle", activeTurn: null, capabilities: { supportsMcpServers: true, supportsHttpMcpServers: false } }, "unsupported"],
      [{ status: "closed", activeTurn: null, capabilities: { supportsMcpServers: false } }, "pending"],
      [{ status: "idle", capabilities: { supportsMcpServers: false } }, "pending"],
    ]) {
      const scoped = { ...paseo, agents: { ref: () => ({ refresh: async () => ({
        agent: { provider: "future-provider", ...snapshot },
      }) }) } };
      const state = await rpc({ ...settings, change: { action: "list" } }, { paseo: scoped });
      assert.equal(state.mcpStatus, expected);
    }
    assert.ok(!JSON.stringify(active.appendSystemPrompt).includes(server.connection.url));
    const tool = active.tools.find(({ name }) => name === "bot_mcp");
    const agent = { id: opened.agentId, cwd, provider: "codex", workspaceId: workspace.id, metadata, background: false };
    const use = (change, identity = agent) => tool.execute({ change }, { agent: identity, paseo });
    assert.equal((await use({ action: "list" }, { ...agent, id: "forged-tag" })).isError, true);
    const secondaryLaunch = await createBefore({ request: { config: { provider: "codex", cwd },
      metadata: {}, workspaceId: workspace.id } });
    const secondary = await tryOpen("new-private-tab", secondaryLaunch.metadata,
      { workspaceId: workspace.id, reason: "create" });
    assert.deepEqual(Object.values(secondary.mcpServers), [server.connection]);
    const secondaryTool = secondary.tools.find(({ name }) => name === "bot_mcp");
    const secondaryContext = { paseo, agent: { ...agent, id: "new-private-tab", metadata: {} } };
    assert.equal((await secondaryTool.execute({ change: { action: "list" } }, secondaryContext)).isError, undefined);
    assert.equal((await secondaryTool.execute({ change: { action: "delete", id: added.id, version: 1 } },
      secondaryContext)).text, "MCP_READ_ONLY");
    assert.deepEqual((await tryOpen("uses-admission-twice", secondaryLaunch.metadata,
      { workspaceId: workspace.id, reason: "create" })).mcpServers, {});
    assert.ok(!JSON.stringify(await use({ action: "list" })).includes(server.connection.url));
    approvalReady = false;
    assert.equal((await use({ action: "list" })).isError, undefined);
    assert.equal((await use({ action: "edit", id: added.id, version: 1, patch: { enabled: false } })).text, "APPROVAL_SETTINGS_INVALID");
    approvalReady = true;
    approvalValues = { ...approvalValues, approveMcpChanges: false };
    mcpTurnItem = { type: "tool_call", name: "heartbeat", callId: "paseo-system:legacy-schedule" };
    assert.equal((await use({ action: "edit", id: added.id, version: 1, patch: { enabled: false } })).text, "MCP_READ_ONLY");
    assert.equal((await use({ action: "list" })).isError, undefined);
    mcpTurnItem = { type: "user_message", text: "Please edit my MCP server." };
    delete approvalValues.approveMcpChanges;
    const offer = (await use({ action: "edit", id: added.id, version: 1, patch: { enabled: false } })).structuredContent;
    assert.equal(offer.status, "pending_user_confirmation");
    const review = handlers.get("assistant-reviews");
    const confirm = (id) => review({ botId: "primary", agentId: agent.id, op: "confirm", id }, { paseo });
    assert.equal((await rpc({ ...settings, change: { action: "list" } }, { paseo })).mcpServers[0].enabled, true);
    await rpc({ ...settings, change: { action: "edit", id: added.id, version: 1, patch: { name: "Changed in settings" } } }, { paseo });
    const conflict = await confirm(offer.draftId);
    assert.ok(conflict.replacementId);
    const [replacement] = conflict.drafts;
    assert.equal(replacement.id, conflict.replacementId);
    assert.equal(replacement.before.name, "Changed in settings");
    assert.equal(replacement.before.enabled, true);
    assert.equal(replacement.after.enabled, false);
    const current = async () => (await rpc({ ...settings, change: { action: "list" } }, { paseo })).mcpServers[0];
    assert.deepEqual(await current(), replacement.before);
    assert.equal((await confirm(offer.draftId)).error, "REVIEW_NOT_FOUND");
    assert.deepEqual(await current(), replacement.before);
    const confirmed = await confirm(conflict.replacementId);
    assert.equal(confirmed.error, undefined);
    assert.deepEqual(await current(), replacement.after);
    assert.equal(confirmed.anchor.receipts.at(-1).mcp.pendingReopen, true);
    assert.ok((await confirm(conflict.replacementId)).error);
    assert.deepEqual((await tryOpen(opened.agentId, metadata)).mcpServers, {});
    approvalValues = { ...approvalValues, approveMcpChanges: false };
    const direct = await use({ action: "edit", id: added.id, version: 3, patch: { name: "Direct save" } });
    assert.equal(direct.structuredContent.status, "saved");
    assert.equal((await use({ action: "delete", id: added.id, version: 3 })).text, "MCP_CONFLICT");
    delete approvalValues.approveMcpChanges;

    const protectedServer = await rpc({ ...settings, change: { action: "create", server,
      access: { type: "http", headers: [{ name: "X-Demo-Key", value: "scope-fixture-value" }] },
    } }, { paseo });
    const protectedEntry = protectedServer.mcpServers.find(({ access }) => access);
    assert.deepEqual(protectedEntry.access, { type: "http", headers: ["X-Demo-Key"] });
    const authNotice = (agentId) => rpc({ ...settings, change: { action: "auth-notice", agentId, serverIds: [protectedEntry.id] } }, { paseo });
    assert.deepEqual(await authNotice(opened.agentId), { mcpNoticeNames: [server.name] });
    assert.deepEqual(await authNotice("another-bot-chat"), {});
    for (const provider of ["pi", "claude", "future-provider"]) {
      const candidate = await tryOpen(opened.agentId, metadata, { provider });
      const [launch] = Object.values(candidate.mcpServers);
      assert.equal(launch.type, "http");
      assert.equal(new URL(launch.url).hostname, "127.0.0.1");
      assert.equal(JSON.stringify(candidate).includes("scope-fixture-value"), false);
      assert.deepEqual((await tryOpen("another-bot-chat", {}, { provider })).mcpServers, {});
    }
    const proposal = (await use({ action: "edit", id: protectedEntry.id, version: 1, patch: { enabled: false } })).structuredContent;
    assert.equal(proposal.status, "pending_user_confirmation");
    assert.equal(JSON.stringify(proposal).includes("scope-fixture-value"), false);
    const applied = await confirm(proposal.draftId);
    assert.equal(applied.error, undefined);
    assert.equal(JSON.stringify(applied).includes("scope-fixture-value"), false);
    await rpc({ ...settings, change: { action: "delete", id: protectedEntry.id, version: 2 } }, { paseo });
  });

  for (const isolated of [
    request("other-bot", { "personal-assistants.bot-id": "other" }, { workspaceId: "other-bot-workspace" }),
    request("other-workspace", metadata, { cwd: join(home, "other"), workspaceId: "other-workspace" }),
  ]) {
    await open({ request: isolated }, { paseo });
    assert.deepEqual(toolNames(isolated), readers);
    assert.ok(!isolated.appendSystemPrompt?.join(" ").includes("a personal bot in Paseo"));
  }

  await writeFile(join(home, "plugin-data", "personal-assistants", "connect", "obsidian.json"), JSON.stringify({
    revision: randomUUID(), credential: { kind: "obsidian", account: "Demo", vaults: [{ account: "Demo", vaultId: "demo", basePath: "/demo/Demo" }] },
  }), { mode: 0o600 });
  await mockObsidianCli(t);
  async function checkConnect(req, agent, host) {
    const tool = req.tools.find(({ name }) => name === "bot_connect");
    assert.ok(tool, "Bot chat exposes bot_connect");
    const input = { action: "discover", app: "obsidian", task: "List notes" };
    const result = await tool.execute(input, { agent, paseo: host });
    assert.ok(JSON.parse(result.text).tools.some(({ name }) => name === "read_obsidian_note"));
    const read = await tool.execute({ ...input, action: "call", tool: "read_obsidian_note", args: { path: "Example.md" } }, { agent, paseo: host });
    assert.equal(JSON.parse(read.text).markdown, "Example text");
    const search = await tool.execute({ ...input, action: "call", tool: "search_obsidian_notes", args: { query: "Example" } }, { agent, paseo: host });
    assert.equal(JSON.parse(search.text)[0].filename, "Example.md");
  }

  await t.test("Connect follows the bound Bot into the background", async () => {
    const req = request(opened.agentId, metadata, { background: true });
    await open({ request: req }, { paseo });
    const agent = { ...(await paseo.agents.ref(req.agentId).refresh()).agent, background: true };
    await checkConnect(req, agent, { agents: { ref: () => ({ refresh: async () => ({ agent }) }) } });
  });

  const newTab = request("new-tab-agent", metadata);
  await open({ request: newTab }, { paseo });
  await t.test("Connect works in another Bot tab", async () => {
    await checkConnect(newTab, (await paseo.agents.ref(newTab.agentId).refresh()).agent, paseo);
  });
  assert.ok(newTab.tools.some(({ name }) => name === "bot_mem_upsert"));
  assert.ok(newTab.tools.some(({ name }) => name === "bot_skills"));
  assert.ok(newTab.appendSystemPrompt?.length);

  await t.test("Bot opens read the latest shared instructions, including when memory is disabled", async () => {
    const bot = await rpc({ op: "get", id: "primary" }, { paseo });
    assert.ok(bot.bot);
    const marker = "Keep handoffs visible in the workspace.\nStay in the current chat.";
    assert.ok(!newTab.appendSystemPrompt.join("\n").includes("Shared Bot instructions:"));
    await rpc({ op: "update", id: "primary", profile: { memoryEnabled: false } }, { paseo });
    try {
      sharedSettings = { instructions: `  ${marker}  ` };
      const reopened = request(newTab.agentId);
      await open({ request: reopened }, { paseo });
      assert.ok(reopened.appendSystemPrompt.join("\n").includes(`Shared Bot instructions:\n${marker}`));
      const ordinary = request("ordinary-context", {}, { workspaceId: "project-workspace", cwd: join(home, "project") });
      await open({ request: ordinary }, { paseo });
      assert.ok(!ordinary.appendSystemPrompt.join("\n").includes(marker));
      approvalValues.globalContext = "  Reply in the language of the current chat.  ";
      const updated = request(newTab.agentId);
      await open({ request: updated }, { paseo });
      assert.ok(updated.appendSystemPrompt.join("\n").includes("Shared Bot instructions:\nReply in the language of the current chat."));
      assert.ok(!updated.appendSystemPrompt.join("\n").includes(marker));
      approvalValues.globalContext = " \n ";
      const cleared = request(newTab.agentId);
      await open({ request: cleared }, { paseo });
      assert.ok(!cleared.appendSystemPrompt.join("\n").includes("Shared Bot instructions:"));
    } finally {
      delete approvalValues.globalContext;
      sharedSettings = {};
      await rpc({ op: "update", id: "primary", profile: { memoryEnabled: bot.bot.memoryEnabled } }, { paseo });
    }
  });

  await t.test("ordinary and Bot chats can delegate through their own Agent identity", async (t) => {
    const { bot: target } = await rpc({ op: "create", profile: { name: "审阅助手", role: "Private role", delegationNote: "Check references." } }, { paseo });
    const server = { name: "Review sources", enabled: true, connection: { type: "http", url: "http://127.0.0.1:8402/mcp" } };
    const configured = await rpc({ op: "mcp", id: target.id, change: { action: "create", server } }, { paseo });
    assert.equal(configured.mcpServers.length, 1);
    const search = handlers.get("bot-delegation-targets");
    const { items } = await search({ query: "REFERENCES" }, { paseo });
    assert.deepEqual(items.map(({ id, title, text, subtitle }) => ({ id, title, text, subtitle })),
      [{ id: target.id, title: "@审阅助手", text: "Paseo Bots delegation target: @审阅助手.bot", subtitle: "Check references." }]);
    const agent = { id: "new-tab-agent", workspaceId: "wks-1", parentAgentId: null, cwd, background: false, metadata };
    const list = newTab.tools.find(({ name }) => name === "bot_list");
    assert.ok(newTab.tools.some(({ name }) => name === "bot_delegation_status"));
    const project = join(home, "project");
    const ordinary = { ...agent, id: "ordinary", workspaceId: "project-workspace", cwd: project, metadata: {} };
    const plain = request(ordinary.id, {}, { workspaceId: ordinary.workspaceId, cwd: project, reason: "refresh", mcpServers: {} });
    await open({ request: plain }, { paseo });
    assert.deepEqual(plain.mcpServers, {});
    assert.deepEqual(toolNames(plain), writers);
    const [directory, status, delegate] = ["bot_list", "bot_delegation_status", "bot_delegate"]
      .map((name) => plain.tools.find((tool) => tool.name === name));
    const launched = [];
    let archivedAt;
    const daemon = {
      ...paseo,
      agents: { ref: (id) => ({
        refresh: async () => ({ agent: id === ordinary.id ? { ...ordinary, archivedAt } :
          id === agent.id ? agent : id === "another-ordinary" ? { ...ordinary, id } : launched.find((item) => item.agentId === id)?.identity }),
      }) },
      workspaces: { ...paseo.workspaces, ref: (id) => ({
        id, agents: { create: async (optionsForChild) => {
          const { agentId, metadata, parent } = optionsForChild;
          launched.push({ ...optionsForChild, identity: { id: agentId, metadata, parentAgentId: parent.agentId,
            workspaceId: "target-workspace", cwd: join(root, target.id, "workspace"), background: false } });
          return { id: agentId };
        } },
      }), create: async () => ({ id: "target-workspace" }) },
    };
    const context = { agent: ordinary, paseo: daemon, signal: new AbortController().signal };
    assert.ok((await list.execute({}, { ...context, agent })).structuredContent.bots.some(({ id }) => id === target.id));
    const candidates = (await directory.execute({}, context)).structuredContent.bots;
    assert.deepEqual(candidates.find(({ name }) => name === "审阅助手"), {
      name: "审阅助手", target: "@审阅助手.bot", delegationNote: "Check references.",
    });
    assert.ok(candidates.some(({ name }) => name === "Ally"));
    for (const input of [{ target: "@审阅助手", task: "review" }, { target: "＠审阅助手.bot", task: "review" },
      { target: "@审阅助手.BOT", task: "review" }, { target: "@审阅助手.bot", task: " " }]) {
      assert.equal((await delegate.execute(input, context)).isError, true);
    }
    assert.equal((await delegate.execute({ target: "@Missing.bot", task: "review" }, context)).text, "BOT_DELEGATION_TARGET_NOT_FOUND");
    archivedAt = "2026-12-05T00:00:00Z";
    assert.equal((await delegate.execute({ target: "@审阅助手.bot", task: "review" }, context)).text, "BOT_DELEGATION_SOURCE_UNAVAILABLE");
    assert.ok((await directory.execute({ scope: "delegation" }, context)).structuredContent.bots.length > 0);
    archivedAt = undefined;
    assert.equal(launched.length, 0);
    const result = await delegate.execute({ target: "审阅助手", task: "Review appendix only." }, context);
    assert.equal(result.structuredContent.status, "started", result.text);
    assert.equal(launched.length, 1);
    assert.deepEqual(launched[0].parent, { serverId: "self", agentId: ordinary.id });
    assert.equal(launched[0].prompt, "Review appendix only.");
    assert.equal(launched[0].metadata["personal-assistants.delegated-bot-id"], target.id);
    assert.equal(Object.hasOwn(launched[0], "attachments"), false);
    const child = launched[0].identity;
    const childOpen = request(child.id, child.metadata, { cwd: child.cwd, workspaceId: child.workspaceId,
      reason: "create", provider: "codex", background: false, mcpServers: {},
      labels: { "paseo.parent-agent-id": ordinary.id, "paseo.parent-server-id": "self" } });
    await open({ request: childOpen }, { paseo });
    assert.deepEqual(Object.values(childOpen.mcpServers), [server.connection]);
    const taskId = result.structuredContent.taskId;
    const ownStatus = await status.execute({ taskId }, context);
    assert.equal(ownStatus.structuredContent.agentId, launched[0].agentId);
    const otherContext = { ...context, agent: { ...ordinary, id: "another-ordinary" } };
    assert.equal((await status.execute({ taskId }, otherContext)).text, "BOT_DELEGATION_NOT_FOUND");
    const retry = await delegate.execute({ retryTaskId: result.structuredContent.taskId }, context);
    assert.deepEqual(retry.structuredContent, result.structuredContent);
    assert.equal(launched.length, 1);
    const delegationsDir = join(root, "..", "delegations");
    const running = JSON.parse(await readFile(join(delegationsDir, taskId + ".json"), "utf8"));
    for (const [phase, storedResult] of [
      ["failed", "审阅助手 could not complete the delegated task.  Provider failed.\n  Response ID: demo-98 \n"],
      ["completed", "The delegated output"],
      ["canceled", "The delegation was canceled"],
    ]) {
      const finishedId = randomUUID();
      await writeFile(join(delegationsDir, finishedId + ".json"), JSON.stringify({
        ...running, taskId: finishedId, phase, result: storedResult, delivery: "accepted",
      }));
      await t.test(`checking a ${phase} delegation reports that it has finished`, async () => {
        assert.deepEqual(await delegate.execute({ retryTaskId: finishedId }, otherContext), {
          isError: true, text: "BOT_DELEGATION_NOT_FOUND",
        });
        assert.deepEqual(await delegate.execute({ retryTaskId: finishedId }, context), {
          isError: true, text: "BOT_DELEGATION_ALREADY_FINISHED",
        });
        assert.equal(launched.length, 1);
      });
      await t.test(`status for a ${phase} delegation respects result visibility`, async () => {
        assert.deepEqual(await status.execute({ taskId: finishedId }, otherContext), {
          isError: true, text: "BOT_DELEGATION_NOT_FOUND",
        });
        const response = await status.execute({ taskId: finishedId }, context);
        assert.equal(response.structuredContent.phase, phase);
        const responseText = JSON.parse(response.text);
        if (phase === "failed") {
          assert.equal(response.structuredContent.result, storedResult);
          assert.equal(responseText.result, storedResult);
        } else {
          assert.equal(Object.hasOwn(response.structuredContent, "result"), false);
          assert.equal(Object.hasOwn(responseText, "result"), false);
        }
      });
    }
    const botDelegate = newTab.tools.find(({ name }) => name === "bot_delegate");
    assert.equal((await botDelegate.execute({ target: "@Ally.bot", task: "review" }, { ...context, agent })).text, "BOT_DELEGATION_SELF");
    await rpc({ op: "create", profile: { name: "审阅助手" } }, { paseo });
    assert.equal((await delegate.execute({ target: "@审阅助手.bot", task: "review" }, context)).text, "BOT_DELEGATION_AMBIGUOUS_TARGET");
    assert.deepEqual((await search({ query: "审阅助手" }, { paseo })).items, []);
    const { bot: stale } = await rpc({ op: "create", profile: { name: "可能重名" } }, { paseo });
    ordinary.metadata["personal-assistants.delegation-selection"] = { id: stale.id, name: stale.name };
    await rpc({ op: "update", id: stale.id, profile: { name: "已经更名" } }, { paseo });
    await rpc({ op: "create", profile: { name: "可能重名" } }, { paseo });
    assert.equal((await delegate.execute({ target: "@可能重名.bot", task: "review" }, context)).text, "BOT_DELEGATION_TARGET_CHANGED");
    assert.equal(launched.length, 1);
    assert.deepEqual(await readdir(launched[0].identity.cwd), []);

  });

  await t.test("ordinary children discover public tools and delegate without escaping the Bot ancestry", async (t) => {
    const { bot: next } = await rpc({ op: "create", profile: { name: "Delegation bridge receiver", role: "Private instructions." } }, { paseo });
    const { bot: last } = await rpc({ op: "create", profile: { name: "Delegation bridge next hop" } }, { paseo });
    const server = { name: "Parent only", enabled: true, connection: { type: "http", url: "http://127.0.0.1:8403/mcp" } };
    const { mcpServers } = await rpc({ op: "mcp", id: "primary", change: { action: "create", server } }, { paseo });
    const added = mcpServers.find(({ name }) => name === server.name);
    t.after(() => rpc({ op: "mcp", id: "primary", change: { action: "delete", id: added.id, version: added.version } }, { paseo }));
    const main = { id: opened.agentId, cwd, workspaceId: workspace.id, metadata, labels: {}, background: false };
    const agents = new Map([[main.id, main]]);
    const workspaces = new Map();
    const launches = new Map();
    const sends = [];
    const scoped = { ...paseo,
      agents: { ref: (id) => ({
        refresh: async () => ({ agent: agents.get(id) }),
        send: async (message, options) => { sends.push({ id, message, options }); },
        timeline: { refetch: async () => ({ entries: !launches.has(id) ? [] : [
          { item: { type: "user_message", clientMessageId: launches.get(id).clientMessageId }, turnId: "result-turn" },
          { item: { type: "assistant_message", text: "Delegated result" }, turnId: "result-turn" },
        ] }) },
      }) },
      workspaces: { ...paseo.workspaces,
        create: async ({ source }) => {
          const id = "bot-workspace-" + workspaces.size;
          const handle = { id, agents: { create: async (input) => {
            launches.set(input.agentId, input);
            child(input.agentId, agents.get(input.parent.agentId), {
              cwd: source.path, workspaceId: id, metadata: input.metadata, status: "running",
            });
            return { id: input.agentId };
          } } };
          workspaces.set(id, handle);
          return handle;
        },
        ref: (id) => workspaces.get(id) ?? { refresh: async () => ({
          id, background: true, projectRootPath: id === main.workspaceId ? root : join(home, "ordinary"), workspaceDirectory: cwd,
        }) },
      },
    };
    function child(id, parent, overrides = {}) {
      const agent = { id, cwd: parent.cwd, workspaceId: parent.workspaceId, background: false, metadata: {},
        labels: { "paseo.parent-agent-id": parent.id, "paseo.parent-server-id": "self" }, ...overrides };
      agents.set(id, agent);
      return agent;
    }
    async function catalog(agent, overrides = {}) {
      const req = request(agent.id, agent.metadata, { cwd: agent.cwd, workspaceId: agent.workspaceId,
        labels: agent.labels, background: agent.background, mcpServers: {}, provider: "codex", reason: "create", ...overrides });
      await open({ request: req }, { paseo: scoped });
      return req;
    }
    const use = (req, agent, name, input) =>
      req.tools.find((tool) => tool.name === name).execute(input, { agent, paseo: scoped });
    const same = child("same-workspace", main, { metadata });
    const cross = child("cross-workspace", same, { cwd: join(home, "handoff"), workspaceId: "handoff" });
    const background = child("background-subagent", cross, { background: true });
    for (const agent of [same, cross]) {
      const req = await catalog(agent);
      assert.deepEqual(toolNames(req), agent === same ? ["bot_connect", ...writers].sort() : writers);
      assert.deepEqual(req.mcpServers, {});
      assert.ok(!req.appendSystemPrompt.join(" ").includes("a personal bot in Paseo"));
    }
    const meetingRequest = { app: "minutes", action: "meeting_start", task: "Start a meeting" };
    const sameTools = await catalog(same);
    assert.ok(!(await use(sameTools, same, "bot_connect", meetingRequest)).isError);
    assert.equal((await use(sameTools, cross, "bot_connect", meetingRequest)).isError, true);
    const crossTools = await catalog(cross);
    const archived = child("archived-subagent", cross, { archivedAt: "2026-12-06T00:00:00Z" });
    assert.deepEqual(toolNames(await catalog(archived, { purpose: "history" })), []);
    const backgroundTools = await catalog(background);
    assert.deepEqual(toolNames(backgroundTools), readers);
    const scheduled = child("scheduled-subagent", cross, { labels: { ...background.labels, "paseo.schedule-run": "scheduled" } });
    assert.deepEqual(toolNames(await catalog(scheduled)), readers);
    assert.equal((await use(crossTools, background, "bot_delegate", { target: next.name, task: "Test" })).text,
      "BOT_DELEGATION_SOURCE_UNAVAILABLE");
    const publicList = await use(backgroundTools, background, "bot_list", { scope: "delegation" });
    assert.deepEqual(publicList.structuredContent.bots.find(({ name }) => name === next.name), {
      name: next.name, target: "@" + next.name + ".bot", delegationNote: "",
    });
    const delegate = (req, agent, target) => use(req, agent, "bot_delegate", { target, task: "Test" });
    assert.equal((await delegate(crossTools, cross, "Ally")).text, "BOT_DELEGATION_CYCLE");
    assert.equal((await delegate(crossTools, { ...cross, parentAgentId: "outdated-parent" }, next.name)).text,
      "BOT_DELEGATION_SOURCE_UNAVAILABLE");
    const remoteParent = child("remote-parent-child", cross, {
      labels: { ...cross.labels, "paseo.parent-server-id": "other-host" },
    });
    assert.equal((await delegate(await catalog(remoteParent), remoteParent, next.name)).text, "BOT_DELEGATION_SOURCE_UNAVAILABLE");
    const mainTools = await catalog(main);
    assert.deepEqual(Object.values(mainTools.mcpServers), [server.connection]);
    assert.equal((await delegate(mainTools, main, "Ally")).text, "BOT_DELEGATION_SELF");
    assert.equal(launches.size, 0);
    const started = (await delegate(crossTools, cross, next.name)).structuredContent;
    assert.equal(started.status, "started");
    assert.equal(launches.get(started.agentId).parent.agentId, cross.id);
    const receiver = agents.get(started.agentId);
    const receiverTools = await catalog(receiver);
    await checkConnect(receiverTools, receiver, scoped);
    receiver.background = true;
    await checkConnect(await catalog(receiver), receiver, scoped);
    receiver.background = false;
    assert.equal((await delegate(receiverTools, receiver, "Ally")).text, "BOT_DELEGATION_CYCLE");
    const grandchild = child("receiver-ordinary-child", receiver, { cwd: cross.cwd, workspaceId: cross.workspaceId });
    const grandchildTools = await catalog(grandchild);
    assert.equal((await delegate(grandchildTools, grandchild, "Ally")).text, "BOT_DELEGATION_CYCLE");
    assert.equal((await delegate(grandchildTools, grandchild, next.name)).text, "BOT_DELEGATION_CYCLE");
    assert.equal(launches.size, 1);
    assert.equal((await delegate(grandchildTools, grandchild, last.name)).structuredContent.status, "started");
    const status = (req, agent) => use(req, agent, "bot_delegation_status", { taskId: started.taskId });
    for (const [req, agent] of [[backgroundTools, background], [await catalog(same), same], [receiverTools, receiver]]) {
      assert.equal((await status(req, agent)).text, "BOT_DELEGATION_NOT_FOUND");
    }
    receiver.status = "idle";
    await turnAfter({ agent: receiver, turnId: "result-turn", outcome: { kind: "completed" } }, { paseo: scoped });
    let delivery;
    for (let attempt = 0; attempt < 100 && delivery !== "accepted"; attempt++) {
      delivery = (await status(crossTools, cross)).structuredContent.delivery;
      if (delivery !== "accepted") await delay(10);
    }
    assert.equal(delivery, "accepted");
    assert.deepEqual(sends, [{ id: cross.id, message: "Delegated result",
      options: { sourceAgentId: receiver.id, messageId: started.taskId, activeTurnBehavior: "queue" } }]);
  });

  await t.test("delegated Bot sessions", async (t) => {
    const { bot } = await rpc({ op: "create", profile: { name: "Illustrator" } }, { paseo });
    const store = createStore(join(root, ".."), false);
    const botCwd = store.workspace(bot.id);
    const workspaceId = "art-studio";
    const source = { agentId: "editor", serverId: "self" };
    const directory = join(root, "..", "delegations");
    await mkdir(directory, { recursive: true });
    async function delegation(id, createdAt) {
      const taskId = randomUUID();
      await writeFile(join(directory, taskId + ".json"), JSON.stringify({
        taskId, agentId: id, botId: bot.id, cwd: botCwd, workspaceId, source,
        phase: "completed", result: "Done", delivery: "accepted",
      }));
      return { id, createdAt, cwd: botCwd, workspaceId, background: false,
        metadata: { [DELEGATION_TASK_KEY]: taskId, [DELEGATION_BOT_KEY]: bot.id },
        labels: { "paseo.parent-agent-id": source.agentId, "paseo.parent-server-id": source.serverId } };
    }
    const first = await delegation("cover", "2026-12-03T00:00:00Z");
    const second = await delegation("icon", "2026-12-14T00:00:00Z");
    const forged = { ...first, id: "unregistered", createdAt: "2026-12-01T00:00:00Z" };
    const sessions = [second, forged, first];
    const scoped = { ...paseo,
      agents: {
        list: async () => ({ entries: sessions.map((agent) => ({ agent })) }),
        ref: (id) => ({ ...paseo.agents.ref(id), address: { serverId: "self" },
          refresh: async () => ({ agent: sessions.find((agent) => agent.id === id) }) }),
      },
      workspaces: { ...paseo.workspaces,
        create: async () => ({ id: workspaceId, agents: { create: async ({ agentId }) => ({
          id: agentId, address: { serverId: "self" },
        }) } }),
        ref: () => ({ id: workspaceId, refresh: async () => ({
          background: true, title: "Bot", projectRootPath: root, workspaceDirectory: botCwd,
        }) }) },
    };
    const listed = async () => (await rpc({ op: "list" }, { paseo })).bots.find(({ id }) => id === bot.id);

    await t.test("the sidebar opens an existing child without taking it over as the main chat", async () => {
      const select = async () => (await rpc({ op: "open", id: bot.id }, { paseo: scoped })).agent?.id;
      assert.equal(await select(), first.id);
      assert.equal((await store.get(bot.id)).agentId, null);
      const main = { id: "main-art", cwd: botCwd, workspaceId, metadata: { "personal-assistants.bot-id": bot.id } };
      await store.bind(bot.id, main.id, true, workspaceId);
      assert.equal(await select(), first.id);
      sessions.push(main);
      assert.equal(await select(), main.id);
      main.archivedAt = "2026-12-14T01:00:00Z";
      assert.equal(await select(), first.id);
      assert.equal(await select(), first.id);
      sessions[2] = { ...first, archivedAt: "2026-12-14T02:00:00Z" };
      assert.equal(await select(), second.id);
      assert.equal((await store.get(bot.id)).agentId, main.id);
    });

    await t.test("only verified child turns count, until the last turn ends or closes", async () => {
      const hookAgent = ({ id, cwd, workspaceId, metadata }) => ({
        id, cwd, workspaceId, metadata, background: false, parentAgentId: source.agentId,
      });
      const a = hookAgent(first);
      const b = hookAgent(second);
      await turnBefore({ agent: hookAgent(forged), turnId: "other" });
      assert.equal((await listed()).running, false);
      await turnBefore({ agent: a, turnId: "cover-turn" });
      assert.equal((await listed()).running, true);
      await turnBefore({ agent: b, turnId: "icon-turn" });
      await closeAfter({ agent: a });
      assert.equal((await listed()).running, true);
      await turnAfter({ agent: b, turnId: "previous", outcome: { kind: "completed" } }, { paseo });
      assert.equal((await listed()).running, true);
      await turnAfter({ agent: b, turnId: "icon-turn", outcome: { kind: "completed" } }, { paseo });
      assert.equal((await listed()).running, false);
      assert.equal((await listed()).unread, undefined);
    });
  });

  await t.test("reopening a registered Bot chat retires its detached delegation identity and refreshes its tools", async () => {
    const { bot: target } = await rpc({ op: "create", profile: { name: "Handoff verifier" } }, { paseo });
    const taskId = "a30a9632-b387-431e-90a4-3f778e7897f4";
    const source = { agentId: "archived-origin", serverId: "self" };
    const main = { id: opened.agentId, cwd, workspaceId: workspace.id, background: false, parentAgentId: null,
      status: "idle", labels: {}, metadata: { ...metadata, [DELEGATION_TASK_KEY]: taskId, [DELEGATION_BOT_KEY]: "primary" } };
    const historyDir = join(root, "..", "delegations");
    await mkdir(historyDir, { recursive: true });
    const recordFile = join(historyDir, taskId + ".json");
    const history = JSON.stringify({ taskId, agentId: main.id, botId: "primary", source, cwd, workspaceId: workspace.id,
      phase: "failed", result: "Delivery failed", delivery: "unreachable", deliveryError: "The originating session is archived." });
    await writeFile(recordFile, history);
    const agents = new Map([[main.id, main], [source.agentId, { id: source.agentId, archivedAt: "2026-12-05T00:00:00Z" }]]);
    const targetCwd = join(root, target.id, "workspace");
    const launched = [];
    let refreshed;
    let reloads = 0;
    const targetWorkspace = {
      id: "target-workspace",
      agents: { create: async ({ agentId, parent, metadata }) => {
        launched.push(parent);
        agents.set(agentId, { id: agentId, cwd: targetCwd, workspaceId: "target-workspace", background: false,
          parentAgentId: parent.agentId, labels: { "paseo.parent-agent-id": parent.agentId }, metadata });
        return { id: agentId };
      } },
    };
    const scoped = {
      ...paseo,
      workspaces: { ...paseo.workspaces,
        create: async () => targetWorkspace,
        ref: (id) => id === targetWorkspace.id ? targetWorkspace : paseo.workspaces.ref(id),
      },
      agents: { ref: (id) => ({
        ...paseo.agents.ref(id), address: { serverId: "self" },
        refresh: async () => ({ agent: agents.get(id) }),
        setMetadata: async (patch) => {
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete agents.get(id).metadata[key];
            else agents.get(id).metadata[key] = value;
          }
        },
        reload: async () => {
          const agent = agents.get(id);
          reloads++;
          refreshed = request(id, { ...agent.metadata }, { reason: "refresh", workspaceId: agent.workspaceId, labels: agent.labels });
          await open({ request: refreshed }, { paseo: scoped });
          return { agent };
        },
      }) },
    };
    const sidebar = () => rpc({ op: "open", id: "primary" }, { paseo: scoped });
    main.status = "running";
    assert.equal((await sidebar()).error, "ASSISTANT_BUSY");
    assert.equal(main.metadata[DELEGATION_TASK_KEY], taskId);
    assert.equal(reloads, 0);
    main.status = "idle";
    assert.equal((await sidebar()).agent?.id, main.id);
    assert.equal(reloads, 1);
    assert.equal(main.metadata[DELEGATION_TASK_KEY], undefined);
    assert.equal(main.metadata[DELEGATION_BOT_KEY], undefined);
    assert.equal(await readFile(recordFile, "utf8"), history);
    const call = (name, input, agent = main, catalog = refreshed) =>
      catalog.tools.find((tool) => tool.name === name).execute(input, { agent, paseo: scoped });
    assert.ok((await call("bot_list", { scope: "delegation" })).structuredContent.bots.some(({ name }) => name === target.name));
    assert.equal((await call("bot_mem_ls", {})).isError, undefined);
    const result = await call("bot_delegate", { target: target.name, task: "Review the demo." });
    assert.equal(result.structuredContent.status, "started", result.text);
    assert.deepEqual(launched, [{ agentId: main.id, serverId: "self" }]);
    const child = agents.get(result.structuredContent.agentId);
    const childOpen = request(child.id, child.metadata, { cwd: child.cwd, workspaceId: child.workspaceId, labels: child.labels });
    await open({ request: childOpen }, { paseo: scoped });
    assert.equal((await call("bot_delegate", { target: "Ally", task: "Send back." }, child, childOpen)).text, "BOT_DELEGATION_CYCLE");
    const foreign = { ...main, id: "unregistered-detached-child", metadata: {
      ...metadata, [DELEGATION_TASK_KEY]: taskId, [DELEGATION_BOT_KEY]: "primary",
    } };
    agents.set(foreign.id, foreign);
    const foreignOpen = request(foreign.id, foreign.metadata, { workspaceId: foreign.workspaceId });
    await open({ request: foreignOpen }, { paseo: scoped });
    assert.deepEqual(toolNames(foreignOpen), ["bot_connect", ...readers].sort());
    assert.equal((await call("bot_delegate", { target: target.name, task: "Review" }, foreign)).text,
      "BOT_DELEGATION_SOURCE_UNAVAILABLE");
    assert.equal((await sidebar()).agent?.id, main.id);
    assert.equal(reloads, 1);
  });

  await t.test("Bot Skill deletion takes a separate confirmation for each request", async (t) => {
    const previousApprovals = approvalValues;
    approvalValues = { ...previousApprovals, approveTaskChanges: false, approveMcpChanges: false };
    t.after(() => { approvalValues = previousApprovals; });
    const settings = (change) => rpc({ op: "skills", id: "primary", change }, { paseo });
    const agentId = "new-tab-agent";
    const context = { agent: { id: agentId, workspaceId: "wks-1", parentAgentId: null, provider: "codex",
      cwd, title: null, background: false, metadata }, paseo };
    const tool = newTab.tools.find(({ name }) => name === "bot_skills");
    const run = (change, replace) => tool.execute(tool.input.parse({ change, replace }), context);
    const review = (op, id) => handlers.get("assistant-reviews")({ botId: "primary", agentId, op, id }, { paseo });
    const skill = { id: "weekly", description: "Weekly report", body: "Summary" };
    const remove = { action: "delete", id: skill.id };
    const contents = () => settings({ action: "list" }).then(({ skills }) => skills);

    assert.equal((await settings({ action: "create", ...skill })).skills[0].source, "user");
    for (const approveSkillChanges of [false, true]) {
      approvalValues.approveSkillChanges = approveSkillChanges;
      const request = await run(remove);
      assert.equal(request.structuredContent?.status, "pending_user_confirmation", request.text);
      assert.equal((await contents())[0].body, "Summary");
      const { draftId } = request.structuredContent;
      assert.equal((await review("list")).drafts[0].action, "delete");
      if (!approveSkillChanges) {
        assert.equal((await review("discard", draftId)).error, undefined);
        assert.equal((await review("confirm", draftId)).error, "REVIEW_NOT_FOUND");
        assert.equal((await contents())[0].body, "Summary");
      } else {
        const replacement = await run(remove, draftId);
        assert.equal(replacement.structuredContent?.status, "pending_user_confirmation", replacement.text);
        assert.equal((await review("confirm", draftId)).error, "REVIEW_NOT_FOUND");
        assert.equal((await contents())[0].body, "Summary");
        assert.equal((await review("confirm", replacement.structuredContent.draftId)).error, undefined);
        assert.deepEqual(await contents(), []);
      }
    }
    approvalValues.approveSkillChanges = false;
    await settings({ action: "create", ...skill });
    const withdrawn = (await run(remove)).structuredContent.draftId;
    await hooks.get("agent.archive.after")({ agent: context.agent }, { paseo });
    assert.equal((await review("confirm", withdrawn)).error, "REVIEW_NOT_FOUND");
    assert.equal((await contents())[0].body, "Summary");
    assert.deepEqual((await settings(remove)).skills, []);
  });

  await t.test("confirming a Skill deletion cannot delete a recreated Skill or an unseen resource revision", async (t) => {
    const agentId = "new-tab-agent";
    const context = { agent: { id: agentId, workspaceId: "wks-1", parentAgentId: null, provider: "codex",
      cwd, title: null, background: false, metadata }, paseo };
    const tool = newTab.tools.find(({ name }) => name === "bot_skills");
    const settings = (change) => rpc({ op: "skills", id: "primary", change }, { paseo });
    const review = (op, id) => handlers.get("assistant-reviews")({ botId: "primary", agentId, op, id }, { paseo });
    const source = await realpath(await mkdtemp(join(tmpdir(), "bot-delete-fixture-")));
    t.after(() => rm(source, { recursive: true, force: true }));
    await writeFile(join(source, "SKILL.md"), "---\nname: recreated\ndescription: Checklist\n---\n\nReview results\n");
    await writeFile(join(source, "template.md"), "Original");
    const install = () => settings({ action: "import", source });
    const change = { action: "delete", id: "recreated" };
    const request = () => tool.execute(tool.input.parse({ change }), context);
    const resource = join(cwd, ".agents", "skills", "recreated", "template.md");
    assert.equal((await install()).error, undefined);
    const { structuredContent: { draftId } } = await request();

    assert.deepEqual((await settings(change)).skills, []);
    assert.equal((await install()).error, undefined);
    const recreated = await review("confirm", draftId);
    assert.ok(recreated.replacementId);
    assert.equal(await readFile(resource, "utf8"), "Original");
    assert.equal((await review("confirm", draftId)).error, "REVIEW_NOT_FOUND");

    await writeFile(resource, "Updated");
    const revised = await review("confirm", recreated.replacementId);
    assert.ok(revised.replacementId);
    assert.equal(await readFile(resource, "utf8"), "Updated");
    assert.equal((await review("confirm", revised.replacementId)).error, undefined);
    assert.deepEqual((await settings({ action: "list" })).skills, []);
  });

  await t.test("Bot Skill mutations apply directly across creation and import sources", async (t) => {
    const settings = (change) => rpc({ op: "skills", id: "primary", change }, { paseo });
    const tool = newTab.tools.find(({ name }) => name === "bot_skills");
    const context = { agent: { id: "new-tab-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex",
      cwd, title: null, background: false, metadata }, paseo };
    const run = (change, replace) => tool.execute(tool.input.parse({ change, replace }), context);
    const source = await realpath(await mkdtemp(join(tmpdir(), "bot-skill-source-")));
    t.after(() => rm(source, { recursive: true, force: true }));
    await mkdir(join(source, "local"));
    await writeFile(join(source, "local", "SKILL.md"), "---\nname: local\ndescription: Imported workflow\n---\n\nImported instructions\n");

    const skill = { id: "user-weekly", description: "Weekly report", body: "Summary" };
    const created = await settings({ action: "create", ...skill });
    assert.equal(created.skills[0].source, "user");
    assert.equal((await settings({ action: "import", source })).error, undefined);
    approvalValues.approveSkillChanges = true;
    t.after(() => { approvalValues.approveSkillChanges = false; });
    await mockSkillGit(t);
    const imported = await run({ action: "import", source: "https://github.com/example/weekly", selected: ["weekly"], revision: "a".repeat(40) });
    assert.equal(imported.structuredContent?.status, "applied", imported.text);
    assert.deepEqual(imported.structuredContent.skills.find(({ id }) => id === "weekly"), {
      id: "weekly", body: "Weekly report", description: "", enabled: true, canRestore: false,
      source: "github", url: "https://github.com/example/weekly", revision: "a".repeat(40),
    });
    const createdByBot = await run({ action: "create", ...skill, id: "bot-created" });
    assert.equal(createdByBot.structuredContent?.status, "applied", createdByBot.text);
    for (const [id, origin, body] of [[skill.id, "user", "Summary"], ["local", "local", "Imported instructions"],
      ["weekly", "github", "Weekly report"], ["bot-created", "bot", "Summary"]]) {
      const edited = await run({ action: "edit", ...skill, id, body: "Revised" });
      assert.equal(edited.structuredContent?.status, "applied", edited.text);
      const changed = edited.structuredContent.skills.find((item) => item.id === id);
      assert.equal(changed.body, "Revised");
      assert.equal(changed.source, origin);
      const restored = await run({ action: "restore", id });
      assert.equal(restored.structuredContent.skills.find((item) => item.id === id).body, body);
      for (const enabled of [false, true]) {
        const toggled = await run({ action: "toggle", id, enabled });
        assert.equal(toggled.structuredContent.skills.find((item) => item.id === id).enabled, enabled);
      }
    }
    assert.equal((await run({ action: "import", source })).text, "INVALID_SKILL_SOURCE");
    assert.equal((await settings({ action: "import", source: cwd })).error, "INVALID_SKILL_SOURCE");
  });

  await t.test("schedule settings and chat both require explicit models for a Bot using a host profile", async (t) => {
    const store = createStore(join(root, ".."), false);
    const { agentConfig } = await store.get("primary");
    t.after(() => store.update("primary", { agentConfig }));
    await store.update("primary", { agentConfig: { profileId: "private" } });
    const tool = newTab.tools.find(({ name }) => name === "bot_tasks");
    const context = { agent: { id: "new-tab-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex",
      cwd, title: null, background: false, metadata }, paseo };
    for (const [agent, error] of [
      [undefined, "SCHEDULE_HOST_MODEL_REFERENCE_UNSUPPORTED"],
      [{ inherit: true }, "SCHEDULE_HOST_MODEL_REFERENCE_UNSUPPORTED"],
      [{ profileId: "private" }, "SCHEDULE_HOST_MODEL_REFERENCE_UNSUPPORTED"],
      [{ provider: "codex" }, "SCHEDULE_EXPLICIT_MODEL_REQUIRED"],
      [{ provider: "codex", model: "missing" }, "TASK_AGENT_UNAVAILABLE"],
    ]) {
      const change = { action: "save", prompt: "Status", cron: "0 9 * * 1", timezone: "UTC", agent };
      assert.equal((await rpc({ op: "tasks", id: "primary", change }, { paseo })).error, error);
      assert.equal((await tool.execute({ change }, context)).text, error);
    }
  });

  const memoryTool = newTab.tools.find(({ name }) => name === "bot_mem_ls");
  const memoryResult = await memoryTool.execute({}, {
    agent: { id: "new-tab-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd, title: null, background: false, metadata },
    paseo,
  });
  assert.equal(memoryResult.isError, undefined);

  const botCreateTool = newTab.tools.find(({ name }) => name === "bot_create");
  const draftResult = await botCreateTool.execute({ name: "Tab Child" }, {
    agent: { id: "new-tab-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd, title: null, background: false, metadata },
    paseo,
  });
  assert.equal(draftResult.isError, undefined);
  const reviewHandler = handlers.get("assistant-reviews");
  const reviewList = await reviewHandler({ botId: "primary", agentId: "new-tab-agent", op: "list" }, { paseo });
  assert.equal(reviewList.error, undefined);
  assert.equal(reviewList.drafts.length, 1);
  const discardResult = await reviewHandler({ botId: "primary", agentId: "new-tab-agent", op: "discard", id: reviewList.drafts[0].id }, { paseo });
  assert.equal(discardResult.error, undefined);

  const legacyNewTab = request("legacy-new-tab", {});
  await open({ request: legacyNewTab }, { paseo });
  assert.ok(legacyNewTab.tools.some(({ name }) => name === "bot_mem_ls"));
  assert.ok(legacyNewTab.appendSystemPrompt?.length);
  assert.ok(metadataUpdates.some((item) => item.id === "legacy-new-tab" && item.patch["personal-assistants.bot-id"] === "primary"));

  const reopened = request(opened.agentId);
  await open({ request: reopened }, { paseo });
  assert.ok(reopened.tools.some(({ name }) => name === "bot_skills"));
  assert.ok(reopened.appendSystemPrompt?.length);

  await t.test("new-tab interactive turns and permissions update Bot running, waiting, and unread state", async () => {
    const tabAgent = { id: "new-tab-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd, title: null, background: false, metadata };
    await turnBefore({ agent: tabAgent, turnId: "tab-turn" });
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].running, true);
    await permissionBefore({ agent: tabAgent, request: { id: "perm-1" } }, { paseo });
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].waiting, true);
    assert.deepEqual((await rpc({ op: "open", id: "primary" }, { paseo })).waitingAgentIds, [tabAgent.id]);
    await permissionAfter({ agent: tabAgent, requestId: "perm-1", resolution: { behavior: "allow" } });
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].waiting, false);
    await turnAfter({ agent: tabAgent, turnId: "tab-turn", outcome: { kind: "completed" } }, { paseo });
    const afterTurn = (await rpc({ op: "list" }, { paseo })).bots[0];
    assert.equal(afterTurn.running, false);
    assert.ok(afterTurn.unread);
    assert.equal(afterTurn.unread.agentId, "new-tab-agent");
    await rpc({ op: "viewed", id: "primary", agentId: "new-tab-agent", resultId: afterTurn.unread.id }, { paseo });
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].unread, undefined);
  });

  await t.test("scheduled permission requests keep their details and win over the turn's terminal event", async () => {
    const agent = { id: "scheduled-agent", cwd, title: "Weekly", background: true, metadata: {
      "personal-assistants.schedule-run": { botId: "primary", runId: "weekly-run", scheduleId: "weekly" },
    } };
    await turnBefore({ agent, turnId: "weekly-turn" });
    const request = { id: "test", name: "send", title: "Send a report", description: "Send the report to the release channel" };
    await Promise.all([
      permissionBefore({ agent, request }, { paseo }),
      turnAfter({ agent, turnId: "weekly-turn", outcome: { kind: "failed", error: { message: "canceled" } } }, { paseo }),
    ]);
    await closeAfter({ agent });
    await permissionBefore({ agent, request }, { paseo });
    const reports = reportEntries.map(({ item }) => item).filter(({ id }) => id === "schedule:weekly-run");
    assert.equal(reports.length, 1);
    const { data } = reports[0];
    assert.equal(data.state, "permission");
    assert.equal(data.permissionStopped, true);
    assert.equal(data.text, "Send the report to the release channel");
    assert.equal(data.scheduleId, "weekly");
    assert.equal(data.botId, "primary");
    assert.ok(Number.isFinite(Date.parse(data.startedAt)));
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].unread.permission, true);
    await closeAfter({ agent });
  });

  await t.test("closing a session clears both kinds of running indicators", async () => {
    const agent = { id: opened.agentId, cwd, background: true, metadata };
    await turnBefore({ agent, turnId: "background-turn" });
    await turnBefore({ agent: { ...agent, metadata: { ...metadata,
      "personal-assistants.schedule-run": { botId: "primary", runId: "schedule-run" },
    } }, turnId: "scheduled-turn" });
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].running, true);
    await closeAfter({ agent });
    assert.equal((await rpc({ op: "list" }, { paseo })).bots[0].running, false);
  });

  await t.test("an event receipt retries a timeline read and uses only the triggering turn", async () => {
    const tasks = createEventTasks(join(root, ".."));
    await tasks.change("primary", { action: "create_event_task", task: {
      trigger: { source: "paseo", event: "turn_finished" },
      agent: { provider: "codex", model: "model", modeId: "read" }, prompt: "Write a report",
    } });
    await tasks.local("primary", opened.agentId, "chat-turn");
    const [run] = await tasks.pending();
    await tasks.claim(run.id, opened.agentId);
    const agent = { id: run.id, cwd, background: true, metadata: { [EVENT_RUN_KEY]: run.id } };
    const req = request(run.id, agent.metadata, { background: true });
    await open({ request: req }, { paseo });
    await checkConnect(req, agent, { agents: { ref: () => ({ refresh: async () => ({ agent }) }) } });
    await turnBefore({ agent, turnId: "event-turn" });
    const list = async () => (await rpc({ op: "list", local: true }, { paseo })).bots.find(({ id }) => id === "primary");
    assert.equal((await list()).running, true);
    const reply = (turnId, seqEnd, text) => ({ turnId, seqStart: seqEnd, seqEnd, item: { type: "assistant_message", text } });
    const trigger = { turnId: "event-turn", seqStart: 3, seqEnd: 3,
      item: { type: "user_message", clientMessageId: run.messageId, text: run.prompt } };
    const final = "## Report\n\n- Ready";
    let projectedError = "Temporary timeline read failure";
    let canonicalError = "Temporary turn lookup failure";
    const isolated = { ...paseo, agents: { ref: (id) => id !== run.id ? paseo.agents.ref(id) : {
      refresh: async () => ({ agent }),
      timeline: { refetch: async ({ projection, direction }) => {
        if (projection === "projected" && projectedError) return { error: projectedError };
        if (projection === "canonical" && canonicalError) return { error: canonicalError };
        if (direction === "tail") return {
          entries: [reply("later", 6, "Later reply")], hasOlder: true, startCursor: { seq: 6, epoch: "test" },
        };
        return { entries: [reply("earlier", 2, "Earlier reply"), trigger, reply("event-turn", 5, final)] };
      } },
    } } };
    await turnAfter({ agent, turnId: "later", outcome: { kind: "failed", error: { message: "Unrelated failure" } } }, { paseo: isolated });
    assert.equal((await tasks.run(run.id)).result, undefined);
    await turnAfter({ agent, turnId: "event-turn", outcome: { kind: "completed" } }, { paseo: isolated });
    canonicalError = "";
    const recovered = createEventTasks(join(root, ".."));
    await recovered.finish(run.id, "failed", { turnId: "event-turn" });
    assert.equal((await recovered.run(run.id)).result, "completed");
    assert.equal((await list()).running, false, "the finished run stops showing as active before delivery");
    const report = () => handlers.get("assistant-event-report")({ id: run.id }, { paseo: isolated });
    const rows = () => reportEntries.map(({ item }) => item).filter(({ id }) => id === "event:" + run.id);
    await assert.rejects(report(), /Temporary timeline read failure/);
    assert.equal((await list()).running, false, "a persisted result ends the running state even when delivery fails");
    assert.deepEqual(rows(), []);
    projectedError = "";
    await Promise.all([report(), report()]);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].data.text, final);
    await recovered.reported(run.id);
  });

  await t.test("a saved event report follows the main chat successor after a permanent append failure", async () => {
    const store = createStore(join(root, ".."), false);
    const reports = createScheduleReportStore(join(root, ".."));
    const tasks = createEventTasks(join(root, ".."));
    const oldChat = "old-event-chat";
    const { bot } = await rpc({ op: "create", profile: { name: "Event Bot" } }, { paseo });
    await store.bind(bot.id, oldChat);
    await tasks.change(bot.id, { action: "create_event_task", task: {
      trigger: { source: "paseo", event: "turn_finished" },
      agent: { provider: "codex", model: "model" }, prompt: "Write a report",
    } });
    await tasks.local(bot.id, oldChat, "old-turn");
    const run = (await tasks.pending()).find(({ botId }) => botId === bot.id);
    await tasks.claim(run.id, oldChat);
    await turnBefore({ agent: { id: run.id, cwd, background: true, metadata: { [EVENT_RUN_KEY]: run.id } }, turnId: "old-turn" });
    await tasks.finish(run.id, "failed");
    await tasks.local(bot.id, oldChat, "parallel-turn");
    const parallel = (await tasks.pending()).find(({ id, botId }) => botId === bot.id && id !== run.id);
    await tasks.claim(parallel.id, oldChat);
    await tasks.started(parallel.id);
    await turnBefore({ agent: { id: parallel.id, cwd, background: true, metadata: { [EVENT_RUN_KEY]: parallel.id } }, turnId: "parallel-turn" });
    const saved = { id: "event:" + run.id, agentId: oldChat, at: "2026-01-01T00:00:00.000Z",
      data: { state: "failed", name: null, text: "Saved outcome", botId: bot.id, eventTaskId: run.taskId } };
    await reports.write(bot.id, [saved]);
    let oldAttempts = 0;
    let offline = true;
    const isolated = { ...paseo, agents: { ref: (id) => {
      const chat = paseo.agents.ref(id);
      if (id === oldChat) return { ...chat, timeline: { ...chat.timeline, append: async () => {
        oldAttempts++;
        throw new Error("Unknown agent 'old-event-chat' requestType=agent.timeline.append.request");
      } } };
      return { ...chat, timeline: { ...chat.timeline, append: async (item) => {
        if (offline) throw new Error("Temporary append error");
        await chat.timeline.append(item);
      } } };
    } } };
    const report = () => handlers.get("assistant-event-report")({ id: run.id }, { paseo: isolated });
    const list = async () => (await rpc({ op: "list", local: true }, { paseo })).bots.find(({ id }) => id === bot.id);
    assert.deepEqual(await report(), { delivered: false });
    assert.deepEqual(await report(), { delivered: false });
    assert.equal(oldAttempts, 1);
    assert.equal((await list()).running, true);
    const mainChat = "successor-event-chat";
    await store.bind(bot.id, mainChat);
    await assert.rejects(report(), /Temporary append error/);
    assert.equal((await list()).running, true);
    await tasks.finish(parallel.id, "failed");
    assert.equal((await list()).running, false);
    offline = false;
    await Promise.all([report(), report()]);
    assert.deepEqual(await reports.read(bot.id), [{ ...saved, agentId: mainChat }]);
    assert.deepEqual(reportEntries.filter(({ item }) => item.id === saved.id).map(({ item }) => item.data), [saved.data]);
    assert.equal((await list()).unread.agentId, mainChat);
    await rpc({ op: "viewed", id: bot.id, agentId: mainChat, resultId: saved.id }, { paseo });
    await report();
    assert.equal((await list()).unread, undefined);

    const prior = { ...saved, id: "event:" + parallel.id };
    await reports.write(bot.id, [{ ...saved, agentId: mainChat }, prior]);
    const archived = { ...isolated, agents: { ref: (id) => {
      const chat = isolated.agents.ref(id);
      if (id !== oldChat) return chat;
      return { ...chat, refresh: async () => ({ agent: { ...(await chat.refresh()).agent, archivedAt: saved.at } }),
        timeline: { ...chat.timeline, refetch: async () => ({ entries: [{ item: {
          type: "plugin", kind: "bot-schedule-result", id: prior.id, version: 1, data: prior.data,
        } }], hasOlder: false }) } };
    } } };
    const replayed = await handlers.get("assistant-event-report")({ id: parallel.id }, { paseo: archived });
    assert.deepEqual(replayed, { delivered: true });
    assert.equal((await reports.read(bot.id)).find(({ id }) => id === prior.id).agentId, oldChat);
    assert.equal(oldAttempts, 1);
    assert.equal(reportEntries.some(({ item }) => item.id === prior.id), false);
  });

  await t.test("reuses an active session inside the Bot background workspace instead of creating a new one", async () => {
    const { bot: tabBot } = await rpc({ op: "create", profile: { name: "Tab Bot" } }, { paseo });
    const tabCwd = join(root, tabBot.id, "workspace");
    const existingTab = {
      id: "user-tab",
      cwd: tabCwd,
      workspaceId: "wks-tab",
      background: false,
      labels: {},
      metadata: { "personal-assistants.bot-id": tabBot.id },
      createdAt: "2026-11-29T10:57:00.000Z",
      updatedAt: "2026-11-29T10:57:00.000Z",
    };
    const helperAgent = {
      id: "bg-helper",
      cwd: tabCwd,
      background: true,
      labels: {},
      metadata: {},
      updatedAt: "2026-11-29T10:58:00.000Z",
    };
    const childTitleAgent = {
      id: "title-child",
      cwd: tabCwd,
      background: false,
      labels: { "paseo.parent-agent-id": "some-parent" },
      metadata: {},
      updatedAt: "2026-11-29T10:59:00.000Z",
    };
    const older = { ...existingTab, createdAt: "2026-11-29T10:00:00.000Z" };
    const candidates = [
      { ...older, id: "foreign-tab", metadata },
      { ...older, id: "archived-tab", archivedAt: "2026-11-29T10:08:00.000Z" },
      { ...older, id: "scheduled-tab", labels: { "paseo.schedule-run": "run" } },
      { ...older, id: "delegated-tab", metadata: { ...older.metadata, [DELEGATION_TASK_KEY]: "ongoing-task" } },
      { ...helperAgent, workspaceId: existingTab.workspaceId, createdAt: older.createdAt },
      { ...childTitleAgent, workspaceId: existingTab.workspaceId, createdAt: older.createdAt },
      existingTab,
    ];
    let createdExtra = false;
    const isolatedWorkspace = {
      agents: {
        create: async () => {
          createdExtra = true;
          return { id: "unexpected-new-agent", address: { serverId: "host" } };
        },
      },
    };
    const scopedPaseo = {
      ...paseo,
      workspaces: {
        ...paseo.workspaces,
        ref: () => ({
          refresh: async () => ({ id: "wks-tab", background: true, title: "Bot", projectRootPath: root, workspaceDirectory: tabCwd }),
          setTitle: async () => ({ title: "Bot" }),
          agents: isolatedWorkspace.agents,
        }),
        create: async () => isolatedWorkspace,
      },
      agents: {
        list: async (options) => {
          const includesBg = options?.includeBackground === true || options?.filter?.includeBackground === true;
          return {
            entries: includesBg
              ? candidates.map((agent) => ({ agent }))
              : [],
            pageInfo: { nextCursor: null },
          };
        },
        ref: (id) => ({
          id,
          address: { serverId: "host" },
          ...paseo.agents.ref(id),
          refresh: async () => ({ agent: candidates.find((agent) => agent.id === id) }),
        }),
      },
    };
    const reopenedBot = await rpc({ op: "open", id: tabBot.id }, { paseo: scopedPaseo });
    assert.equal(reopenedBot.error, undefined);
    assert.equal(createdExtra, false);
    assert.equal(reopenedBot.agent?.id, existingTab.id);
    const resumed = request(existingTab.id, existingTab.metadata, { cwd: tabCwd, workspaceId: existingTab.workspaceId, reason: "resume" });
    await open({ request: resumed }, { paseo: scopedPaseo });
    await checkConnect(resumed, existingTab, scopedPaseo);
  });

  await t.test("opening after a binding write fails and the plugin restarts recovers the created main chat with strict MCP", async (t) => {
    const { bot } = await rpc({ op: "create", profile: { name: "Recoverable Bot" } }, { paseo });
    const store = createStore(join(root, ".."), false);
    const botCwd = store.workspace(bot.id);
    const workspaceId = "wks-recovery";
    const tags = { "personal-assistants.bot-id": bot.id };
    const candidate = { id: "unverified-tab", cwd: botCwd, workspaceId, metadata: tags, background: false };
    const sessions = new Map([[candidate.id, candidate]]);
    const attempts = [];
    const blockedDraft = join(root, "..", "assistants.json.tmp");
    const snapshot = { id: workspaceId, background: true, title: "Bot", projectRootPath: root, workspaceDirectory: botCwd };
    const recoveryWorkspace = { id: workspaceId, refresh: async () => snapshot, agents: {
      create: async ({ agentId, metadata }) => {
        if (attempts.length === 0) await mkdir(blockedDraft);
        attempts.push(agentId);
        sessions.set(agentId, { ...candidate, id: agentId, metadata });
        return { ...paseo.agents.ref(agentId), address: { serverId: "self" } };
      },
    } };
    const scoped = { ...paseo,
      workspaces: { ...paseo.workspaces, create: async () => recoveryWorkspace, ref: () => recoveryWorkspace },
      agents: {
        list: async () => ({ entries: Array.from(sessions.values(), (agent) => ({ agent })) }),
        ref: (id) => ({ ...paseo.agents.ref(id), address: { serverId: "self" },
          refresh: async () => ({ agent: sessions.get(id) }) }),
      },
    };
    const { mcpServers: [server] } = await rpc({ op: "mcp", id: bot.id, change: { action: "create",
      server: { name: "Recovery MCP", enabled: true, connection: { type: "http", url: "http://127.0.0.1:8404/mcp" } },
    } }, { paseo: scoped });
    try {
      assert.equal((await rpc({ op: "open", id: bot.id }, { paseo: scoped })).error, "MCP_OPEN_FAILED");
      assert.equal((await store.get(bot.id)).agentId, null);
    } finally {
      await rmdir(blockedDraft);
    }
    const [created] = attempts;
    const restarted = new Map();
    const restartedHooks = new Map();
    t.after(startPlugin(restartedHooks, restarted));
    const openChat = () => restarted.get("assistants")({ op: "open", id: bot.id }, { paseo: scoped });
    const reopened = await Promise.all([openChat(), openChat()]);
    assert.deepEqual(reopened.map(({ agent }) => agent?.id), [created, created]);
    assert.equal((await openChat()).agent?.id, created);
    assert.deepEqual(attempts, [created]);
    assert.equal((await store.get(bot.id)).agentId, created);
    const untrusted = request(candidate.id, tags, { cwd: botCwd, workspaceId, provider: "codex", reason: "resume" });
    await restartedHooks.get("agent.open.before")({ request: untrusted }, { paseo: scoped });
    assert.equal(untrusted.mcpServers, undefined);
    const recovered = request(created, tags, { cwd: botCwd, workspaceId, provider: "codex", reason: "resume" });
    await restartedHooks.get("agent.open.before")({ request: recovered }, { paseo: scoped });
    assert.deepEqual(Object.values(recovered.mcpServers), [server.connection]);
  });

  await t.test("a persisted successor keeps its verified secondary MCP access read-only", async () => {
    const { bot } = await rpc({ op: "create", profile: { name: "MCP successor" } }, { paseo });
    const store = createStore(join(root, ".."), false);
    const workspaceId = "verified-workspace";
    const botCwd = store.workspace(bot.id);
    await store.bind(bot.id, "archived-main", true, workspaceId);
    await store.bindSecondaryMcpChat(bot.id, "verified-tab", workspaceId);
    const { mcpServers: [server] } = await rpc({ op: "mcp", id: bot.id, change: { action: "create",
      server: { name: "Existing access", enabled: true, connection: { type: "http", url: "http://127.0.0.1:8404/mcp" } },
    } }, { paseo });
    await store.bind(bot.id, "verified-tab", false);
    const tags = { "personal-assistants.bot-id": bot.id };
    const resumed = request("verified-tab", tags, { cwd: botCwd, workspaceId, provider: "codex", reason: "resume" });
    await open({ request: resumed }, { paseo });
    assert.deepEqual(Object.values(resumed.mcpServers), [server.connection]);
    const tool = resumed.tools.find(({ name }) => name === "bot_mcp");
    const agent = { id: "verified-tab", cwd: botCwd, workspaceId, metadata: tags, background: false };
    assert.equal((await tool.execute({ change: { action: "delete", id: server.id, version: server.version } },
      { agent, paseo })).text, "MCP_READ_ONLY");
    let reopenReason = "refresh";
    const scoped = { ...paseo, agents: { ref: () => ({
      id: agent.id,
      refresh: async () => ({ agent }),
      reload: async () => {
        const reloaded = request(agent.id, tags, { cwd: botCwd, workspaceId, provider: "codex", reason: reopenReason });
        await open({ request: reloaded }, { paseo });
        assert.deepEqual(Object.values(reloaded.mcpServers), [server.connection]);
        return { agent };
      },
    }) } };
    const connect = resumed.tools.find(({ name }) => name === "bot_connect");
    scoped.workspaces = { ref: () => ({ refresh: async () => ({
      id: workspaceId, background: true, projectRootPath: root, workspaceDirectory: botCwd,
    }) }) };
    const proposal = await connect.execute({ app: "minutes", action: "meeting_start", task: "Start a meeting" },
      { agent, paseo: scoped, signal: new AbortController().signal });
    assert.ok(!proposal.isError, proposal.text);
    for (const reason of ["refresh", "resume"]) {
      reopenReason = reason;
      const state = await rpc({ op: "mcp", id: bot.id, change: { action: "reopen" } }, { paseo: scoped });
      assert.equal(state.error, undefined, reason);
      assert.equal(state.mcpStatus, "applied");
    }

    await hooks.get("agent.archive.after")({ agent, archivedAt: "2026-12-08T00:00:00.000Z" }, { paseo: {
      ...scoped, agents: { ...scoped.agents, list: async () => assert.fail("a restored main chat cannot be replaced") },
    } });
    assert.equal((await store.get(bot.id)).agentId, agent.id);

    for (const untrusted of [
      request("forged-tab", tags, { cwd: botCwd, workspaceId, provider: "codex", reason: "resume" }),
      request("verified-tab", tags, { cwd: botCwd, workspaceId: "other-workspace", provider: "codex", reason: "resume" }),
    ]) {
      await open({ request: untrusted }, { paseo });
      assert.equal(untrusted.mcpServers, undefined);
      assert.ok(!untrusted.tools.some(({ name }) => name === "bot_mcp"));
    }
  });

  await t.test("retrying open after a failed chat creation uses a fresh idempotency key and validates saved mode", async () => {
    const { bot } = await rpc({ op: "create", profile: { name: "Retryable bot" } }, { paseo });
    const store = createStore(join(root, ".."), false);
    const botCwd = store.workspace(bot.id);

    const seenKeys = new Map();
    const keys = [];
    const createdAgents = new Map();
    let attempts = 0;
    const retryWorkspace = {
      id: "wks-retry",
      agents: {
        async create(input) {
          attempts++;
          keys.push(input.idempotencyKey);
          const fingerprint = JSON.stringify({ agentId: input.agentId, config: input.config });
          const previous = seenKeys.get(input.idempotencyKey);
          if (previous !== undefined && previous !== fingerprint) {
            throw new Error("agent_request_key_conflict");
          }
          seenKeys.set(input.idempotencyKey, fingerprint);
          createdAgents.set(input.agentId, {
            id: input.agentId,
            cwd: botCwd,
            workspaceId: retryWorkspace.id,
            background: false,
            parentAgentId: null,
            metadata: input.metadata,
            status: attempts === 1 ? "error" : "idle",
            createdAt: new Date(attempts).toISOString(),
          });
          if (attempts === 1) throw new Error("Simulated creation failure");
          return { id: input.agentId, address: { serverId: "self" } };
        },
      },
    };
    const retryPaseo = {
      ...paseo,
      providers: {
        ...paseo.providers,
        listModes: async () => ({ modes: [] }),
      },
      workspaces: {
        ...paseo.workspaces,
        list: async () => ({ entries: [{ id: retryWorkspace.id, background: true, title: "Bot", projectRootPath: root, workspaceDirectory: botCwd }] }),
        ref: () => ({
          ...retryWorkspace,
          refresh: async () => ({ id: retryWorkspace.id, background: true, title: "Bot", projectRootPath: root, workspaceDirectory: botCwd }),
        }),
        create: async () => retryWorkspace,
      },
      agents: {
        ...paseo.agents,
        list: async () => ({ entries: Array.from(createdAgents.values(), (agent) => ({ agent })) }),
        ref: (id) => ({
          ...paseo.agents.ref(id),
          address: { serverId: "self" },
          refresh: async () => ({ agent: createdAgents.get(id) }),
        }),
      },
    };

    // Unsupported saved mode fails cleanly with BOT_MODE_UNAVAILABLE before calling create().
    await store.update(bot.id, { agentConfig: { provider: "codex", model: "model", modeId: "default" } });
    const invalidMode = await rpc({ op: "open", id: bot.id }, { paseo: retryPaseo });
    assert.equal(invalidMode.error, "BOT_MODE_UNAVAILABLE");
    assert.equal(attempts, 0);

    // Clearing the invalid mode lets open proceed; a transient creation failure does not poison retries.
    await store.update(bot.id, { agentConfig: { provider: "codex", model: "model" } });
    const first = await rpc({ op: "open", id: bot.id }, { paseo: retryPaseo });
    assert.equal(first.error, "OPERATION_FAILED");
    const second = await rpc({ op: "open", id: bot.id }, { paseo: retryPaseo });
    assert.equal(second.error, undefined);
    assert.ok(second.agent?.id);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
    assert.equal((await store.get(bot.id)).agentId, second.agent.id);
  });
});
