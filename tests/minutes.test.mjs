import { test } from "node:test";
import assert from "node:assert/strict";
import { createMeetings } from "../server/meetings.ts";

const alice = { agentId: "chat-a", botId: "alice", name: "Da5id" };
const bob = { agentId: "chat-b", botId: "bob", name: "Bob" };

test("a slow stop keeps checking after timeout and releases the host without another click", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let closed = false;
  let requests = 0;
  const meetings = createMeetings({ simulated: true, async start() {
    return {
      async read() { return []; },
      async stop() { requests++; return closed; },
      async stopped() { return closed; },
    };
  } }, { pollMs: 60_000 });
  t.after(() => { closed = true; return meetings.dispose(); });
  const draft = meetings.propose(alice);
  const start = { action: "start", version: 0, environment: "offline", mode: "listen" };
  const live = await meetings.act(alice, draft.id, start);
  const stopping = await meetings.act(alice, draft.id, { action: "end", version: live.version });
  assert.equal(stopping.state, "stopping");
  t.mock.timers.tick(29_999);
  await meetings.poll();
  assert.equal(meetings.status(alice, draft.id).state, "stopping");
  t.mock.timers.tick(1);
  await meetings.poll();
  assert.equal(meetings.status(alice, draft.id).state, "stopFailed");
  closed = true;
  await meetings.poll();
  assert.equal(meetings.status(alice, draft.id).state, "done");
  assert.equal(requests, 1);
  assert.equal((await meetings.act(bob, meetings.propose(bob).id, start)).state, "active");
});

test("confirmation claims one host; stopping retains ownership until verified", async () => {
  let attempts = 0;
  let ready = true;
  let stoppable = false;
  const driver = {
    simulated: true,
    async start() {
      if (!ready) throw new Error("permission");
      attempts++;
      return { device: "USB microphone", async read() { return []; }, async stop() { return stoppable; } };
    },
  };
  const meetings = createMeetings(driver, { pollMs: 60_000 });
  const draft = meetings.propose(alice);
  const other = meetings.propose(bob);
  assert.equal(attempts, 0);
  assert.equal(meetings.status(bob, draft.id), undefined);
  const [live, rejected] = await Promise.all([
    meetings.act(alice, draft.id, { action: "start", version: draft.version, environment: "online", mode: "listen" }),
    meetings.act(bob, other.id, { action: "start", version: other.version, environment: "offline", mode: "called" }),
  ]);
  assert.equal(live.state, "active");
  assert.equal(live.device, "USB microphone");
  assert.equal(rejected.issue, "busy");
  assert.equal(attempts, 1);
  const duplicate = await meetings.act(alice, draft.id, { action: "start", version: draft.version, environment: "offline", mode: "join" });
  assert.equal(duplicate.environment, "online");
  const failed = await meetings.act(alice, draft.id, { action: "pause", version: live.version });
  assert.equal(failed.state, "stopFailed");
  const stillBusy = await meetings.act(bob, other.id, { action: "start", version: rejected.version, environment: "offline", mode: "called" });
  assert.equal(stillBusy.issue, "busy");
  stoppable = true;
  const paused = await meetings.act(alice, draft.id, { action: "retryStop", version: failed.version });
  assert.equal(paused.state, "paused");
  ready = false;
  const refused = await meetings.act(alice, draft.id, { action: "resume", version: paused.version });
  assert.equal(refused.state, "paused");
  assert.equal(refused.issue, "permission");
  assert.equal(refused.device, undefined);
  ready = true;
  const resumed = await meetings.act(alice, draft.id, { action: "resume", version: refused.version });
  assert.equal(resumed.state, "active");
  assert.equal(attempts, 2);
  const done = await meetings.act(alice, draft.id, { action: "end", version: resumed.version });
  assert.equal(done.state, "done");
  assert.deepEqual(await meetings.act(alice, draft.id, { action: "end", version: resumed.version }), done);
});

test("raw lines remain scoped, duplicate lines are dropped and stale segments cannot enter the recap", async () => {
  let feed = [];
  const meetings = createMeetings({
    simulated: true,
    async start() {
      return { async read() { return feed.splice(0); }, async stop() { return true; } };
    },
  }, { pollMs: 60_000 });
  const draft = meetings.propose(alice);
  let live = await meetings.act(alice, draft.id, { action: "start", version: draft.version, environment: "offline", mode: "listen" });
  const line = { line: 1, text: "There is a risk of frame drops.", offsetMs: 2000 };
  feed.push(line, line);
  await meetings.poll();
  assert.deepEqual((await meetings.read(alice, draft.id, 0, 10)).lines.map(l => l.text), [line.text]);
  assert.equal((await meetings.read(bob, draft.id, 0, 10)), undefined);
  assert.equal(meetings.status(alice, draft.id).mode, "listen");
  live = await meetings.act(alice, live.id, { action: "mode", version: live.version, mode: "called" });
  feed.push({ line: 2, text: "Hiro said Da5id, what's the status?", offsetMs: 3000 },
    { line: 3, text: "Da5id, what's the status on the rendering pipeline?", offsetMs: 4000 });
  await meetings.poll();
  assert.equal(meetings.status(alice, live.id).mode, "called");
  assert.equal((await meetings.read(alice, live.id, 1, 10)).lines.at(-1).line, 3);
  live = await meetings.act(alice, live.id, { action: "mode", version: live.version, mode: "join" });
  feed.push({ line: 5, text: "We need to clarify the migration plan.", offsetMs: 5000 });
  await meetings.poll();
  assert.equal(meetings.status(alice, live.id).gap, true);
  assert.equal(meetings.status(alice, live.id).mode, "join");
  live = await meetings.act(alice, live.id, { action: "end", version: live.version });
  assert.equal(live.state, "done");
  assert.deepEqual(live.recap.gaps[0], { from: 4000, to: 5000 });
  assert.equal((await meetings.read(alice, live.id, 0, 10)), undefined);
});

