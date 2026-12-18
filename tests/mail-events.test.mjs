import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { mailDraft, mailDraftChange, matchMail } from "../shared/mail.ts";
import { eventTaskConfig } from "../shared/event-tasks.ts";
import { createEventTasks } from "../server/event-tasks.ts";
import { withImap } from "../server/mail-imap.ts";
import { mailFetch } from "../server/mail-http.ts";
import { createMailOperations } from "../server/mail-operations.ts";
import { createMailManagement } from "../server/mail-management.ts";
import { createMailConnections, mailTransport } from "../server/mail-connections.ts";
import { createMailSend } from "../server/mail-send.ts";

test("mail clients tunnel through the terminal proxy and respect NO_PROXY", { timeout: 4000 }, async (t) => {
  const requests = [];
  const proxy = createServer((socket) => socket.once("data", (data) => {
    requests.push(data.toString().split("\r\n")[0]);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  }));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/_proxy$/i.test(key)));
  const originalEnv = process.env;
  process.env = env;
  t.after(() => { process.env = originalEnv; });
  env.https_proxy = `http://127.0.0.1:${proxy.address().port}`;
  const endpoint = { host: "mail.example.invalid", port: 993, tls: "implicit", user: "fixture", password: "fixture" };
  await assert.rejects(withImap(endpoint, () => assert.fail("proxy declined IMAP")));
  await assert.rejects(mailTransport({ ...endpoint, port: 465 }).verify());
  await assert.rejects(mailFetch("https://mail.example.invalid/", { signal: AbortSignal.timeout(2000) }));
  assert.deepEqual(requests, [
    "CONNECT mail.example.invalid:993 HTTP/1.1",
    "CONNECT mail.example.invalid:465 HTTP/1.1",
    "CONNECT mail.example.invalid:443 HTTP/1.1",
  ]);

  env.no_proxy = ".example.invalid:993";
  await assert.rejects(withImap(endpoint, () => assert.fail("fixture hostname should not resolve")), { code: "ENOTFOUND" });
  env.no_proxy = ".example.invalid:443";
  await assert.rejects(mailFetch("https://mail.example.invalid/", { signal: AbortSignal.timeout(2000) }),
    (error) => error.cause?.code === "ENOTFOUND");
  assert.equal(requests.length, 3);
});

test("mail filters normalize text and separate exact domains from substring and unknown body matches", () => {
  const mail = { from: "Billing@Example.com", recipients: ["Finance@Example.com"], subject: "ＦＡＰＩＡＯ 发票",
    receivedAt: "2026-01-01T00:00:00Z", attachment: true };
  const filters = [
    [{ field: "from", operator: "domain", value: "example.com" }, { field: "subject", operator: "contains", value: "fapiao" }],
    [{ field: "recipients", operator: "equals", value: "finance@example.com" }, { field: "body", operator: "notContains", value: "测试" }],
    [{ field: "from", operator: "domain", value: "ample.com" }],
  ];
  assert.deepEqual(matchMail(filters, mail, { bodyText: "已付款", truncated: true }),
    { matched: true, groups: [1], unknown: true });
  assert.deepEqual(matchMail([filters[1]], mail, { bodyText: "这是测试邮件", truncated: true }),
    { matched: false, groups: [], unknown: false });
});

test("Pi mail event drafts and confirmation accept the provider default mode", () => {
  const agent = { provider: "pi", model: "example" };
  const trigger = { source: "email", event: "message_received", connectionId: randomUUID(), folder: "INBOX", filters: [] };
  const prompt = "Report incoming mail";
  assert.deepEqual(mailDraft.parse({ agent, prompt }).agent, agent);
  assert.deepEqual(mailDraftChange.parse({ action: "confirm_event", agent, trigger }).agent, agent);
  assert.deepEqual(eventTaskConfig.parse({ agent, trigger, prompt }).agent, agent);
});

