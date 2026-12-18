import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import nodemailer from "nodemailer";
import { createMailOperations } from "../server/mail-operations.ts";
import { createMailSend } from "../server/mail-send.ts";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mail-files-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const connection = { id: randomUUID(), address: "demo@example.com", status: "ready", generation: "one",
    sendGeneration: "one", reviewExemptions: [{ botId: "bot", actions: ["sendChat"] }],
    folders: [{ id: "INBOX", inbox: true }], secret: { imap: {}, smtp: { host: "localhost", port: 465 } } };
  const connections = { get: async () => connection, require: async () => connection, access: async () => "fixture" };
  return { root, connection, connections, signal: new AbortController().signal };
}

test("read-only IMAP files use message, part and session identity and preserve bytes", async (t) => {
  const { root, connections, connection, signal } = await fixture(t);
  const part = { type: "application/pdf", size: 3, disposition: "attachment", dispositionParameters: { filename: "../发票.pdf" } };
  const message = { uid: 7, bodyStructure: { type: "multipart/mixed", childNodes: [
    { ...part, part: "1" }, { ...part, part: "2" }, { ...part, part: "3", disposition: "inline" },
  ] } };
  const client = { mailbox: { uidValidity: 123 }, getMailboxLock: async (_, opts) => {
    assert.equal(opts.readOnly, true);
    return { release() {} };
  }, search: async () => [7], fetchAll: async () => [message], fetchOne: async () => message,
  download: async (uid, part, options) => {
    assert.deepEqual([uid, part, options.uid, options.decodeText], ["7", "2", true, false]);
    return { content: Readable.from([Buffer.from([255, 2, 0])]) };
  } };
  const mail = createMailOperations(root, connections, { use: (_, __, fn) => fn(client) }, signal);
  const [row] = (await mail.search("bot", { connectionId: connection.id })).messages;
  const { attachments } = await mail.read("bot", row.reference, "chat");
  assert.deepEqual(attachments.map(a => a.name), ["发票.pdf", "发票.pdf"]);
  const ref = attachments[1].reference;
  await assert.rejects(mail.attachment("bot", "other", ref), /EXPIRED/);
  await assert.rejects(mail.attachment("bot", "chat", "bad"), /EXPIRED/);
  assert.deepEqual((await mail.attachment("bot", "chat", ref)).content, Buffer.from([255, 2, 0]));
  client.mailbox.uidValidity++;
  await assert.rejects(mail.attachment("bot", "chat", ref), /EXPIRED/);
});

test("attachment review cannot be exempted and SMTP uses the reviewed copy after restart", async (t) => {
  const { root, connections, connection, signal } = await fixture(t);
  let sent;
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (options) => { sent = options; return { accepted: options.to }; }, close() {}, set() {},
  }));
  const create = () => createMailSend(root, connections, async () => true, signal);
  const sender = create();
  const content = Buffer.from([0, 127, 255]);
  const scope = { agentId: "chat", kind: "chat" };
  const proposal = { recipients: ["test@example.com"], reviewAgentId: "chat", defaultMailboxId: connection.id,
    attachments: [{ name: "表.xlsx", source: "workspace", content }, { name: "empty.txt", source: "workspace", content: Buffer.alloc(0) }] };
  const draft = { subject: "Files", bodyText: "See files" };
  const pending = await sender.prepare("bot", scope, proposal, draft);
  assert.equal(pending.status, "awaiting_confirmation");
  content.fill(1);
  const args = ["bot", "chat", pending.operationId];
  const preview = await sender.get(...args);
  assert.deepEqual(preview.attachments.map(a => a.size), [3, 0]);
  const resumed = create();
  await resumed.resolve(...args, true, preview.revision);
  await resumed.tick();
  assert.deepEqual(sent.attachments.map(a => a.content), [Buffer.from([0, 127, 255]), Buffer.alloc(0)]);
  assert.equal((await resumed.get(...args)).status, "submitted");
  const other = await resumed.prepare("bot", scope, { ...proposal, defaultMailboxId: undefined }, draft);
  const select = ["bot", "chat", other.operationId];
  assert.deepEqual(await resumed.exemptSenders(...select, [connection.id]), []);
  assert.equal((await resumed.select(...select, connection.id, (await resumed.get(...select)).revision, true)).status, "awaiting_confirmation");
  await resumed.resolve(...select, false);
});

test("workspace files reject traversal, links and oversized reads", async (t) => {
  const { root } = await fixture(t);
  const { workspaceAttachment, saveAttachment } = await import("../server/mail-attachments.ts");
  await writeFile(join(root, "data"), "abc");
  await symlink(join(root, "data"), join(root, "alias"));
  for (const path of ["../other", "https://example.com", "alias", "."]) {
    await assert.rejects(workspaceAttachment(root, path, 8), /MAIL_ATTACHMENT/);
  }
  await assert.rejects(workspaceAttachment(root, "data", 2), /LIMIT/);
  const file = await workspaceAttachment(root, "data", 3);
  const a = await saveAttachment(root, "chat", file), b = await saveAttachment(root, "chat", file);
  assert.notEqual(a.path, b.path);
  assert.equal(await readFile(a.path, "utf8"), "abc");
});

test("Graph size limits leave the sender editable and expired, cancelled and corrupted drafts never send", async (t) => {
  const { root, connections, connection, signal } = await fixture(t);
  connection.secret = { token: { send: true, expires: Date.now() + 600000 } };
  const sender = createMailSend(root, connections, async () => true, signal);
  const scope = { agentId: "a", kind: "chat" };
  const prepare = async (size) => {
    const result = await sender.prepare("bot", scope, { reviewAgentId: "a", recipients: ["test@example.com"],
      attachments: [{ name: "doc.pdf", source: "workspace", content: Buffer.alloc(size) }] }, { subject: "Report", bodyText: "" });
    const args = ["bot", "a", result.operationId];
    const select = () => sender.get(...args).then(draft => sender.select(...args, connection.id, draft.revision));
    return { args, select, path: join(root, "mail", "outbox", result.operationId) };
  };
  const large = await prepare(2097153);
  await assert.rejects(large.select(), /GRAPH_LIMIT/);
  assert.equal((await sender.get(...large.args)).from, undefined);
  await sender.resolve(...large.args, false);
  await assert.rejects(readFile(large.path), { code: "ENOENT" });
  const changed = await prepare(2097152);
  const ready = await changed.select();
  await writeFile(changed.path, Buffer.alloc(2097152, 1));
  await assert.rejects(sender.resolve(...changed.args, true, ready.revision), /INCOMPLETE/);
  const stale = await prepare(1);
  const before = await stale.select();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 7 * 86400000);
  const result = await sender.resolve(...stale.args, true, before.revision);
  assert.equal(result.status, "invalidated");
  assert.equal(result.errorCode, "MAIL_ATTACHMENT_EXPIRED");
  await assert.rejects(readFile(stale.path), { code: "ENOENT" });
});

test("restart removes abandoned copies without losing a pending draft", async (t) => {
  const { root, connections, signal } = await fixture(t);
  const orphan = join(root, "mail", "outbox", randomUUID());
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(root, "mail", "outbox"), { recursive: true });
  await writeFile(orphan, "unused");
  const sender = createMailSend(root, connections, async () => true, signal);
  await sender.tick();
  await assert.rejects(readFile(orphan), { code: "ENOENT" });
});