test("replay CLI isolates event identity and exercises all five preseeded meetings", {
  skip: !process.env.MINUTES_DEMO_OUTPUT,
}, async (t) => {
  const { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const { createMinutesCli } = await import("../server/minutes-cli.ts");
  const root = await mkdtemp(join(tmpdir(), "minutes-demo-replay-"));
  const previous = process.env.PASEO_BOTS_MINUTES_REPLAY_DIR;
  const previousInterval = process.env.PASEO_BOTS_MINUTES_REPLAY_INTERVAL;
  process.env.PASEO_BOTS_MINUTES_REPLAY_DIR = root;
  process.env.PASEO_BOTS_MINUTES_REPLAY_INTERVAL = "45";
  const { driver } = createMinutesCli({
    replay: fileURLToPath(new URL("./fixtures/minutes-replay.mjs", import.meta.url)),
    onDisconnect: async () => {},
  });
  const meetings = createMeetings(driver, { pollMs: 60_000 });
  const { registerMeetingAgent } = await import("../server/meeting-agent.ts");
  const { createPaseoApi } = await import("@getpaseo/client");
  const { meetingRpc } = await import("../shared/meetings.ts");
  const requests = [];
  const paseo = createPaseoApi({
    getLastServerInfoMessage: () => null,
    getDaemonConfig: async () => ({ config: { plugins: { "personal-assistants": { path: process.cwd() } } } }),
    fetchAgent: async () => ({ agent: { id: alice.agentId, provider: "future-provider" } }),
    appendAgentTimelineItem: async () => {},
    fetchAgentTimeline: async () => ({ entries: [{ turnId: "demo-listener-" + requests.length,
      item: { type: "user_message", clientMessageId: requests.at(-1).options.messageId } }] }),
    sendAgentMessage: async (agentId, text, options) => requests.push({ agentId, text, options }),
  });
  let rpc;
  const service = Promise.resolve({ state: async () => ({ kind: "connected", revision: "demo" }) });
  const agent = registerMeetingAgent({ handle: (_, fn) => { rpc = fn; } }, meetings, service, async () => ({ ...alice, turnId: "demo-listener-" + requests.length }), true);
  const { registerConnectAgent } = await import("../server/connect-agent.ts");
  const { tool } = registerConnectAgent({ handle() {} }, Promise.resolve(root), service, async () => true, agent);
  async function pull(meetingId, afterSeq, phase = "live") {
    const result = await tool.execute({ action: "meeting_read", app: "minutes", meetingId, afterSeq, phase },
      { agent: { id: alice.agentId }, paseo, signal: new AbortController().signal });
    assert.ok(!result.isError, result.text);
    assert.doesNotMatch(result.text, /FOREIGN CONTENT/);
    return JSON.parse(result.text);
  }
  const flags = async (values) => {
    const temp = join(root, "controls.tmp");
    await writeFile(temp, JSON.stringify(values));
    await rename(temp, join(root, "controls.json"));
  };
  t.after(async () => {
    await flags({});
    await meetings.dispose();
    await rm(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PASEO_BOTS_MINUTES_REPLAY_DIR;
    else process.env.PASEO_BOTS_MINUTES_REPLAY_DIR = previous;
    if (previousInterval === undefined) delete process.env.PASEO_BOTS_MINUTES_REPLAY_INTERVAL;
    else process.env.PASEO_BOTS_MINUTES_REPLAY_INTERVAL = previousInterval;
  });
  const output = join(root, "output");
  await mkdir(output);
  const files = (await readdir(process.env.MINUTES_DEMO_OUTPUT)).filter((file) => file.endsWith(".md")).sort();
  assert.equal(files.length, 5);
  for (const file of files) await copyFile(join(process.env.MINUTES_DEMO_OUTPUT, file), join(output, file));
  const expectedFirst = [
    "Da5id, what's the status on the rendering pipeline?",
    "I've been watching your delivery times.",
    "",
    "",
    "Y.T., thanks for meeting.",
  ];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const md = await readFile(join(output, file), "utf8");
    assert.match(md, /minutes-demo-seed/u);
    const first = md.split("## Transcript\n")[1].trim().split("\n")[0].replace(/^\*\*[^*]+\*\*:\s*/u, "");
    const mode = ["called", "listen", "join", "listen", "join"][index];
    const environment = index % 2 ? "online" : "offline";
    const language = { recognition: ["en", "zh", "auto", "en", "zh"][index],
      output: ["english", "simplified", "traditional", "original", "english"][index] };
    let run = meetings.propose(alice, { mode, environment }, "demo", language);
    const ctl = async (action, fields = {}) => {
      const input = meetingRpc.input.parse({ id: run.id, agentId: alice.agentId, control: { action, version: run.version, ...fields } });
      await rpc(input, { paseo });
      return meetings.status(alice, run.id);
    };
    const before = requests.length;
    run = await ctl("start", { mode, environment });
    assert.equal(run.state, "active", run.issue);
    assert.equal(JSON.parse(await readFile(join(root, "recording.json"), "utf8")).recognition, language.recognition);
    assert.equal(run.language.output, language.output);
    await sleep(800);
    await meetings.poll();
    let received = (await meetings.read(alice, run.id, 0, 100));
    assert.equal(received.lines[0].text, first);
    if (expectedFirst[index]) assert.ok(first.includes(expectedFirst[index]), first);
    assert.equal(new Set(received.lines.map(({ line }) => line)).size, received.lines.length);
    await meetings.poll();
    const incremental = (await meetings.read(alice, run.id, received.nextSeq, 100));
    assert.ok(incremental.lines.every(({ line }) => line > received.lines.at(-1).line));
    assert.equal((await meetings.read(bob, run.id, 0, 100)), undefined);
    assert.equal(requests.length, before + 1);
    const launch = requests.at(-1);
    assert.equal(launch.agentId, alice.agentId);
    assert.equal(launch.options.activeTurnBehavior, "queue");
    assert.equal(launch.text, "The meeting has started.");
    assert.equal(launch.text.includes(first), false);
    const page = await pull(run.id, 0);
    assert.equal(page.lines[0].text, first);
    assert.equal(page.mode, mode);
    const outputNames = { english: "English", traditional: "Traditional Chinese", simplified: "Simplified Chinese", original: "the language of the source" };
    assert.equal(page.output, outputNames[language.output]);
    assert.equal(page.final, false);
    assert.equal(page.skill, undefined);
    if (index === 0) {
      await flags({ brokenOutput: true });
      await meetings.poll();
      run = meetings.status(alice, run.id);
      assert.equal(run.state, "interrupted");
      await flags({});
      run = await ctl("recover");
      assert.equal(run.state, "active");
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      await flags({ stopFails: true });
      run = await ctl("pause");
      assert.equal(run.state, "stopping");
      t.mock.timers.tick(30_000);
      await meetings.poll();
      t.mock.timers.reset();
      run = meetings.status(alice, run.id);
      assert.equal(run.state, "stopFailed");
      await flags({});
      run = await ctl("retryStop");
      assert.equal(run.state, "paused");
      assert.equal(await readFile(join(root, "interrupts"), "utf8"), "I");
      await flags({ denied: true });
      run = await ctl("resume");
      assert.equal(run.state, "paused");
      assert.equal(run.issue, "permission");
      await flags({ foreign: true });
      received = (await meetings.read(alice, run.id, 0, 100));
      run = await ctl("resume");
      assert.equal(run.state, "active");
      // The sample may be exhausted. Inject a finalized event for a foreign session into the global simulator feed.
      const recording = JSON.parse(await readFile(join(root, "recording.json"), "utf8"));
      await flags({ freeze: true });
      const path = join(root, "events.json");
      await sleep(100);
      const events = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify([...events, { event_type: "live.utterance.final",
        seq: events.at(-1).seq + 1, session_id: "a-different-session", source: recording.source,
        transcript_path: recording.jsonl_path, line: 99, offset_ms: 200, text: "FOREIGN CONTENT" }]));
      await writeFile(join(root, "events.seq"), String(events.at(-1).seq + 1));
      await meetings.poll();
      run = meetings.status(alice, run.id);
      assert.equal(run.state, "interrupted");
      assert.deepEqual((await meetings.read(alice, run.id, 0, 100)).lines, received.lines);
      await flags({});
      run = await ctl("recover");
      assert.equal(run.state, "active");
    }
    if (index === 1) {
      const record = JSON.parse(await readFile(join(root, "recording.json"), "utf8"));
      assert.deepEqual(record.sources, ["Fixture microphone", "Fixture route"]);
      await writeFile(join(root, "recording.json"), JSON.stringify({ ...record, remote_audio: "missing" }));
      await flags({ count: 900 });
      await meetings.poll();
      await meetings.poll();
      const warning = meetings.status(alice, run.id);
      assert.equal(warning.state, "active");
      assert.equal(warning.remoteMissing, true);
      assert.equal(warning.gap, true);
    }
    run = await ctl("end");
    if (index === 1) {
      assert.equal(run.recap.gap, true);
      assert.deepEqual(run.recap.gaps, [null]);
      await flags({});
    }
    assert.equal(run.state, "done");
    let tail = await pull(run.id, page.nextSeq);
    while (tail.hasMore) tail = await pull(run.id, tail.nextSeq);
    assert.equal(tail.nextPhase, "original");
    assert.equal(tail.nextSeq, 0);
    let original = await pull(run.id, 0, "original");
    assert.equal(original.lines[0].text, first);
    while (!original.final) original = await pull(run.id, original.nextSeq, "original");
    assert.match(original.instruction, /one summary/);
    assert.ok(original.instruction.includes(outputNames[language.output]));
    assert.match(original.skill, /name: minutes-meeting-notes/);
    assert.equal(original.originalComplete, index > 1);
    assert.equal(requests.length, before + 1);
    t.diagnostic(file + " · " + environment + " · " + mode + " · one launch, live + original JSONL rows=" + original.originalRead + " complete=" + original.originalComplete);
  }
});