test("confirmed mail drafts recover a chat receipt once without publishing a pending draft", async (t) => {
  const { createMailDrafts } = await import("../server/mail-drafts.ts");
  const root = await mkdtemp(join(tmpdir(), "bot-mail-activation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const drafts = createMailDrafts(root);
  const id = await drafts.save("primary", "chat", { prompt: "Report", filters: [] });
  const taskId = randomUUID();
  await drafts.save("primary", "chat", { prompt: "Still pending", filters: [] });
  await drafts.update("primary", "chat", id, (draft) => ({ ...draft, taskId, activeLabel: "Demo · INBOX" }));
  const publish = async (entries) => {
    assert.deepEqual(entries, [{ id, taskId, line: "Demo · INBOX" }]);
  };
  await assert.rejects(drafts.publishActivations("primary", "chat", async (entries) => {
    await publish(entries);
    throw new Error("Offline");
  }), /Offline/);
  const reopened = createMailDrafts(root);
  await reopened.publishActivations("primary", "chat", publish);
  await reopened.publishActivations("primary", "chat", () => assert.fail("The receipt is already published"));
  assert.equal((await reopened.get("primary", "chat", id)).activationPublished, true);
});

test("mail cursor and run survive reopen and filter-only edits without queuing the same delivery twice", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-event-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tasks = createEventTasks(root);
  const botId = "primary";
  const cursor = { kind: "imap", validity: "37", uid: 42 };
  const config = {
    trigger: { source: "email", event: "message_received", connectionId: randomUUID(), folder: "INBOX", filters: [] },
    agent: { provider: "codex", model: "example", modeId: "example" }, prompt: "Report incoming mail",
  };
  const saved = await tasks.change(botId, { action: "create_event_task", task: config }, randomUUID(), cursor);
  const [subscription] = await tasks.mailSubscriptions();
  const next = { ...cursor, uid: 43 };
  const mail = { key: "uid:43", snapshot: { from: "billing@example.com", subject: "Invoice",
    receivedAt: "2026-01-01T00:00:00Z", bodyText: "Invoice contents", truncated: false } };
  await tasks.mailCommit(subscription, next, [mail]);
  await tasks.change(botId, { action: "update_event_task", id: saved.id, revision: saved.revision,
    task: { ...config, trigger: { ...config.trigger, filters: [[{ field: "subject", operator: "contains", value: "Receipt" }]] } } });
  const reopened = createEventTasks(root);
  const [current] = await reopened.mailSubscriptions();
  assert.deepEqual(current.mailCursor, next);
  assert.equal(await reopened.mailCommit(subscription, next, [mail]), undefined);
  const runs = await reopened.pending();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].prompt.includes(mail.snapshot.bodyText), false);
  assert.deepEqual(await reopened.mailSnapshot(botId, runs[0].id), mail.snapshot);
  await assert.rejects(reopened.mailSnapshot(randomUUID(), runs[0].id), /MAIL_CONTENT_UNAVAILABLE/);
});

test("an ambiguous Graph send is persisted as unknown and repeated calls do not submit again", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-send-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const connectionId = randomUUID();
  let submissions = 0;
  t.mock.method(globalThis, "fetch", (url) => {
    assert.equal(url.href, "https://graph.microsoft.com/v1.0/me/sendMail");
    submissions++;
    throw new DOMException("Response timed out", "TimeoutError");
  });
  const connections = {
    require: async (botId) => ({ id: connectionId, address: "sender@example.com", status: "ready", sendGeneration: "verified",
      folders: [{ id: "Trusted", name: "Trusted" }], grants: [{ botId, folder: "Trusted", capabilities: ["send"] }], secret: {
      tenant: "consumers", identity: "sender", token: { access: "synthetic-token", expires: Date.now() + 300_000, send: true },
    } }),
    access: async () => "synthetic-token",
    authorization: () => "legacy",
  };
  const create = () => createMailSend(root, connections, async () => true, new AbortController().signal);
  const sender = create();
  const scope = { kind: "event", agentId: randomUUID(), taskId: randomUUID(), mailboxId: connectionId, folder: "Trusted" };
  const action = { defaultMailboxId: connectionId, reviewAgentId: scope.agentId, recipients: ["recipient@example.com"] };
  const draft = { subject: "Invoice", bodyText: "Synthetic content" };
  const pending = await sender.prepare("primary", scope, action, draft);
  assert.equal(pending.status, "awaiting_confirmation");
  await sender.tick();
  assert.equal(submissions, 0);
  const publish = (source, fn) => source.publish("primary", scope.agentId, pending.operationId, fn);
  await assert.rejects(publish(sender, async () => { throw new Error("TIMELINE_DISCONNECTED"); }), /TIMELINE_DISCONNECTED/);
  const resume = create();
  assert.deepEqual(await resume.unpublished("primary", scope.agentId), [pending.operationId]);
  let publications = 0;
  await Promise.all(Array.from({ length: 2 }, () => publish(resume, async () => { publications++; })));
  assert.equal(publications, 1);
  assert.deepEqual(await resume.unpublished("primary", scope.agentId), []);
  const preview = await sender.get("primary", scope.agentId, pending.operationId);
  await sender.resolve("primary", scope.agentId, pending.operationId, true, preview.revision);
  await sender.tick();
  const reopened = create();
  const repeated = await reopened.prepare("primary", scope, action, draft);
  await reopened.tick();
  assert.equal(repeated.operationId, pending.operationId);
  assert.equal(repeated.status, "unknown");
  assert.equal(submissions, 1);
});

