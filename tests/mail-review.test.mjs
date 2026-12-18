import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMailConnections } from "../server/mail-connections.ts";
import { createEventTasks, EVENT_RUN_KEY } from "../server/event-tasks.ts";
import { createStore } from "../server/store.ts";
import { mailConnectionTimeline } from "../client/mail-timeline.ts";
import { HOST_MAIL_SCOPE } from "../shared/mail.ts";

test("chat, schedule and event sends require review unless the host configured the matching exemption", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-mail-review-")));
  const root = join(home, "plugin-data", "personal-assistants");
  const bots = join(root, "bots");
  const botId = "primary";
  const chatId = randomUUID(), chatSpace = randomUUID();
  const scheduleId = randomUUID(), runId = randomUUID(), scheduleSpace = randomUUID(), scheduleAgent = randomUUID();
  const sender = randomUUID(), other = randomUUID();
  const sent = [], cards = [], moved = [];
  let runningAgent = null;
  const scheduler = {
    getLastServerInfoMessage: () => ({ serverId: "fixture" }),
    fetchAgent: async ({ agentId }) => ({ agent: { id: agentId, background: true, status: "running",
      metadata: { [EVENT_RUN_KEY]: agentId }, pendingPermissions: [] } }),
    scheduleInspect: async ({ id }) => {
      if (id !== scheduleId) return { error: "missing" };
      return { schedule: { target: { type: "new-agent", config: { cwd: bots } },
        runs: [{ id: runId, status: "running", agentId: runningAgent, workspaceId: scheduleSpace }] } };
    },
  };
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let dispose;
  t.after(async () => {
    dispose?.();
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    delete globalThis.mailReviewScheduler;
    await rm(home, { recursive: true, force: true });
  });
  const store = createStore(root);
  await store.list();
  await store.bind(botId, chatId, true, chatSpace);
  await store.setSchedule(botId, scheduleId, true);
  const folder = { id: "inbox", name: "Inbox", inbox: true };
  const connection = (id, address, capabilities) => ({
    id, address, alias: id === sender ? "Work" : "Billing", provider: "outlook", status: "ready",
    generation: "initial", sendGeneration: "initial", folders: [folder],
    grants: [{ botId, folder: folder.id, capabilities }],
    secret: { tenant: "consumers", identity: id, token: { access: id, write: true, send: true, expires: Date.now() + 300_000 } },
  });
  const connections = [connection(sender, "work@example.invalid", ["send"]), connection(other, "billing@example.invalid", ["event"])];
  await mkdir(join(root, "mail"), { recursive: true });
  await writeFile(join(root, "mail", "connections.json"), JSON.stringify(connections));
  const message = { id: "message", hasAttachments: true, subject: "Demo inbox message", isRead: false, parentFolderId: "inbox",
    body: { content: "Demo message body", contentType: "text" } };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.origin, "https://graph.microsoft.com");
    if (url.pathname === "/v1.0/me/sendMail") {
      assert.equal(init.method, "POST");
      sent.push({ token: init.headers.Authorization, message: JSON.parse(init.body).message });
      return new Response(null, { status: 202 });
    }
    if (url.pathname === "/v1.0/me/mailFolders/inbox/messages") return Response.json({ value: [message] });
    if (url.pathname.endsWith("/messages/message/attachments")) return Response.json({ value: [
      { "@odata.type": "#microsoft.graph.fileAttachment", id: "file", name: "report.pdf", size: 3, contentType: "application/pdf" },
      { "@odata.type": "#microsoft.graph.fileAttachment", id: "logo", name: "logo.png", isInline: true },
    ] });
    if (url.pathname.endsWith("/attachments/file/$value")) return new Response(new Uint8Array([255, 0, 1]));
    if (url.pathname.endsWith("/messages/message")) return Response.json(message);
    if (url.pathname.endsWith("/messages/message/move")) {
      moved.push(JSON.parse(init.body).destinationId);
      return Response.json({ ...message, parentFolderId: "deleteditems" });
    }
    return Response.json({ value: [], "@odata.deltaLink": url.href });
  });

  globalThis.mailReviewScheduler = scheduler;
  const repo = new URL("../", import.meta.url).href;
  const scheduleModule = new URL("../server/schedules.ts", import.meta.url).href;
  const localDaemon = "data:text/javascript," + encodeURIComponent(
    `export * from ${JSON.stringify(scheduleModule)};
     export const localDaemon = () => async (work) => work(globalThis.mailReviewScheduler);`,
  );
  const loader = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "./server/schedules" && context.parentURL === repo + "index.server.ts") {
      return nextResolve(localDaemon, context);
    }
    return nextResolve(context.parentURL?.startsWith(repo) && !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier, context);
  } });
  let contribute;
  try { ({ default: contribute } = await import("../index.server.ts")); }
  finally { loader.deregister(); }

  const hooks = new Map(), handlers = new Map();
  dispose = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values: { autoExtractMemories: false } }) }),
    addHook: (name, fn) => hooks.set(name, fn),
    handle: (schema, fn) => handlers.set(schema.name, (input, context) => fn(schema.input.parse(input), context)),
  });
  const uploads = [];
  let offline = false;
  const paseo = { agents: { ref: (id) => ({
    id, refresh: async () => null,
    setMetadata: async () => {},
    timeline: {
      append: async (item) => { if (offline) throw new Error("offline"); cards.push({ id, item }); },
      refetch: async () => ({ entries: id === chatId && uploads.length ? [{ item: { type: "user_message", images: uploads } }] : [], hasOlder: false }),
    },
  }) } };
  const call = (input) => handlers.get("assistants")({ id: botId, ...input }, { paseo });
  const review = (operationId, change) => call({ op: "mail-draft", agentId: chatId, kind: "send", draftId: operationId, change });
  const preview = async (operationId) => (await review(operationId, { action: "list" })).mailDraft;
  const agentRequest = (agentId, cwd, workspaceId, extra = {}) => ({
    agentId, cwd, workspaceId, purpose: "interactive", metadata: {}, labels: {}, tools: [], ...extra,
  });
  async function sendTool(request) {
    await hooks.get("agent.open.before")({ request }, { paseo });
    const tool = request.tools.find(({ name }) => name === "mail_send");
    assert.ok(tool);
    return (input) => tool.execute(input, { agent: { ...request, id: request.agentId }, paseo });
  }

  const request = { recipients: ["team@example.invalid", "lead@example.invalid"],
    draft: { subject: "Fixture report", bodyText: "Synthetic content" } };
  const workspaceChat = agentRequest(randomUUID(), home, randomUUID(), { background: false });
  await hooks.get("agent.open.before")({ request: workspaceChat }, { paseo });
  const mailboxTools = ["mail_download_attachment", "mail_mark_read", "mail_read", "mail_read_current", "mail_search", "mail_send", "mail_trash", "mailbox_manage"];
  for (const session of [workspaceChat, agentRequest(randomUUID(), store.workspace(botId), chatSpace),
    agentRequest(randomUUID(), home, randomUUID(), { background: true, labels: { "paseo.parent-agent-id": workspaceChat.agentId } })]) {
    if (session !== workspaceChat) await hooks.get("agent.open.before")({ request: session }, { paseo });
    assert.deepEqual(session.tools.map(({ name }) => name).filter((name) => name.startsWith("mail")).sort(), mailboxTools);
    const list = await session.tools.find(({ name }) => name === "mailbox_manage").execute({ action: "list" },
      { agent: { ...session, id: session.agentId }, paseo });
    assert.equal(JSON.parse(list.text).connections.length, 2);
  }
  const workspaceMail = (name, input) => workspaceChat.tools.find((item) => item.name === name)
    .execute(input, { agent: { ...workspaceChat, id: workspaceChat.agentId }, paseo });
  const manage = workspaceChat.tools.find(({ name }) => name === "mailbox_manage");
  assert.ok(manage);
  const manageFrom = (request, agent = workspaceChat) => manage.execute(request, { agent: { ...agent, id: agent.agentId }, paseo });
  const address = "new@example.invalid";
  const result = await manageFrom({ action: "connect", address });
  const proposed = result.structuredContent;
  assert.equal(proposed.status, "awaiting_confirmation");
  const item = { type: "tool_call", callId: "connect", status: "completed", name: "paseo.mailbox_manage",
    detail: { type: "unknown", input: { action: "connect", address }, output: { structuredContent: proposed } } };
  assert.deepEqual(mailConnectionTimeline.transform({ item, phase: "complete" }), { items: [{
    type: "plugin", kind: "bot-mail-card", version: 1, data: { kind: "connect", id: proposed.draftId, address },
  }] });
  assert.equal(mailConnectionTimeline.transform({ item, phase: "streaming" }), undefined);
  assert.equal(mailConnectionTimeline.transform({ item: { ...item, status: "failed" }, phase: "complete" }), undefined);
  assert.equal(cards.length, 0);
  const removal = await manageFrom({ action: "remove", connectionId: sender });
  assert.equal(removal.isError, undefined, removal.text);
  assert.equal(JSON.parse(removal.text).status, "awaiting_confirmation");
  assert.equal((await manageFrom({ action: "connect", address }, { ...workspaceChat, background: true })).structuredContent.status, "awaiting_confirmation");
  assert.equal((await call({ op: "mail-settings", change: { action: "list" } })).mail.connections.length, 2);
  const workspaceReview = (kind, draftId, change) => call({ op: "mail-draft", id: HOST_MAIL_SCOPE, agentId: workspaceChat.agentId,
    kind, draftId, change });
  const removalId = JSON.parse(removal.text).draftId;
  assert.equal((await workspaceReview("manage", removalId, { action: "list" })).mailDraft.management.status, "pending");
  assert.equal((await workspaceReview("manage", removalId, { action: "cancel" })).error, undefined);

  const search = await workspaceMail("mail_search", { connectionId: sender });
  const [{ reference }] = JSON.parse(search.text).messages;
  const read = JSON.parse((await workspaceMail("mail_read", { reference })).text);
  assert.equal(read.bodyText, "Demo message body");
  assert.deepEqual(read.attachments.map(a => a.name), ["report.pdf"]);
  const saved = await workspaceMail("mail_download_attachment", { reference: read.attachments[0].reference });
  assert.deepEqual(await readFile(JSON.parse(saved.text).path), Buffer.from([255, 0, 1]));
  const trash = JSON.parse((await workspaceMail("mail_trash", { reference })).text);
  assert.equal(trash.status, "pending");
  assert.deepEqual(moved, []);
  assert.equal((await workspaceReview("operate", trash.draftId, { action: "confirm_operation" })).mailDraft.operation.status, "processing");
  for (let attempt = 0; attempt < 50 && !moved.length; attempt++) await delay(20);
  assert.deepEqual(moved, ["deleteditems"]);

  const workspaceSend = (await workspaceMail("mail_send", { ...request, connectionId: sender })).structuredContent;
  assert.equal(workspaceSend.status, "awaiting_confirmation");
  assert.ok(cards.some(({ id, item }) => id === workspaceChat.agentId && item.id === workspaceSend.operationId));
  const workspaceDelivery = (await workspaceReview("send", workspaceSend.operationId, { action: "list" })).mailDraft.delivery;
  assert.equal(workspaceDelivery.suggestedSenderId, sender);
  assert.equal((await workspaceReview("send", workspaceSend.operationId, { action: "cancel" })).mailDraft.delivery.status, "cancelled");

  const chat = await sendTool(agentRequest(chatId, store.workspace(botId), chatSpace, { background: false }));
  const noDefault = (await chat({ ...request, connectionId: sender })).structuredContent;
  assert.equal(noDefault.needsSender, true);
  const beforeSelection = await preview(noDefault.operationId);
  assert.deepEqual(beforeSelection.senders.map(({ id }) => id), [sender, other]);
  assert.equal(beforeSelection.delivery.from, undefined);
  assert.equal(beforeSelection.delivery.suggestedSenderId, sender);
  const unspecified = (await chat(request)).structuredContent;
  assert.equal((await preview(unspecified.operationId)).delivery.suggestedSenderId, undefined);
  assert.equal((await review(noDefault.operationId, { action: "confirm_send", revision: beforeSelection.delivery.revision })).error, "MAIL_SEND_REVIEW_REQUIRED");
  await review(noDefault.operationId, { action: "select_sender", connectionId: sender, revision: beforeSelection.delivery.revision });
  const selected = (await preview(noDefault.operationId)).delivery;
  assert.equal(selected.from, "work@example.invalid");
  assert.equal((await review(noDefault.operationId, { action: "confirm_send", revision: beforeSelection.delivery.revision })).error, "MAIL_SEND_REVIEW_REQUIRED");
  await review(noDefault.operationId, { action: "cancel" });

  assert.equal((await call({ op: "update", profile: { defaultMailboxId: randomUUID() } })).error, "MAIL_DEFAULT_UNAVAILABLE");
  assert.equal((await call({ op: "update", profile: { defaultMailboxId: sender } })).bot.defaultMailboxId, sender);
  assert.equal((await createStore(root).get(botId)).defaultMailboxId, sender);
  const invalidSelection = (await review(unspecified.operationId, { action: "select_sender", connectionId: sender,
    revision: (await preview(unspecified.operationId)).delivery.revision })).mailDraft.delivery;
  assert.equal(invalidSelection.status, "invalidated");
  assert.equal(invalidSelection.errorCode, "MAIL_DEFAULT_CHANGED");
  assert.match((await chat({ ...request, connectionId: other })).text, /MAIL_DEFAULT_CONFLICT.*Work/);
  assert.match((await chat({ ...request, sender: "billing@example.invalid" })).text, /MAIL_DEFAULT_CONFLICT.*Work/);
  await mkdir(store.workspace(botId), { recursive: true });
  await writeFile(join(store.workspace(botId), "note.txt"), "OK");
  const drafts = [(await chat({ ...request, attachments: [{ path: "note.txt" }] })).structuredContent];
  await writeFile(join(store.workspace(botId), "note.txt"), "Changed");

  await t.test("a verified chat image can be chosen by unique name in that chat only", async () => {
    await writeFile(join(home, "scan"), "demo");
    uploads.push({ id: randomUUID(), fileName: "scan.jpg", path: join(home, "scan"), mimeType: "image/jpeg", size: 4 });
    const fileRequest = { ...request, attachments: [{ uploadName: "scan.jpg" }] };
    assert.equal((await workspaceMail("mail_send", fileRequest)).isError, true);
    const response = await chat(fileRequest);
    assert.equal(response.isError, undefined, response.text);
    const id = response.structuredContent.operationId;
    assert.deepEqual((await preview(id)).delivery.attachments, [{ name: "scan.jpg", source: "upload", size: 4 }]);
    await review(id, { action: "cancel" });
    uploads.push({ ...uploads[0], id: randomUUID() });
    assert.match((await chat(fileRequest)).text, /AMBIGUOUS/);
  });
  await t.test("refresh restores a file review interrupted before card publication", async () => {
    offline = true;
    const response = await chat({ ...request, attachments: [{ path: "note.txt" }] });
    offline = false;
    assert.equal(response.isError, true);
    const count = cards.length;
    await sendTool(agentRequest(chatId, store.workspace(botId), chatSpace, { reason: "refresh", background: false }));
    for (let attempt = 0; attempt < 20 && cards.length === count; attempt++) await delay(10);
    assert.equal(cards.length, count + 1);
    await review(cards.at(-1).item.id, { action: "cancel" });
  });
  const orphan = await sendTool(agentRequest(randomUUID(), bots, randomUUID(), { background: true,
    labels: { "paseo.schedule-id": randomUUID(), "paseo.schedule-run": randomUUID() } }));
  await t.test("unverified schedule cannot read across Bot workspaces", async () => {
    assert.match((await orphan({ ...request, attachments: [{ path: "primary/workspace/note.txt" }] })).text, /MAIL_ATTACHMENT_PATH/);
  });
  const scheduledRequest = agentRequest(scheduleAgent, bots, scheduleSpace, { reason: "create", background: true,
    labels: { "paseo.schedule-id": scheduleId, "paseo.schedule-run": runId } });
  const scheduled = await sendTool(scheduledRequest);
  const connect = scheduledRequest.tools.find(({ name }) => name === "bot_connect");
  assert.ok(connect);
  const scheduledAgent = { ...scheduledRequest, id: scheduleAgent };
  const discover = () => connect.execute({ action: "discover", app: "notion", task: "List tools" },
    { agent: scheduledAgent, paseo: { agents: { ref: () => ({ refresh: async () => ({ agent: scheduledAgent }) }) } } });
  assert.equal((await discover()).text, "CONNECT_UNAVAILABLE");
  assert.equal((await scheduled(request)).structuredContent.status, "awaiting_confirmation");
  runningAgent = scheduleAgent;
  assert.match((await discover()).text, /connection card/);
  drafts.push((await scheduled(request)).structuredContent);

  const events = createEventTasks(root);
  const cursor = { kind: "graph", url: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta", since: "2026-12-01T00:00:00Z", syncedAt: 0 };
  const trigger = { source: "email", event: "message_received", connectionId: other, folder: folder.id, filters: [],
    forward: { connectionId: other, recipient: "legacy@example.invalid", trustedFolder: true } };
  await events.change(botId, { action: "create_event_task", task: { trigger, prompt: "Draft a forward",
    agent: { provider: "codex", model: "fixture", modeId: "fixture" } } }, randomUUID(), cursor);
  const [subscription] = await events.mailSubscriptions();
  await events.mailCommit(subscription, { ...cursor, syncedAt: Date.now() }, [{ key: "mail-1", target: { kind: "graph", id: "message" }, snapshot: {
    from: "sender@example.invalid", subject: "Incoming fixture", receivedAt: "2026-12-08T01:00:00Z",
    bodyText: "Synthetic incoming mail", truncated: false,
  } }]);
  const [run] = await events.pending();
  await events.claim(run.id, chatId);
  await events.started(run.id);
  const eventChat = agentRequest(run.id, store.workspace(botId), chatSpace,
    { background: true, metadata: { [EVENT_RUN_KEY]: run.id } });
  const incoming = await sendTool(eventChat);
  const current = await eventChat.tools.find(tool => tool.name === "mail_read_current").execute({},
    { agent: { ...eventChat, id: run.id }, paseo });
  await t.test("a moved message still has its captured event body", async () => {
    message.parentFolderId = "other";
    const moved = await eventChat.tools.find(tool => tool.name === "mail_read_current").execute({},
      { agent: { ...eventChat, id: run.id }, paseo });
    message.parentFolderId = "inbox";
    assert.equal(moved.structuredContent?.bodyText, "Synthetic incoming mail");
    assert.equal(moved.structuredContent.attachmentError, "MAIL_REFERENCE_EXPIRED");
  });
  const file = current.structuredContent.attachments[0];
  assert.equal(file.name, "report.pdf");
  drafts.push((await incoming({ draft: {}, attachments: [{ reference: file.reference }] })).structuredContent);

  for (const draft of drafts) {
    assert.equal(draft.status, "awaiting_confirmation");
    assert.equal(draft.needsSender, false);
    assert.ok(cards.some(({ id, item }) => id === chatId && item.id === draft.operationId));
    assert.equal((await preview(draft.operationId)).delivery.from, "work@example.invalid");
  }
  const [forward] = drafts.slice(-1);
  assert.deepEqual((await preview(forward.operationId)).delivery.recipients, ["legacy@example.invalid"]);
  assert.equal((await preview(forward.operationId)).delivery.subject, "Fwd: Incoming fixture");
  assert.equal((await call({ op: "mail-draft", agentId: scheduleAgent, draftId: drafts[1].operationId, kind: "send",
    change: { action: "confirm_send", revision: "forged" } })).error, "MAIL_DRAFT_NOT_FOUND");

  // Let the real background sender poll before giving it any confirmation.
  await delay(2200);
  assert.deepEqual(sent, []);

  for (const { operationId } of drafts) {
    const { delivery } = await preview(operationId);
    const confirm = { action: "confirm_send", revision: delivery.revision };
    const confirmations = await Promise.all([review(operationId, confirm), review(operationId, confirm)]);
    assert.ok(confirmations.every((item) => !item.error));
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await Promise.all(drafts.map(({ operationId }) => preview(operationId)))).every(({ delivery }) => delivery.status === "submitted")) break;
    await delay(20);
  }
  assert.equal(sent.length, 3);
  assert.equal(sent[0].message.attachments[0].contentBytes, "T0s=");
  assert.equal(sent[2].message.attachments[0].contentBytes, "/wAB");
  assert.deepEqual(sent.map(({ token, message }) => [token, message.subject, message.toRecipients.map(({ emailAddress }) => emailAddress.address)]), [
    ["Bearer " + sender, "Fixture report", request.recipients],
    ["Bearer " + sender, "Fixture report", request.recipients],
    ["Bearer " + sender, "Fwd: Incoming fixture", ["legacy@example.invalid"]],
  ]);
  for (const { operationId } of drafts) {
    const card = await preview(operationId);
    assert.equal(card.delivery.status, "submitted");
    assert.equal((await review(operationId, { action: "confirm_send", revision: card.delivery.revision })).mailDraft.delivery.status, "submitted");
  }
  assert.equal(sent.length, 3);

  const stale = (await chat(request)).structuredContent;
  const revision = (await preview(stale.operationId)).delivery.revision;
  assert.equal((await call({ op: "update", profile: { defaultMailboxId: null } })).bot.defaultMailboxId, null);
  const invalidated = (await preview(stale.operationId)).delivery;
  assert.equal(invalidated.status, "invalidated");
  assert.equal(invalidated.errorCode, "MAIL_DEFAULT_CHANGED");
  const runStatus = (await call({ op: "mail", change: { action: "run_status", agentId: chatId } })).mail.statuses;
  assert.ok(runStatus.includes("invalidated"));
  const fromNoDefault = (await chat({ ...request, sender: "Billing" })).structuredContent;
  const suggested = (await preview(fromNoDefault.operationId)).delivery;
  assert.equal(suggested.suggestedSenderId, other);
  const userSelected = (await review(fromNoDefault.operationId, { action: "select_sender", connectionId: sender,
    revision: suggested.revision })).mailDraft.delivery;
  assert.equal(userSelected.from, "work@example.invalid");
  assert.notEqual(userSelected.revision, suggested.revision);
  assert.equal((await call({ op: "update", profile: { defaultMailboxId: sender } })).bot.defaultMailboxId, sender);
  const invalidConfirmation = (await review(stale.operationId, { action: "confirm_send", revision })).mailDraft.delivery;
  assert.equal(invalidConfirmation.status, "invalidated");
  assert.equal(invalidConfirmation.errorCode, "MAIL_DEFAULT_CHANGED");
  assert.equal((await preview(fromNoDefault.operationId)).delivery.status, "invalidated");
  const readSettings = async () => (await call({ op: "mail-settings", change: { action: "list" } })).mail.connections;
  const setExemptions = async (actions) => {
    const account = (await readSettings()).find(({ id }) => id === sender);
    return call({ op: "mail-settings", change: { action: "review_exemptions", id: sender, revision: account.revision,
      exemption: { botId, actions } } });
  };
  const configured = await setExemptions(["sendChat", "sendSchedule", "sendEvent"]);
  assert.equal(configured.error, undefined);
  const eventInput = { recipients: ["audit@example.invalid"], draft: { subject: "Exempt event", bodyText: "Fixture" } };
  for (const [tool, input] of [[chat, { ...request, draft: { ...request.draft, subject: "Exempt chat" } }],
    [scheduled, { ...request, draft: { ...request.draft, subject: "Exempt schedule" } }], [incoming, eventInput]]) {
    const result = (await tool(input)).structuredContent;
    assert.equal(result.status, "queued");
  }
  for (let attempt = 0; attempt < 50 && sent.length < 6; attempt++) await delay(20);
  assert.deepEqual(sent.slice(3).map(({ message }) => message.subject), ["Exempt chat", "Exempt schedule", "Exempt event"]);
  assert.equal((await call({ op: "update", profile: { defaultMailboxId: null } })).bot.defaultMailboxId, null);
  const anonymous = (await chat({ ...request, draft: { ...request.draft, subject: "Select exempt sender" } })).structuredContent;
  const { delivery, exemptSenderIds } = await preview(anonymous.operationId);
  assert.deepEqual(exemptSenderIds, [sender]);
  assert.equal(delivery.status, "awaiting_confirmation");
  const selectedSender = await review(anonymous.operationId, { action: "select_sender", connectionId: sender,
    revision: delivery.revision, sendIfExempt: true });
  assert.equal(selectedSender.mailDraft.delivery.status, "queued");
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await preview(anonymous.operationId)).delivery.status === "submitted") break;
    await delay(20);
  }
  assert.equal(sent.at(-1).message.subject, "Select exempt sender");
  assert.equal((await call({ op: "update", profile: { defaultMailboxId: sender } })).bot.defaultMailboxId, sender);
  assert.equal((await setExemptions([])).error, undefined);

  const beforeRevoke = (await chat(request)).structuredContent;
  const authorizedRevision = (await preview(beforeRevoke.operationId)).delivery.revision;
  const revoked = await call({ op: "mail-settings", change: { action: "revoke_send", id: sender } });
  assert.equal(revoked.error, undefined);
  assert.match((await chat(request)).text, /MAIL_DEFAULT_UNAVAILABLE/);
  assert.deepEqual((await call({ op: "mail", change: { action: "list" } })).mail.defaultMailboxIssue, { id: sender, reason: "send_disabled" });
  assert.equal((await review(beforeRevoke.operationId, { action: "confirm_send", revision: authorizedRevision })).error, "MAIL_SEND_NOT_AUTHORIZED");
  assert.equal((await preview(beforeRevoke.operationId)).delivery.status, "awaiting_confirmation");

  assert.equal((await call({ op: "update", profile: { defaultMailboxId: other } })).bot.defaultMailboxId, other);
  const mailStatus = async () => (await call({ op: "mail", change: { action: "list" } })).mail.defaultMailboxIssue?.reason;
  const mailConnections = createMailConnections(root);
  await mailConnections.status(await mailConnections.hostGet(other), "reconnecting");
  assert.equal(await mailStatus(), "reconnecting");
  await mailConnections.status(await mailConnections.hostGet(other), "reauthorize");
  assert.equal(await mailStatus(), "reauthorize");
  await call({ op: "mail-settings", change: { action: "remove", id: other } });
  assert.equal(await mailStatus(), "disconnected");
  assert.equal(sent.length, 7);
});