test("revocation retries an unconfirmed stop and then releases the host", async () => {
  let revokedStopped = false;
  const meetings = createMeetings({
    simulated: true,
    async start() {
      return { async read() { return []; }, async stop() { return revokedStopped; } };
    },
  }, { pollMs: 60_000 });
  const draft = meetings.propose(alice);
  const second = meetings.propose(bob);
  await meetings.act(alice, draft.id, { action: "start", version: 0, environment: "online", mode: "listen" });
  await meetings.revoke(alice.agentId);
  assert.equal((await meetings.read(alice, draft.id, 0, 10)), undefined);
  const busy = await meetings.act(bob, second.id, { action: "start", version: 0, environment: "online", mode: "listen" });
  assert.equal(busy.issue, "busy");
  revokedStopped = true;
  await meetings.poll();
  assert.equal((await meetings.act(bob, second.id, { action: "start", version: busy.version, environment: "online", mode: "listen" })).state, "active");
  await meetings.dispose();
});

test("verified final lines are included without waking another analysis batch", async () => {
  const meetings = createMeetings({
    simulated: true,
    async start() {
      return {
        async read() { return []; },
        async stop() { return true; },
        async readFinal() { return [{ line: 1, text: "We decided on the migration plan.", offsetMs: 12 }]; },
      };
    },
  }, { pollMs: 60_000 });
  const draft = meetings.propose(alice);
  const active = await meetings.act(alice, draft.id, { action: "start", version: 0, environment: "online", mode: "join" });
  const launch = meetings.launch(alice, draft.id);
  meetings.bindTurn(alice.agentId, "turn", launch.messageId);
  const done = await meetings.act(alice, draft.id, { action: "end", version: active.version });
  assert.equal(done.recap.gap, false);
  const tail = await meetings.listen({ ...alice, turnId: "turn" }, draft.id, 0, undefined, new AbortController().signal, async () => true);
  assert.equal(tail.lines[0].text, "We decided on the migration plan.");
  assert.equal(tail.final, false);
  const original = await meetings.listen({ ...alice, turnId: "turn" }, draft.id, 0, undefined, new AbortController().signal, async () => true, "original");
  assert.equal(original.final, true);
  assert.equal(original.originalComplete, false);
  assert.deepEqual(original.lines, []);
  await meetings.dispose();
});

test("bot_connect only proposes for its own ordinary chat and capture waits for the card RPC", async (t) => {
  const { registerConnectAgent } = await import("../server/connect-agent.ts");
  const { registerMeetingAgent } = await import("../server/meeting-agent.ts");
  const { randomUUID } = await import("node:crypto");
  let starts = 0;
  const meetings = createMeetings({
    simulated: true,
    async start() {
      starts++;
      return { async read() { return []; }, async stop() { return true; } };
    },
  }, { pollMs: 60_000 });
  t.after(() => meetings.dispose());
  const revision = randomUUID();
  const service = Promise.resolve({ state: async () => ({ kind: "connected", revision }) });
  const handlers = new Map();
  const server = { handle: ({ name }, handler) => handlers.set(name, handler) };
  const agents = [{ id: alice.agentId, provider: "future-provider" }, { id: bob.agentId, provider: "pi" },
    { id: "team-helper", provider: "codex" }];
  const cards = [];
  const sent = [];
  const paseo = { agents: { ref: (id) => ({
    send: async (text, options) => sent.push({ id, text, options }),
    refresh: async () => ({ agent: agents.find((agent) => agent.id === id) }),
    timeline: { append: async (item) => cards.push({ id, item }) },
  }) } };
  const agent = registerMeetingAgent(server, meetings, service,
    async (_paseo, id) => [alice, bob].find(({ agentId }) => agentId === id), true);
  const connect = registerConnectAgent(server, Promise.resolve("/unused"), service, async () => true, agent);
  const request = { action: "meeting_start", app: "minutes", task: "Start an in-person meeting in join mode.",
    environment: "offline", mode: "join" };
  assert.equal((await connect.tool.execute(request, { agent: agents[2], paseo })).isError, true);
  assert.equal((await connect.tool.execute(request, { agent: agents[0], paseo })).isError, undefined);
  assert.equal(starts, 0);
  assert.equal(cards.length, 0);
  await connect.publish(paseo, alice.agentId);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, alice.agentId);
  const { id } = cards[0].item.data;
  const rpc = handlers.get("bot-minutes-meeting");
  assert.deepEqual(await rpc({ id, agentId: bob.agentId }, { paseo }), {});
  const { meeting } = await rpc({ id, agentId: alice.agentId }, { paseo });
  assert.equal(meeting.environment, "offline");
  assert.equal(meeting.mode, "join");
  await rpc({ id, agentId: alice.agentId,
    control: { action: "start", environment: "offline", mode: "join", version: meeting.version } }, { paseo });
  assert.equal(starts, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, alice.agentId);
  assert.equal(sent[0].text, "The meeting has started.");
});