test("a default change during send preparation invalidates the review before Graph submission", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-default-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botId = "primary", connectionId = randomUUID(), agentId = randomUUID();
  const scope = { kind: "chat", agentId };
  const proposal = { defaultMailboxId: connectionId, reviewAgentId: agentId, recipients: ["recipient@example.invalid"] };
  let defaultChanged = false;
  let lookupFailed = false;
  let submissions = 0;
  const refreshing = Promise.withResolvers();
  const token = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async () => {
    submissions++;
    return new Response(null, { status: 202 });
  });
  const connections = {
    require: async () => {
      if (lookupFailed) throw new Error("MAIL_CONNECTION_FAILED");
      return { id: connectionId, address: "sender@example.invalid", status: "ready", sendGeneration: "fixture",
        folders: [{ id: "inbox", name: "Inbox" }], grants: [{ botId, folder: "inbox", capabilities: ["send"] }],
        secret: { tenant: "consumers", identity: "fixture", token: { send: true, refresh: "fixture", expires: 0 } } };
    },
    access: async () => { refreshing.resolve(); return token.promise; },
    authorization: () => "legacy",
  };
  const sender = createMailSend(root, connections, async () => true, new AbortController().signal, async () => defaultChanged);
  const { operationId } = await sender.prepare(botId, scope, proposal, { subject: "Review", bodyText: "Synthetic content" });
  const { revision } = await sender.get(botId, agentId, operationId);
  lookupFailed = true;
  await assert.rejects(sender.resolve(botId, agentId, operationId, true, revision), /MAIL_CONNECTION_FAILED/);
  assert.equal((await sender.get(botId, agentId, operationId)).status, "awaiting_confirmation");

  lookupFailed = false;
  assert.equal((await sender.resolve(botId, agentId, operationId, true, revision)).status, "queued");
  const processing = sender.tick();
  await refreshing.promise;
  defaultChanged = true;
  token.resolve("fixture");
  await processing;

  const outcome = await sender.get(botId, agentId, operationId);
  assert.equal(outcome.status, "invalidated");
  assert.equal(outcome.errorCode, "MAIL_DEFAULT_CHANGED");
  assert.equal(submissions, 0);
});

test("legacy queued sends cannot be released and previously attempted sends retain an unknown outcome", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-legacy-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const connectionId = randomUUID(), agentId = randomUUID();
  const operation = { botId: "primary", connectionId, scope: { kind: "chat", agentId },
    actionId: randomUUID(), status: "queued", generation: "legacy", from: "sender@example.com",
    recipient: "recipient@example.com", subject: "Legacy draft", bodyText: "Synthetic content" };
  const withoutAttempt = randomUUID(), withAttempt = randomUUID();
  await mkdir(join(root, "mail"));
  await writeFile(join(root, "mail", "delivery.json"), JSON.stringify({ actions: {}, deliveries: [
    { ...operation, operationId: withoutAttempt }, { ...operation, operationId: withAttempt, attempts: 1 },
  ] }));
  const sender = createMailSend(root, { require: async () => assert.fail("legacy sends must never reach the account") },
    async () => true, new AbortController().signal);
  await sender.tick();
  const failed = await sender.get("primary", agentId, withoutAttempt);
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "MAIL_SEND_REVIEW_REQUIRED");
  assert.equal((await sender.get("primary", agentId, withAttempt)).status, "unknown");
  assert.equal((await sender.resolve("primary", agentId, withoutAttempt, true, "")).status, "failed");
});