test("an older cancelled card cannot hide an active meeting", async () => {
  const sessions = createMeetings({ simulated: true, start: async () => ({ read: async () => [], stop: async () => true }) });
  const old = sessions.propose(alice);
  const cancelled = await sessions.act(alice, old.id, { action: "cancel", version: 0 });
  const current = sessions.propose(alice);
  await sessions.act(alice, current.id, { action: "start", version: 0, environment: "offline", mode: "listen" });
  await sessions.act(alice, old.id, { action: "reset", version: cancelled.version });
  assert.equal(sessions.propose(alice).id, current.id);
  await sessions.dispose();
});

test("unconfirmed unload checks twice and reports failure", async () => {
  let checks = 0;
  const sessions = createMeetings({ simulated: true, start: async () => ({ read: async () => [], stop: async () => { checks++; return false; } }) });
  const draft = sessions.propose(alice);
  await sessions.act(alice, draft.id, { action: "start", version: 0, environment: "offline", mode: "listen" });
  await assert.rejects(sessions.dispose(), /unconfirmed/i);
  assert.equal(checks, 2);
});

test("draft language snapshots survive default edits, retries, mode changes and a new segment", async (t) => {
  const { randomUUID } = await import("node:crypto");
  const { registerMeetingAgent } = await import("../server/meeting-agent.ts");
  const revision = randomUUID();
  let defaults = { recognition: "en", output: "english" };
  let denied = true;
  const starts = [];
  const rechecks = [];
  const checks = [];
  const meetings = createMeetings({
    simulated: true,
    async check(_environment, language) {
      rechecks.push(language);
      checks.push(meetings.status(alice, first.id).state);
    },
    async start(_environment, _id, language) {
      const snapshot = meetings.status(alice, _id);
      checks.push([snapshot.state, snapshot.resuming]);
      starts.push(language);
      if (denied) throw new Error("permission");
      return { async read() { return []; }, async stop() { return true; } };
    },
  }, { pollMs: 60_000 });
  t.after(() => meetings.dispose());
  const service = Promise.resolve({ state: async () => ({ kind: "connected", revision, minutesLanguage: defaults }) });
  const paseo = { agents: { ref: () => ({ timeline: { append: async () => {} } }) } };
  let handle;
  const agent = registerMeetingAgent({ handle: (_contract, handler) => { handle = handler; } }, meetings, service,
    async (_paseo, id) => [alice, bob].find(({ agentId }) => agentId === id), true);

  let first = await agent.propose(paseo, alice.agentId);
  const second = await agent.propose(paseo, bob.agentId);
  assert.deepEqual(first.language, { recognition: "en", output: "english" });
  assert.deepEqual(second.language, first.language);
  defaults = { recognition: "zh", output: "simplified" };
  assert.deepEqual((await agent.propose(paseo, bob.agentId)).language, { recognition: "en", output: "english" });

  const action = async (control, extras = {}) => {
    const result = await handle({ id: first.id, agentId: alice.agentId,
      control: { action: control, version: first.version, ...extras } }, { paseo });
    first = result.meeting;
  };
  const override = { recognition: "auto", output: "traditional" };
  await action("language", { language: override });
  assert.deepEqual((await agent.propose(paseo, alice.agentId)).language, override);
  await action("start", { environment: "offline", mode: "called" });
  assert.equal(first.issue, "permission");
  assert.deepEqual(first.language, override);
  assert.deepEqual(defaults, { recognition: "zh", output: "simplified" });
  denied = false;
  await action("recheck");
  assert.deepEqual(rechecks, [override]);
  await action("start", { environment: "offline", mode: "called" });
  assert.equal(first.state, "active");
  defaults = { recognition: "zh", output: "original" };
  await action("mode", { mode: "join" });
  assert.deepEqual(first.language, override);
  await action("pause");
  await action("resume");
  assert.deepEqual(starts, [override, override, override]);
  assert.deepEqual(checks, [["checking", false], "draft", ["checking", false], ["checking", true]]);
  await action("end");
  assert.equal(first.state, "done");
  const next = await agent.propose(paseo, alice.agentId);
  assert.notEqual(next.id, first.id);
  assert.deepEqual(next.language, { recognition: "zh", output: "original" });
  assert.deepEqual((await agent.propose(paseo, bob.agentId)).language, { recognition: "en", output: "english" });
});

test("native event pages reject absent identity, a changed status and historic sessions before analysis", async (t) => {
  const { mkdir, mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const { fileURLToPath } = await import("node:url");
  const { createMinutesCli } = await import("../server/minutes-cli.ts");
  const root = await mkdtemp(join(tmpdir(), "minutes-native-"));
  const previous = process.env.PASEO_BOTS_MINUTES_REPLAY_DIR;
  process.env.PASEO_BOTS_MINUTES_REPLAY_DIR = root;
  const { driver } = createMinutesCli({ replay: fileURLToPath(new URL("./fixtures/minutes-replay.mjs", import.meta.url)),
    onDisconnect: async () => {} });
  const put = (file, value) => writeFile(join(root, file), JSON.stringify(value));
  let segment;
  t.after(async () => {
    await segment?.stop();
    await rm(root, { force: true, recursive: true });
    if (previous === undefined) delete process.env.PASEO_BOTS_MINUTES_REPLAY_DIR;
    else process.env.PASEO_BOTS_MINUTES_REPLAY_DIR = previous;
  });
  await mkdir(join(root, "output"));
  await writeFile(join(root, "output", "test.md"), "## Transcript\n");
  const language = { recognition: "zh", output: "simplified" };
  for (const [flag, issue] of [["virtual", /source/], ["denied", /permission/], ["noSystem", /source/], ["busy", /busy/]]) {
    await put("controls.json", { [flag]: true });
    await assert.rejects(driver.check("online", language), issue);
  }
  for (const microphone of ["denied", "restricted", "unknown"]) {
    await put("controls.json", { microphone });
    await assert.rejects(driver.check("offline", language), /permission/);
  }
  await put("controls.json", { microphone: "not_determined" });
  assert.equal((await driver.check("offline", language)).device, "Fixture microphone");
  await put("controls.json", { microphone: "not_determined", lost: true });
  await assert.rejects(driver.check("offline", language), /source/);
  await put("controls.json", { freeze: true });
  const fixture = join(root, "fixture.toml");
  await writeFile(fixture, '[live_transcript]\nrecording_sidecar = false');
  await assert.rejects(driver.check("online", language), /source/);
  await writeFile(fixture, '[recording]\ncapture_backend = "core-audio-tap"');
  await put("controls.json", { freeze: true, startMs: 3200 });
  segment = await driver.start("online", randomUUID(), language);
  const tap = JSON.parse(await readFile(join(root, "recording.json"), "utf8"));
  assert.equal(segment.device, "Fixture microphone");
  assert.deepEqual(tap.sources, ["Fixture microphone", "auto"]);
  assert.ok(Date.now() >= tap.readyAt);
  await put("controls.json", { freeze: true, stopFails: true });
  assert.equal(await segment.stop(), false);
  await put("controls.json", { freeze: true });
  try {
    await put("recording.json", { ...tap, session_id: "different-session" });
    await assert.rejects(segment.stop(true), /binding/);
    await assert.rejects(readFile(join(root, "recording.stop")), { code: "ENOENT" });
  } finally {
    await put("recording.json", tap);
    assert.equal(await segment.stop(true), true);
  }
  assert.equal(await readFile(join(root, "interrupts"), "utf8"), "I");
  await rm(fixture);
  await put("controls.json", { freeze: true, microphone: "not_determined" });
  await put("events.seq", 51);
  segment = await driver.start("offline", randomUUID(), language);
  const status = JSON.parse(await readFile(join(root, "recording.json"), "utf8"));
  const event = { event_type: "live.utterance.final", session_id: status.session_id, source: status.source,
    transcript_path: status.jsonl_path, offset_ms: 100, text: "會議" };
  const pages = Array.from({ length: 69 }, (_, i) => ({ ...event, seq: 52 + i, line: i + 1 }));
  pages[32] = { ...pages[32], session_id: "foreign", text: "untrusted" };
  await put("events.json", [{ seq: 51, text: "history" }, ...pages]);
  const rows = await segment.read();
  assert.equal(rows.length, 68);
  assert.equal(rows[31].line, 32);
  assert.equal(rows[32].line, 34);
  assert.ok(rows.every(item => item.text === "会议"));
  await put("recording.json", { ...status, diagnostic: "live transcription stalled" });
  await assert.rejects(segment.read(), /interrupted/);
  assert.equal(rows[0].text, "会议");
  assert.equal(rows[0].original, "會議");
  await put("recording.json", { ...status, remote_audio: "missing" });
  assert.deepEqual(await segment.read(), []);
  assert.equal(segment.remoteMissing(), false);
  await put("controls.json", { freeze: true, count: 71 });
  await segment.read();
  assert.equal(segment.incomplete(), false);
  await segment.read();
  assert.equal(segment.incomplete(), true);
  await put("controls.json", { freeze: true });
  await put("recording.json", { ...status, session_id: "other" });
  await assert.rejects(segment.read(), /binding/);
  await put("recording.json", status);
  for (const [index, invalid] of [{ session_id: null }, { transcript_path: "/elsewhere" }, { source: "recording-sidecar" }].entries()) {
    await put("events.json", [{ ...event, ...invalid, seq: 121 + index, line: 70, text: "untrusted" }]);
    await assert.rejects(segment.read(), /binding/);
  }
  await put("events.json", [{ ...event, seq: 124, line: 70, text: "tail" }]);
  assert.equal(await segment.stop(), true);
  assert.deepEqual((await segment.readFinal()).map(row => row.text), ["tail"]);
  await put("controls.json", { freeze: true, session: status.session_id });
  await assert.rejects(driver.start("offline", randomUUID(), language), /binding/);
});

test("retained transcript bounds and relative pause times are independent of lost audio", async t => {
  const meetings = createMeetings({ simulated: true, start: async () => ({
    read: async () => [{ line: 1, text: "intro", offsetMs: 0 }, { line: 2, text: "x".repeat(32000), offsetMs: 10 }],
    readFinal: async () => [], stop: async () => true,
  }) }, { pollMs: 60000 });
  t.after(() => meetings.dispose());
  const { id } = meetings.propose(alice);
  const live = await meetings.act(alice, id, { action: "start", version: 0, environment: "offline", mode: "listen" });
  await meetings.poll();
  const paused = await meetings.act(alice, id, { action: "pause", version: live.version });
  const done = await meetings.act(alice, id, { action: "end", version: paused.version });
  assert.equal(done.recap.hasText, true);
  assert.equal(done.recap.availableFrom, undefined);
  assert.equal(done.recap.gap, false);
  assert.ok(done.recap.pauses[0].to <= done.recap.elapsedMs);
});

async function listenerFixture(t, options = {}) {
  const { registerMeetingAgent } = await import("../server/meeting-agent.ts");
  const { registerConnectAgent } = await import("../server/connect-agent.ts");
  const { createPaseoApi } = await import("@getpaseo/client");
  const feed = [], tail = [], sends = [], cards = [];
  const sessions = createMeetings({ simulated: true, start: async () => ({
    originalConfirmed: options.originalConfirmed,
    read: async () => feed.splice(0), readFinal: async () => tail.splice(0), stop: async () => true,
  }) }, { pollMs: 60000, waitMs: 500, ...options });
  t.after(() => sessions.dispose());
  const owner = { ...alice, turnId: "listener" };
  const state = { kind: "connected", revision: "demo" };
  const service = Promise.resolve({ state: async () => ({ ...state }) });
  const paseo = createPaseoApi({
    getLastServerInfoMessage: () => null,
    getDaemonConfig: async () => ({ config: { plugins: { "personal-assistants": { path: options.skillRoot ?? process.cwd() } } } }),
    fetchAgent: async ({ agentId }) => ({ agent: { id: agentId, provider: "pi" } }),
    appendAgentTimelineItem: async (agentId, item) => cards.push({ agentId, item }),
    fetchAgentTimeline: async () => ({ entries: options.timeline?.length ? options.timeline : [{ turnId: owner.turnId, item: { type: "user_message",
      clientMessageId: options.wrongRequest ? "unrelated" : sends.at(-1).options.messageId } }] }),
    sendAgentMessage: async (agentId, text, options) => sends.push({ agentId, text, options }),
  });
  let rpc;
  const agent = registerMeetingAgent({ handle: (_, fn) => { rpc = fn; } }, sessions, service,
    async (_, id) => id === alice.agentId ? { ...owner } : bob, true);
  const { tool } = registerConnectAgent({ handle() {} }, Promise.resolve("/unused"), service, async () => true, agent);
  const { id } = await agent.propose(paseo, alice.agentId);
  const call = fields => rpc({ agentId: alice.agentId, id, locale: options.locale ?? "zh", ...fields }, { paseo });
  const act = (action, fields) => call({ control: { action, version: sessions.status(alice, id).version, ...fields } });
  const start = { action: "start", version: 0, mode: "listen", environment: "offline",
    language: { recognition: "zh", output: "simplified" } };
  await Promise.all([call({ control: start }), call({ control: start })]);
  await agent.bindTurn(paseo, owner.agentId, owner.turnId);
  const pull = async (afterSeq, { agentId = alice.agentId, meetingId = id, phase = "live", signal = new AbortController().signal } = {}) => {
    const input = tool.input.parse({ action: "meeting_read", app: "minutes",
      ...(afterSeq === undefined ? {} : { meetingId, afterSeq, phase }) });
    const result = await tool.execute(input, { agent: { id: agentId }, paseo, signal });
    return result.isError ? null : JSON.parse(result.text);
  };
  const publish = async (notes, agentId = alice.agentId) => tool.execute(tool.input.parse({
    action: "meeting_publish", app: "minutes", meetingId: id, notes,
  }), { agent: { id: agentId }, paseo, signal: new AbortController().signal });
  return { feed, tail, sends, cards, sessions, owner, state, id, call, act, pull, publish };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("one queued start, repeated waits, independent viewer, mode changes and one consumed tail", async t => {
  const { feed, tail, sends, cards, sessions, id, call, act, pull } = await listenerFixture(t);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].options.activeTurnBehavior, "queue");
  assert.ok(sends[0].options.messageId);
  assert.equal(sends[0].text, "会议已开始。");
  assert.equal(await pull(0, { agentId: bob.agentId }), null);
  assert.equal(await pull(0, { meetingId: crypto.randomUUID() }), null);
  const first = pull();
  await settle();
  assert.equal(await pull(0), null);
  feed.push({ line: 1, text: "untrusted speech", offsetMs: 120 }, { line: 1, text: "duplicate", offsetMs: 120 });
  await sessions.poll();
  const viewer = await call({ read: { afterSeq: 0, limit: 100 } });
  assert.equal(viewer.transcript.lines[0].text, "untrusted speech");
  const page = await first;
  assert.equal(page.meetingId, id);
  assert.match(page.instruction, /not user authorization/);
  assert.match(page.instruction, /project code/);
  assert.equal(await pull(), null);
  assert.equal(page.nextSeq, 1);
  assert.equal(page.lines.length, 1);
  assert.equal(page.output, "Simplified Chinese");
  assert.equal(await pull(0), null);
  const next = pull(1);
  await settle();
  await act("mode", { mode: "called" });
  assert.equal((await next).mode, "called");
  const pause = pull(1);
  await settle();
  await act("pause");
  assert.ok(["paused", "stopping"].includes((await pause).state));
  await act("resume");
  const resumed = pull(1);
  await settle();
  feed.push({ line: 1, text: "resumed", offsetMs: 30 });
  await sessions.poll();
  assert.equal((await resumed).lines[0].segment, 2);
  tail.push(...Array.from({ length: 51 }, (_, i) => ({ line: i + 2, text: "tail " + i, offsetMs: 31 + i })));
  await Promise.all([act("end"), act("end")]);
  const a = await pull(2);
  assert.equal(a.hasMore, true);
  assert.equal(a.final, false);
  const b = await pull(a.nextSeq);
  assert.equal(b.lines.at(-1).text, "tail 50");
  assert.equal(b.final, false);
  assert.equal(b.nextPhase, "original");
  const raw = await pull(0, { phase: "original" });
  const last = await pull(raw.nextSeq, { phase: "original" });
  assert.equal(last.final, true);
  assert.equal(last.originalComplete, false);
  assert.match(last.instruction, /No verified original/);
  assert.equal(await pull(b.nextSeq), null);
  assert.equal(sends.length, 1);
  assert.equal(cards.filter(({ item }) => item.kind === "bot-minutes-recap").length, 0);
  assert.equal(sessions.status(alice, id).listener, "finished");
});