test("legacy connections keep the same ID and become accessible to all local Bots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID(), botId = randomUUID(), other = randomUUID();
  await mkdir(join(root, "mail"));
  await writeFile(join(root, "mail", "connections.json"), JSON.stringify([{
    id, botId, provider: "custom", address: "sender@example.com", status: "ready", generation: "generation",
    sendGeneration: "legacy-send", folders: [{ id: "INBOX", name: "INBOX", inbox: true }], secret: { imap: {}, smtp: {} },
  }]));
  const connections = createMailConnections(root);
  await connections.migrate();
  assert.equal((await connections.listHost())[0].id, id);
  assert.equal((await connections.require(botId, id, "send")).grants[0].botId, botId);
  assert.equal((await connections.require(botId, id, "event", "INBOX")).id, id);
  assert.equal((await connections.require(botId, id, "send")).sendGeneration, "legacy-send");
  assert.equal((await connections.require(other, id, "read", "INBOX")).id, id);
  assert.equal((await connections.require(other, id, "event", "INBOX")).id, id);
});

test("mark-read and trash honor exemptions and operate only on previewed messages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-mark-read-"));
  const abort = new AbortController();
  t.after(async () => { abort.abort(); await rm(root, { recursive: true, force: true }); });
  const botId = randomUUID(), agentId = randomUUID(), connectionId = randomUUID();
  const file = join(root, "mail", "connections.json");
  const grant = { botId, folder: "inbox", capabilities: ["read", "markRead", "trash"] };
  await mkdir(join(root, "mail"));
  await writeFile(file, JSON.stringify([{
    id: connectionId, provider: "outlook", address: "fixture@example.invalid", status: "ready", generation: "one",
    grants: [grant], folders: [{ id: "inbox", name: "Inbox", inbox: true }],
    secret: { tenant: "consumers", identity: "fixture", token: { access: "fixture", write: true, expires: Date.now() + 300_000 } },
  }]));
  const messages = new Map([
    ["one", { id: "one", isRead: false, parentFolderId: "inbox" }],
    ["two", { id: "two", isRead: false, parentFolderId: "inbox" }],
  ]);
  const wrote = [], moved = [];
  t.mock.method(globalThis, "fetch", async (url, { method, body } = {}) => {
    const { pathname: path, searchParams } = new URL(url);
    if (path === "/v1.0/me/mailFolders/inbox/messages") return Response.json({ value: [...messages.values()].filter(({ isRead, parentFolderId }) =>
      parentFolderId === "inbox" && (!searchParams.get("$filter")?.includes("isRead eq false") || !isRead)) });
    if (path.endsWith("/move")) {
      assert.equal(method, "POST");
      assert.deepEqual(JSON.parse(body), { destinationId: "deleteditems" });
      const id = path.split("/").at(-2);
      moved.push(id);
      messages.get(id).parentFolderId = "deleteditems";
      return Response.json(messages.get(id));
    }
    assert.match(path, /^\/v1\.0\/me\/mailFolders\/inbox\/messages\//);
    const id = path.split("/").at(-1);
    const found = messages.get(id);
    if (!found || found.parentFolderId !== "inbox") return new Response("", { status: 404 });
    if (method === "PATCH") { wrote.push(id); found.isRead = true; }
    return Response.json(found);
  });
  const connections = createMailConnections(root);
  const operations = createMailOperations(root, connections, {}, abort.signal);
  const draft = await operations.prepareMark(botId, agentId, {});
  assert.equal(draft.count, 2);
  assert.equal((await operations.run(botId, agentId, draft.draftId, "exempt")).status, "pending");
  messages.get("two").parentFolderId = "archive";
  messages.set("new", { id: "new", isRead: false, parentFolderId: "inbox" });
  await Promise.all([operations.run(botId, agentId, draft.draftId, true), operations.run(botId, agentId, draft.draftId, true)]);
  let result;
  for (let index = 0; index < 100; index++) {
    result = await operations.get(botId, agentId, draft.draftId);
    if (result.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual([result.status, result.processed, result.skipped, result.failed], ["completed", 1, 1, 0]);
  assert.deepEqual(wrote, ["one"]);

  await t.test("moving one reviewed message to trash waits for confirmation and runs once", async () => {
    const search = await operations.search(botId, {});
    const trash = await operations.prepareTrash(botId, agentId, search.messages[0].reference);
    assert.equal(messages.get("one").parentFolderId, "inbox");
    assert.deepEqual(moved, []);
    assert.equal((await operations.run(botId, agentId, trash.draftId, "exempt")).status, "pending");
    await Promise.all([operations.run(botId, agentId, trash.draftId, true), operations.run(botId, agentId, trash.draftId, true)]);
    for (let index = 0; index < 100; index++) {
      if ((await operations.get(botId, agentId, trash.draftId)).status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await operations.get(botId, agentId, trash.draftId)).processed, 1);
    assert.equal(messages.get("one").parentFolderId, "deleteditems");
    assert.deepEqual(moved, ["one"]);
  });

  messages.get("new").isRead = true;
  const empty = await operations.prepareMark(botId, agentId, {});
  assert.deepEqual(empty, { status: "no_unread", count: 0 });
  messages.get("new").isRead = false;

  const search = await operations.search(botId, {});
  const specific = await operations.prepareMark(botId, agentId, { references: [search.messages[0].reference] });
  assert.equal((await operations.run(botId, agentId, specific.draftId, "exempt")).status, "processing");
  for (let index = 0; index < 100 && !messages.get("new").isRead; index++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(messages.get("new").isRead, true);
  messages.get("new").isRead = false;
  const unconfirmed = await operations.prepareMark(botId, agentId, {});
  const policy = await connections.setReviewExemptions({ action: "review_exemptions", id: connectionId, revision: "one",
    exemption: { botId, actions: ["bulkMarkRead", "trash"] } });
  await assert.rejects(operations.run(botId, agentId, unconfirmed.draftId, true), /MAIL_PERMISSION_DENIED/);
  const current = await operations.prepareMark(botId, agentId, {});
  assert.equal((await operations.run(botId, agentId, current.draftId, "exempt")).status, "processing");
  assert.ok(policy.reviewExemptions.some(({ actions }) => actions.includes("trash")));
  const otherBot = randomUUID();
  const forAnotherBot = (await operations.search(otherBot, {})).messages[0];
  const otherTrash = await operations.prepareTrash(otherBot, agentId, forAnotherBot.reference);
  assert.equal((await operations.run(otherBot, agentId, otherTrash.draftId, "exempt")).status, "pending");
  const sameBot = (await operations.search(botId, {})).messages[0];
  const exemptTrash = await operations.prepareTrash(botId, agentId, sameBot.reference);
  assert.equal((await operations.run(botId, agentId, exemptTrash.draftId, "exempt")).status, "processing");
  for (let index = 0; index < 100; index++) {
    if ((await operations.get(botId, agentId, exemptTrash.draftId)).status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(moved, ["one", "new"]);
});

test("mail management recognizes an applied change after interruption before writing the draft result", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-mail-management-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botId = randomUUID(), agentId = randomUUID(), id = randomUUID();
  await mkdir(join(root, "mail"));
  await writeFile(join(root, "mail", "connections.json"), JSON.stringify([{
    id, provider: "custom", address: "fixture@example.invalid", status: "ready", generation: "one",
    grants: [{ botId, folder: "inbox", capabilities: ["event"] }],
    folders: [{ id: "inbox", name: "Inbox", inbox: true }], secret: { imap: {} },
  }]));
  const connections = createMailConnections(root);
  const management = createMailManagement(root, connections);
  const connect = await management.create(botId, agentId, { action: "connect" });
  await assert.rejects(management.update(botId, agentId, connect, {
    action: "device_start", provider: "outlook", address: "fixture@example.invalid", send: true,
  }), /MAIL_PERMISSION_DENIED/);
  const draft = await management.create(botId, agentId, { action: "rename", connectionId: id, alias: "Fixture" });
  await connections.rename(id, "one", "Fixture", draft);
  const reopened = createMailManagement(root, createMailConnections(root));
  await reopened.update(botId, agentId, draft, { action: "rename", id, revision: "one", alias: "Other" });
  assert.equal((await reopened.get(botId, agentId, draft)).status, "completed");
  assert.equal((await connections.listHost())[0].alias, "Fixture");
  const disk = JSON.parse(await readFile(join(root, "mail", "connections.json"), "utf8"));
  assert.equal(disk.connections[0].id, id);
});

test("IMAP search falls back to headers after a server refusal and keeps filters across pages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-imap-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const account = { id, generation: "one", secret: { imap: {} }, folders: [{ id: "INBOX", inbox: true }] };
  const queries = [];
  let total = 145;
  const client = {
    mailbox: { uidValidity: 91 },
    getMailboxLock: async (folder, options) => {
      assert.equal(folder, "INBOX");
      assert.equal(options.readOnly, true);
      return { release() {} };
    },
    search: async (query, options) => {
      assert.equal(options.uid, true);
      queries.push(query);
      if (query.from || query.subject) return false;
      const last = query.uid ? Number(query.uid.split(":")[1]) : total;
      return Array.from({ length: last }, (_, i) => i + 1);
    },
    fetchAll: async (uids, fields, options) => {
      assert.equal(options.uid, true);
      assert.deepEqual(fields, { envelope: true, internalDate: true });
      return [...uids].reverse().map(uid => ({
        uid, internalDate: new Date(uid === 35 ? "2026-12-01T00:00:01Z" : "2026-12-01T12:00:00Z"),
        envelope: {
          subject: uid > 35 ? "Other" : "发票 AbC " + uid,
          from: [{ address: uid === 34 ? "notbilling@example.com" : "Billing@example.com" }],
        },
      }));
    },
  };
  const operations = createMailOperations(root, { get: async () => account, require: async () => account },
    { use: (_, __, fn) => fn(client) }, new AbortController().signal);
  const first = await operations.search("bot", { connectionId: id, subject: "发票 abc", from: "billing@example.com",
    since: "2026-12-01T10:00:00Z", before: "2026-12-02T00:00:00Z" });
  assert.equal(first.messages.length, 30);
  assert.equal(first.messages[0].subject, "发票 AbC 33");
  assert.equal(first.messages.at(-1).subject, "发票 AbC 4");
  assert.ok(first.messages[0].reference);
  assert.equal(queries[1].since.toISOString(), "2026-12-01T10:00:00.000Z");
  assert.equal(queries[1].before.toISOString(), "2026-12-03T00:00:00.000Z");
  const second = await operations.search("bot", { cursor: first.next });
  assert.deepEqual(second.messages.map(row => row.subject), ["发票 AbC 3", "发票 AbC 2", "发票 AbC 1"]);
  assert.equal(second.next, undefined);
  assert.equal(queries.length, 3);
  assert.equal(queries[2].uid, "1:3");
  await assert.rejects(operations.search("another", { cursor: first.next }), /MAIL_REFERENCE_EXPIRED/);
  total = 335;
  const sparse = await operations.search("bot", { connectionId: id, subject: "发票" });
  assert.deepEqual(sparse.messages, []);
  assert.ok(sparse.next);
  const older = await operations.search("bot", { cursor: sparse.next });
  assert.equal(older.messages[0].subject, "发票 AbC 35");
  client.mailbox.uidValidity++;
  await assert.rejects(operations.search("bot", { cursor: first.next }), /MAIL_REFERENCE_EXPIRED/);
});

test("IMAP empty searches and transport failures never trigger a broader search", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-imap-empty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const account = { id: randomUUID(), generation: "one", secret: { imap: {} }, folders: [{ id: "INBOX", inbox: true }] };
  const input = { connectionId: account.id, from: "billing@example.com" };
  const client = { mailbox: { uidValidity: 3 }, getMailboxLock: async () => ({ release() {} }),
    search: async query => { assert.equal(query.from, input.from); return []; } };
  const operations = createMailOperations(root, { get: async () => account, require: async () => account },
    { use: (_, __, fn) => fn(client) }, new AbortController().signal);
  assert.deepEqual((await operations.search("bot", input)).messages, []);
  client.search = async query => { assert.equal(query.from, input.from); throw new Error("ECONNRESET"); };
  await assert.rejects(operations.search("bot", input), /ECONNRESET/);
  client.search = async () => undefined;
  await assert.rejects(operations.search("bot", input), /MAIL_CONNECTION_FAILED/);
  client.search = async () => false;
  await assert.rejects(operations.search("bot", input), /MAIL_SEARCH_REJECTED/);
});