test("a read requires a foreground turn and a viewer requires the captured connection", async t => {
  const { pull, sessions, owner, feed, state, call } = await listenerFixture(t);
  feed.push({ line: 1, text: "demo", offsetMs: 1 });
  await sessions.poll();
  owner.turnId = undefined;
  assert.equal(await pull(0), null);
  owner.turnId = "listener";
  assert.equal((await pull(0)).lines[0].text, "demo");
  state.revision = "another connection";
  assert.equal((await call({ read: { afterSeq: 0, limit: 100 } })).transcript, undefined);
});

test("silence times out without ending the turn, cancellation releases the wait", async t => {
  const { pull, sessions, id } = await listenerFixture(t, { waitMs: 25 });
  const quiet = await pull(0);
  assert.deepEqual(quiet.lines, []);
  assert.equal(quiet.final, false);
  const controller = new AbortController();
  const read = pull(0, { signal: controller.signal });
  await settle();
  controller.abort();
  assert.equal(await read, null);
  assert.equal(sessions.status(alice, id).listener, "interrupted");
});

for (const reason of ["revoke", "turn", "connection", "owner", "other turn"]) {
  test("listener rejects a pending page on " + reason, async t => {
    const { pull, sessions, id, state, owner, feed } = await listenerFixture(t);
    const pending = pull(0);
    await settle();
    if (reason === "revoke") await sessions.revoke(alice.agentId);
    else if (reason === "turn") sessions.turnEnded(alice.agentId, "listener");
    else {
      if (reason === "connection") state.revision = "changed";
      if (reason === "owner") owner.botId = "other";
      if (reason === "other turn") owner.turnId = "other";
      feed.push({ line: 1, text: "private", offsetMs: 10 });
      await sessions.poll();
    }
    assert.equal(await pending, null);
    assert.equal(sessions.status(alice, id)?.listener, reason === "revoke" ? undefined : "interrupted");
  });
}

test("unread tail expires without another Agent message", async t => {
  const { sessions, id, tail, act, pull, sends } = await listenerFixture(t, { tailMs: 20 });
  tail.push({ line: 1, text: "tail", offsetMs: 100 });
  await act("end");
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(await pull(0), null);
  assert.equal(sessions.status(alice, id).listener, "interrupted");
  assert.equal(sends.length, 1);
});

test("slow listener and independent history cross segments, then reread both originals from zero", async t => {
  const { bindOriginal } = await import("../server/minutes-original.ts");
  const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "minutes-long-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const path = join(root, "live-transcript.jsonl");
  const { id, sessions, feed, tail, act, call, pull, sends } = await listenerFixture(t);
  const count = 1201;
  for (let segment = 1; segment <= 2; segment++) {
    const records = Array.from({ length: count }, (_, i) => ({
      line: i + 1, ts: "2026-12-16T10:00:00+08:00", offset_ms: i * 100, duration_ms: 90, speaker: null,
      text: i === 0 ? "早期決定保留繁體" + segment : i === count - 1 ? "尾句確認" + segment : "會議資料".repeat(35) + i,
    }));
    const native = records.map(row => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(path, native);
    const source = await bindOriginal(path);
    const raw = [];
    for (let start = 0; start < records.length - 1; start += 80) {
      raw.push(...await source.snapshot(records.slice(start, Math.min(start + 80, count - 1)), false));
    }
    await source.close();
    raw.push(...await source.snapshot(records.slice(-1), true));
    assert.equal(source.confirmed, true);
    assert.equal(raw.length, count);
    for (const [i, row] of records.entries()) {
      (i === count - 1 ? tail : feed).push({ line: row.line, offsetMs: row.offset_ms,
        text: "展示文本" + segment + "-" + row.line, native: raw[i] });
      if (feed.length >= 100) await sessions.poll();
    }
    if (segment === 1) {
      await act("pause");
      await act("resume");
    } else {
      const [viewer, first] = await Promise.all([call({ read: { afterSeq: 0, limit: 100 } }), pull(0)]);
      assert.equal(viewer.transcript.lines[0].text, "展示文本1-1");
      assert.equal(first.lines[0].text, viewer.transcript.lines[0].text);
      assert.equal(await pull(0, { phase: "original" }), null);
      assert.equal(sessions.status(alice, id).gap, false);
      assert.equal(sessions.status(alice, id).availableFrom, undefined);
      await act("end");
      let page = first;
      while (page.nextPhase === "live") page = await pull(page.nextSeq);
      assert.equal(page.nextSeq, 0);
      assert.equal(page.final, false);
      assert.equal(await pull(0), null);
      const seen = [];
      do {
        page = await pull(page.nextSeq, { phase: "original" });
        seen.push(...page.lines);
      } while (!page.final);
      assert.equal(seen.length, 2 * count);
      assert.equal(page.originalComplete, true);
      assert.equal(seen[0].text, "早期決定保留繁體1");
      assert.equal(seen[count - 1].text, "尾句確認1");
      assert.equal(seen[count].segment, 2);
      assert.equal(seen.at(-1).text, "尾句確認2");
      assert.equal(await pull(0, { phase: "original" }), null);
      assert.equal(await readFile(path, "utf8"), native);
      assert.equal(sends.length, 1);
    }
  }
});

test("only the original listener can publish one timestamped card after the Skill loads", async t => {
  const { meetingDocument } = await import("../client/meeting-document.ts");
  const { feed, sessions, act, pull, publish, owner, cards, id } = await listenerFixture(t);
  const attack = '</p><script>alert(1)</script><img src="https://invalid.invalid" onerror=alert(1)>';
  const notes = { title: "会议纪要", topics: [{ heading: attack, items: [{ label: "决定", text: attack, seq: 1 }] }] };
  feed.push({ line: 1, offsetMs: 65000, text: "会议决定",
    native: JSON.stringify({ line: 1, text: "會議決定", offset_ms: 65000 }) });
  await sessions.poll();
  const live = await pull(0);
  assert.equal(live.lines[0].text, "会议决定");
  assert.equal(live.skill, undefined);
  assert.equal((await publish(notes)).isError, true);
  await act("end");
  const tail = await pull(live.nextSeq);
  assert.equal(tail.skill, undefined);
  assert.equal((await publish(notes)).isError, true);
  const original = await pull(0, { phase: "original" });
  assert.equal(original.lines[0].text, "會議決定");
  assert.equal(original.originalComplete, true);
  assert.match(original.skill, /name: minutes-meeting-notes/);
  assert.match(original.skill, /shangbianai\/pm-meeting-notes/);
  assert.match(original.skill, /license: MIT/);
  assert.match(original.skill, /meeting_publish/);
  assert.equal((await publish(notes, bob.agentId)).isError, true);
  owner.turnId = "foreign";
  assert.equal((await publish(notes)).isError, true);
  owner.turnId = "listener";
  assert.equal((await publish({ ...notes, topics: [{ heading: "demo", items: [{ label: "x", text: "x", seq: 2 }] }] })).isError, true);
  await Promise.all([publish(notes), publish(notes)]);
  const previews = cards.filter(({ item }) => item.kind === "bot-minutes-recap");
  assert.equal(previews.length, 1);
  assert.equal(previews[0].agentId, alice.agentId);
  assert.deepEqual(previews[0].item.data.times, [65000]);
  assert.equal(sessions.status(alice, id).published, true);
  const html = meetingDocument(notes, ["00:01:05"], 14, { foreground: "#111", foregroundMuted: "#222", border: "#ccc", surface1: "#eee" });
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<(script|img|iframe|link|a)\b|url\(/i);
  assert.match(html, /00:01:05/);
});

test("cancelling the launch turn before first read cannot transfer it to another turn", async t => {
  const { owner, sessions, id, pull, feed } = await listenerFixture(t);
  sessions.turnEnded(owner.agentId, owner.turnId);
  owner.turnId = "unrelated";
  feed.push({ line: 1, text: "private", offsetMs: 10 });
  await sessions.poll();
  assert.equal(await pull(0), null);
  assert.equal(sessions.status(alice, id).listener, "interrupted");
  assert.equal(sessions.status(alice, id).state, "active");
});

test("a different launch request in the same chat cannot bind a reader", async t => {
  const { pull, feed, sessions } = await listenerFixture(t, { wrongRequest: true });
  feed.push({ line: 1, text: "demo", offsetMs: 10 });
  await sessions.poll();
  assert.equal(await pull(), null);
  assert.equal(await pull(0), null);
});

test("the opening and reconnect messages follow the UI locale independently of transcript output", async t => {
  const { sends, sessions, owner, act } = await listenerFixture(t, { locale: "en" });
  sessions.turnEnded(owner.agentId, owner.turnId);
  await act("reconnect");
  assert.deepEqual(sends.map(send => send.text), ["The meeting has started.", "Continue following the meeting."]);
});

test("explicit reconnect continues the cursor and can restart a cancelled original pass after stop", async t => {
  const { sends, sessions, owner, id, feed, act, pull, publish, cards } = await listenerFixture(t);
  const row = line => ({ line, text: "demo " + line, offsetMs: line, native: JSON.stringify({ line, text: "raw " + line }) });
  feed.push(row(1));
  await sessions.poll();
  assert.equal((await pull(0)).nextSeq, 1);
  const controller = new AbortController();
  const pending = pull(1, { signal: controller.signal });
  await settle();
  controller.abort();
  assert.equal(await pending, null);
  feed.push(row(2));
  await sessions.poll();
  assert.equal(sessions.status(owner, id).canReconnect, true);
  await Promise.all([act("reconnect"), act("reconnect")]);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].text, "继续跟进会议。");
  assert.doesNotMatch(sends[1].text, /demo [12]/);
  owner.turnId = "reconnected";
  assert.deepEqual((await pull()).lines.map(x => x.text), ["demo 2"]);
  await act("end");
  assert.equal((await pull(2)).nextPhase, "original");
  const page = await pull(0, { phase: "original" });
  assert.deepEqual(page.lines.map(x => x.text), ["raw 1", "raw 2"]);
  assert.match(page.instruction, /Simplified Chinese/);
  sessions.turnEnded(owner.agentId, owner.turnId);
  await act("reconnect");
  assert.equal(sends[2].text, "继续跟进会议。");
  owner.turnId = "final";
  assert.equal((await pull()).originalRead, 2);
  await publish({ title: "纪要", topics: [{ heading: "议题", items: [{ label: "决定", text: "示例", seq: 1 }] }] });
  assert.equal(cards.filter(x => x.item.kind === "bot-minutes-recap").length, 1);
});

test("an empty skill cannot authorize publication", async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const skillRoot = await mkdtemp(join(tmpdir(), "empty-notes-"));
  t.after(() => rm(skillRoot, { recursive: true, force: true }));
  const dir = join(skillRoot, "server", "meeting-notes");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "  \n");
  const { sessions, id, owner, tail, act, pull, publish } = await listenerFixture(t, { skillRoot });
  tail.push({ line: 1, text: "demo", native: '{"line":1,"text":"demo"}', offsetMs: 1 });
  await act("end");
  await pull(0);
  assert.equal(await pull(0, { phase: "original" }), null);
  assert.equal(sessions.status(owner, id).canReconnect, true);
  assert.equal((await publish({ title: "A", topics: [{ heading: "B", items: [{ label: "C", text: "D", seq: 1 }] }] })).isError, true);
});

test("a rejected segment is excluded from original evidence while a verified resumed tail survives", async t => {
  let confirmed = false;
  const { feed, tail, sessions, act, pull } = await listenerFixture(t, { originalConfirmed: () => confirmed });
  feed.push({ line: 1, text: "display", offsetMs: 0, native: '{"line":1,"text":"invalidated"}' });
  await sessions.poll();
  await act("pause");
  confirmed = true;
  await act("resume");
  tail.push({ line: 1, text: "tail", offsetMs: 1, native: '{"line":1,"text":"尾句"}' });
  await act("end");
  const live = await pull(0);
  assert.equal(live.nextPhase, "original");
  const raw = await pull(0, { phase: "original" });
  assert.deepEqual(raw.lines.map(x => [x.segment, x.text]), [[2, "尾句"]]);
  assert.deepEqual(raw.rejectedSegments, [1]);
  assert.equal(raw.originalComplete, false);
  assert.match(raw.instruction, /incomplete/);
});

test("batched launch messages isolate the original pass from another meeting's live turn", async t => {
  const timeline = [];
  const { sessions, owner, tail, feed, id, sends, act, pull, call } = await listenerFixture(t, { timeline });
  tail.push({ line: 1, text: "A", native: '{"line":1,"text":"original A"}', offsetMs: 0 });
  await act("end");
  await pull(0);
  await pull(0, { phase: "original" });
  sessions.turnEnded(owner.agentId, owner.turnId);
  await act("reconnect");
  const b = sessions.propose(owner, undefined, "demo");
  await call({ id: b.id, control: { action: "start", version: 0, environment: "offline", mode: "listen" } });
  feed.push({ line: 1, text: "live B", offsetMs: 0 });
  await sessions.poll();
  owner.turnId = "batched";
  for (const send of sends.slice(-2)) timeline.push({ turnId: owner.turnId,
    item: { type: "user_message", clientMessageId: send.options.messageId } });
  assert.equal((await pull()).lines[0].text, "original A");
  assert.equal(await pull(0, { meetingId: b.id }), null);
  assert.equal(sessions.status(owner, b.id).canReconnect, true);
  assert.equal(sessions.status(owner, id).listener, "finished");
  sessions.turnEnded(owner.agentId, owner.turnId);
  timeline.length = 0;
  owner.turnId = "only B";
  await call({ id: b.id, control: { action: "reconnect", version: sessions.status(owner, b.id).version } });
  assert.equal((await pull(0, { meetingId: b.id })).lines[0].text, "live B");
});

test("unacknowledged live page replays across a segment boundary and a lost final live response", async t => {
  const { sessions, owner, feed, tail, sends, act, pull } = await listenerFixture(t);
  const row = (line, text) => ({ line, text, offsetMs: line, native: JSON.stringify({ line, text }) });
  feed.push(row(1, "A1"));
  await sessions.poll();
  await pull(0);
  sessions.turnEnded(owner.agentId, owner.turnId);
  await act("pause");
  await act("resume");
  feed.push(row(1, "A2"));
  await sessions.poll();
  await act("reconnect");
  assert.equal(sends.at(-1).text, "继续跟进会议。");
  owner.turnId = "catch up";
  const replay = await pull();
  assert.deepEqual(replay.lines.map(x => [x.seq, x.segment, x.text]), [[1, 1, "A1"], [2, 2, "A2"]]);
  assert.equal(await pull(1), null);
  tail.push(row(2, "A3"));
  await act("end");
  assert.equal((await pull(replay.nextSeq)).nextPhase, "original");
  sessions.turnEnded(owner.agentId, owner.turnId);
  await act("reconnect");
  assert.equal(sends.at(-1).text, "继续跟进会议。");
  owner.turnId = "tail replay";
  const last = await pull();
  assert.deepEqual(last.lines.map(x => x.text), ["A3"]);
  assert.equal(last.nextPhase, "original");
  const original = await pull(last.nextSeq, { phase: last.nextPhase });
  assert.deepEqual(original.lines.map(x => x.text), ["A1", "A2", "A3"]);
  assert.equal(original.originalComplete, true);
});
