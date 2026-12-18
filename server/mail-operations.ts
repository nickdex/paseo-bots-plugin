import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ImapFlow } from "imapflow";
import {
  type MailCapability, type MailReviewAction, type MailConnection, type MailSnapshot, type mailboxSearch, type mailboxMarkRead, type mailboxReview,
} from "../shared/mail.ts";
import { readJson, writeJson } from "./json-file.ts";
import { createKeyedSerialQueue } from "./serial-queue.ts";
import { mailError, mailReviewExempt, type MailConnections, type StoredMailConnection } from "./mail-connections.ts";
import type { createMailPool } from "./mail-pool.ts";
import { graphAttachments, MiB, readBytes, type FilePart, type MailFile } from "./mail-attachments.ts";
import { imapAttachments, imapFile, imapBody, imapHeader, imapHeaderFields } from "./mail-imap.ts";
import { asMailHeader, graphBody, GraphError, graphFields, graphHeader, graphPage, graphRequest, graphRoot } from "./mail-graph.ts";

const graphMessage = graphHeader.extend({ isRead: z.boolean().optional(), parentFolderId: z.string().optional() });
const graphSelect = graphFields + ",isRead,parentFolderId";
const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("imap"), validity: z.string(), uid: z.number().int().positive() }),
  z.object({ kind: z.literal("graph"), id: z.string().min(1) }),
]);
type Target = z.infer<typeof targetSchema>;
const referenceSchema = z.object({ botId: z.string(), connectionId: z.uuid(), folder: z.string(), target: targetSchema });
type Reference = z.infer<typeof referenceSchema>;
type Search = z.infer<typeof mailboxSearch>;
type MarkInput = z.infer<typeof mailboxMarkRead>;
type Preview = z.infer<typeof mailboxReview>;
type Operation = Preview & { authorization: string; botId: string; agentId: string; connectionId: string; folderId: string; targets: Target[]; offset: number; inFlight?: boolean; reviewAction?: MailReviewAction; exemptionRevision?: string };
const pageSize = 30;
const headerScanLimit = 300;
const batchSize = 40;
const fail = (code: string): never => { throw new Error(code); };
const messagesUrl = (folder: string) => graphRoot + "/me/mailFolders/" + encodeURIComponent(folder) + "/messages";
const graphMessageUrl = (folder: string, id: string) => messagesUrl(folder) + "/" + encodeURIComponent(id);
const escapeOdata = (text: string) => "'" + text.replaceAll("'", "''") + "'";
const summary = ({ from, subject, receivedAt }: Pick<MailSnapshot, "from" | "subject" | "receivedAt">) => ({ from, subject, receivedAt });

export function createMailOperations(root: string, connections: MailConnections, pool: ReturnType<typeof createMailPool>, signal: AbortSignal) {
  const exclusive = createKeyedSerialQueue<string>();
  const directory = join(root, "mail", "operations");
  const folderFile = (id: string) => join(directory, id + ".json");
  const jobs = new Map<string, Pick<Operation, "botId" | "agentId">>();
  let running = 0;
  function enqueue(id: string, operation: Pick<Operation, "botId" | "agentId">) {
    if (jobs.has(id)) return;
    jobs.set(id, operation);
    pump();
  }
  const active = new Set<string>();
  function pump() {
    for (const [id, { botId, agentId }] of jobs) {
      if (running >= 4 || signal.aborted) return;
      if (active.has(id)) continue;
      running++;
      active.add(id);
      void execute(botId, agentId, id).catch(() => undefined).finally(() => {
        jobs.delete(id);
        active.delete(id);
        running--;
        pump();
      });
    }
  }
  void (async () => {
    const files = await readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files) {
      if (signal.aborted || !file.endsWith(".json") || !z.uuid().safeParse(file.slice(0, -5)).success) continue;
      const value = await readJson<Operation | null>(join(directory, file), null);
      if (value?.status === "processing") enqueue(file.slice(0, -5), value);
    }
  })().catch(() => undefined);
  const key = (async () => {
    const file = join(root, "mail", "reference-key.json");
    const existing = await readJson<string | null>(file, null);
    if (existing) return Buffer.from(existing, "hex");
    const generated = randomBytes(32);
    await writeJson(file, generated.toString("hex"), { flush: true });
    return generated;
  })();
  void key.catch(() => undefined);

  async function seal(value: object) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify({ ...value, expires: Date.now() + 86_400_000 })), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  }
  async function unseal(value: string) {
    try {
      const bytes = Buffer.from(value, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", await key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const payload = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
      if (payload.expires > Date.now()) return payload as unknown;
    } catch { /* invalid or expired reference */ }
    return fail("MAIL_REFERENCE_EXPIRED");
  }
  async function reference(botId: string, token: string) {
    const ref = referenceSchema.safeParse(await unseal(token));
    if (!ref.success || ref.data.botId !== botId) return fail("MAIL_REFERENCE_EXPIRED");
    return ref.data;
  }

  async function select(botId: string, id?: string, path?: string) {
    const scoped = id ? [{ id }] : await connections.list(botId);
    const options: { connection: StoredMailConnection; folder: MailConnection["folders"][number] }[] = [];
    for (const item of scoped) {
      if (id && id !== item.id) continue;
      const connection = await connections.get(botId, item.id);
      for (const folder of connection.folders) {
        const matches = path ? path === folder.id || path.toLowerCase() === folder.name.toLowerCase() ||
          path.toLowerCase() === "inbox" && folder.inbox : folder.inbox;
        if (matches) {
          options.push({ connection, folder });
        }
      }
    }
    if (options.length !== 1) {
      if (options.length > 1) return { choices: options.map(({ connection, folder }) => ({
        connectionId: connection.id, mailbox: connection.alias || mask(connection.address), folder: folder.name, folderId: folder.id,
      })) } as const;
      return fail(scoped.length ? "MAIL_FOLDER_NOT_FOUND" : "MAIL_CONNECTION_NOT_FOUND");
    }
    return options[0];
  }

  async function imap<T>(botId: string, id: string, folder: string, capability: MailCapability, readOnly: boolean,
    callback: (client: ImapFlow, validity: string) => Promise<T>, background = false) {
    const connection = await checked(botId, id, folder, capability);
    if (!("imap" in connection.secret)) return fail("MAIL_REFERENCE_EXPIRED");
    return pool.use(connection.secret.imap, background, async (client) => {
      const lock = await client.getMailboxLock(folder, { readOnly });
      try {
        const current = await checked(botId, id, folder, capability);
        if (current.generation !== connection.generation || !client.mailbox) return fail("MAIL_CONNECTION_CHANGED");
        return await callback(client, String(client.mailbox.uidValidity));
      } finally { lock.release(); }
    });
  }
  async function checked(botId: string, id: string, folder: string, capability: MailCapability) {
    signal.throwIfAborted();
    const connection = await connections.require(botId, id, capability, folder);
    if (connection.status === "reauthorize") return fail("MAIL_REAUTHORIZE");
    if ((capability === "trash" || capability === "markRead") && "token" in connection.secret && !connection.secret.token.write)
      return fail("MAIL_WRITE_AUTH_REQUIRED");
    return connection;
  }
  async function access(botId: string, id: string, folder: string, capability: MailCapability) {
    const previous = await checked(botId, id, folder, capability);
    const token = await connections.access(botId, id);
    const current = await checked(botId, id, folder, capability);
    if (current.generation !== previous.generation) return fail("MAIL_CONNECTION_CHANGED");
    return token;
  }
  async function getGraph(target: Target, token: string, folder: string, background = false) {
    if (target.kind !== "graph") return;
    try {
      const message = graphMessage.parse(await (await graphRequest(graphMessageUrl(folder, target.id) + "?$select=" + graphSelect, token, undefined, background)).json());
      return message.parentFolderId === folder ? message : undefined;
    } catch (error) {
      if (!(error instanceof GraphError && error.status === 404)) throw error;
    }
  }

  async function search(botId: string, input: Search) {
    const cursor = input.cursor ? z.object({
      botId: z.string(), connectionId: z.uuid(), folder: z.string(), filters: z.object({
        from: z.string().optional(), subject: z.string().optional(), since: z.string().optional(), before: z.string().optional(),
      }), next: z.union([z.string(), z.number()]), validity: z.string().optional(), localFilter: z.boolean().optional(),
    }).parse(await unseal(input.cursor)) : undefined;
    if (cursor && cursor.botId !== botId) return fail("MAIL_REFERENCE_EXPIRED");
    const choice = await select(botId, cursor?.connectionId ?? input.connectionId, cursor?.folder ?? input.folder);
    if ("choices" in choice) return { errorCode: "MAIL_ACCOUNT_REQUIRED", choices: choice.choices };
    const { connection: { id }, folder: { id: folder } } = choice;
    const filters = cursor?.filters ?? { from: input.from, subject: input.subject, since: input.since, before: input.before };
    const sealCursor = (next: number | string, validity?: string, localFilter?: boolean) =>
      seal({ botId, connectionId: id, folder, filters, next, validity, localFilter });
    const toRow = async (target: Target, header: ReturnType<typeof summary>) =>
      ({ ...summary(header), reference: await seal({ botId, connectionId: id, folder, target }) });
    if ("imap" in choice.connection.secret) return imap(botId, id, folder, "read", true, async (client, validity) => {
      if (cursor && (cursor.validity !== validity || typeof cursor.next !== "number")) return fail("MAIL_REFERENCE_EXPIRED");
      const range = {
        ...(filters.since && { since: new Date(filters.since) }),
        ...(filters.before && { before: new Date(Date.parse(filters.before) + 86_400_000) }),
        ...(cursor && { uid: "1:" + cursor.next }),
      };
      let localFilter = cursor?.localFilter ?? false;
      let results = await client.search(localFilter ? range : {
        ...range, ...(filters.from && { from: filters.from }), ...(filters.subject && { subject: filters.subject }),
      }, { uid: true });
      // ImapFlow returns false for a refused SEARCH, [] for no matches and throws on transport errors.
      if (results === false && !localFilter && (filters.from || filters.subject)) {
        localFilter = true;
        results = await client.search(range, { uid: true });
      }
      if (results === false) return fail("MAIL_SEARCH_REJECTED");
      if (!results) return fail("MAIL_CONNECTION_FAILED");
      const uids = results.filter((uid) => !cursor || uid <= Number(cursor.next)).sort((a, b) => b - a);
      const limit = Math.min(uids.length, localFilter ? headerScanLimit : pageSize);
      const messages = [];
      const subject = localFilter && filters.subject?.normalize("NFKC").toLowerCase();
      let scanned = 0;
      while (scanned < limit && messages.length < pageSize) {
        const batch = uids.slice(scanned, Math.min(scanned + pageSize, limit));
        const rows = await client.fetchAll(batch, { envelope: true, internalDate: true }, { uid: true });
        const byUid = new Map(rows.map(message => [message.uid, message]));
        for (const uid of batch) {
          scanned++;
          const message = byUid.get(uid);
          if (!message) continue;
          const header = imapHeader(message);
          if (filters.from && header.from.toLowerCase() !== filters.from) continue;
          if (subject && !message.envelope?.subject?.normalize("NFKC").toLowerCase().includes(subject)) continue;
          if (filters.since && !(Date.parse(header.receivedAt) >= Date.parse(filters.since))) continue;
          if (filters.before && !(Date.parse(header.receivedAt) < Date.parse(filters.before))) continue;
          messages.push(await toRow({ kind: "imap", validity, uid }, header));
          if (messages.length === pageSize) break;
        }
      }
      return { messages, next: scanned < uids.length ? await sealCursor(uids[scanned], validity, localFilter) : undefined };
    });
    const predicates = [
      filters.since && "receivedDateTime ge " + filters.since,
      filters.before && "receivedDateTime lt " + filters.before,
      filters.from && "from/emailAddress/address eq " + escapeOdata(filters.from),
      filters.subject && "contains(subject," + escapeOdata(filters.subject) + ")",
    ].filter(Boolean);
    const params = new URLSearchParams({ $select: graphSelect, $top: String(pageSize), ...(predicates.length && { $filter: predicates.join(" and ") }) });
    const token = await access(botId, id, folder, "read");
    const link = cursor && typeof cursor.next === "string" ? cursor.next : messagesUrl(folder) + "?" + params;
    const page = graphPage(graphMessage).parse(await (await graphRequest(link, token)).json());
    return { messages: await Promise.all(page.value.filter(({ isDraft }) => !isDraft).map((message) =>
      toRow({ kind: "graph", id: message.id }, asMailHeader(message)))),
      next: page["@odata.nextLink"] ? await sealCursor(page["@odata.nextLink"]) : undefined };
  }

  async function listFiles(ref: Reference, agentId: string, capability: "event" | "read", parts: FilePart[]) {
    const { generation } = await checked(ref.botId, ref.connectionId, ref.folder, capability);
    return Promise.all(parts.map(async ({ id, unsupported, name, type, size }) => ({
      name, type, size: size ?? null, ...(unsupported ? { unsupported: true } : {
        reference: await seal({ ref, agentId, capability, generation, part: id }),
      }),
    })));
  }

  async function eventFiles(ref: Reference, agentId: string) {
    const { botId, connectionId, folder, target } = ref;
    if (target.kind === "imap") return imap(botId, connectionId, folder, "event", true, async (client, validity) => {
      if (validity !== target.validity) return fail("MAIL_REFERENCE_EXPIRED");
      const message = await client.fetchOne(String(target.uid), imapHeaderFields, { uid: true });
      if (!message) return fail("MAIL_REFERENCE_EXPIRED");
      return listFiles(ref, agentId, "event", imapAttachments(message.bodyStructure));
    });
    const token = await access(botId, connectionId, folder, "event");
    const message = await getGraph(target, token, folder);
    if (!message) return fail("MAIL_REFERENCE_EXPIRED");
    return listFiles(ref, agentId, "event", message.hasAttachments
      ? await graphAttachments(graphMessageUrl(folder, target.id), token) : []);
  }

  async function attachment(botId: string, agentId: string, reference: string, eventActive = false, limit = 25 * MiB): Promise<MailFile> {
    const file = z.object({ ref: referenceSchema, agentId: z.string(), generation: z.string(),
      part: z.string(), capability: z.enum(["event", "read"]) }).parse(await unseal(reference));
    const { ref: { connectionId, folder, target }, capability, generation } = file;
    if (file.ref.botId !== botId || file.agentId !== agentId || capability === "event" && !eventActive)
      return fail("MAIL_REFERENCE_EXPIRED");
    const validate = async () => {
      if ((await checked(botId, connectionId, folder, capability)).generation !== generation) return fail("MAIL_CONNECTION_CHANGED");
    };
    await validate();
    const selectPart = <T extends FilePart>(parts: T[]) => {
      const part = parts.find(item => !item.unsupported && item.id === file.part);
      if (!part) return fail("MAIL_REFERENCE_EXPIRED");
      if (part.size !== undefined && part.size > limit) return fail("MAIL_ATTACHMENT_LIMIT");
      return part;
    };
    const origin = { connectionId, folder, capability, generation };
    if (target.kind === "imap") return imap(botId, connectionId, folder, capability, true, async (client, validity) => {
      if (validity !== target.validity) return fail("MAIL_REFERENCE_EXPIRED");
      const message = await client.fetchOne(String(target.uid), imapHeaderFields, { uid: true });
      if (!message) return fail("MAIL_REFERENCE_EXPIRED");
      const part = selectPart(imapAttachments(message.bodyStructure));
      const bytes = await imapFile(client, target.uid, part, limit);
      await validate();
      return { name: part.name, content: bytes, source: "mail", origin };
    });
    const token = await access(botId, connectionId, folder, capability);
    if (!await getGraph(target, token, folder)) return fail("MAIL_REFERENCE_EXPIRED");
    const url = graphMessageUrl(folder, target.id);
    const part = selectPart(await graphAttachments(url, token));
    const response = await graphRequest(url + "/attachments/" + encodeURIComponent(part.id) + "/$value", token);
    if (!response.body) return fail("MAIL_ATTACHMENT_INCOMPLETE");
    const bytes = await readBytes(response.body as import("node:stream/web").ReadableStream<Uint8Array>, limit, part.size);
    await validate();
    return { name: part.name, content: bytes, source: "mail", origin };
  }

  async function readMessage(botId: string, ref: Reference, capability: "read" | "trash", agentId = "") {
    const { connectionId, folder, target } = ref;
    if (target.kind === "imap") return imap(botId, connectionId, folder, capability, true, async (client, validity) => {
      if (validity !== target.validity) return fail("MAIL_REFERENCE_EXPIRED");
      const message = await client.fetchOne(String(target.uid), imapHeaderFields, { uid: true });
      if (!message) return fail("MAIL_REFERENCE_EXPIRED");
      const header = summary(imapHeader(message));
      if (capability === "trash") return header;
      const content = await imapBody(client, message);
      await checked(botId, connectionId, folder, capability);
      return { ...header, ...content, attachments: await listFiles(ref, agentId, "read", imapAttachments(message.bodyStructure)) };
    });
    const token = await access(botId, connectionId, folder, capability);
    const message = await getGraph(target, token, folder);
    if (!message) return fail("MAIL_REFERENCE_EXPIRED");
    if (capability === "trash") return summary(asMailHeader(message));
    const content = await graphBody(token, target.id, folder);
    if (!content) return fail("MAIL_REFERENCE_EXPIRED");
    await checked(botId, connectionId, folder, capability);
    const files = message.hasAttachments ? await graphAttachments(graphMessageUrl(folder, target.id), token) : [];
    return { ...summary(asMailHeader(message)), ...content, attachments: await listFiles(ref, agentId, "read", files) };
  }

  async function unread(botId: string, connection: StoredMailConnection, folder: string) {
    if ("imap" in connection.secret) return imap(botId, connection.id, folder, "markRead", true, async (client, validity) => {
      if (!client.mailbox) return fail("MAIL_CONNECTION_FAILED");
      const highest = client.mailbox.uidNext - 1;
      if (!highest) return [];
      const ids = await client.search({ seen: false, uid: "1:" + highest }, { uid: true });
      if (!ids) return fail("MAIL_CONNECTION_FAILED");
      return ids.filter((uid) => uid <= highest).map((uid): Target => ({ kind: "imap", uid, validity }));
    });
    const targets = new Set<string>();
    const scannedAt = new Date().toISOString();
    let link: string | undefined = messagesUrl(folder) + "?" + new URLSearchParams({
      $select: "id", $filter: "receivedDateTime le " + scannedAt + " and isRead eq false",
    });
    while (link) {
      const token = await access(botId, connection.id, folder, "markRead");
      const page = graphPage(z.object({ id: z.string() })).parse(await (await graphRequest(link, token)).json());
      for (const { id } of page.value) targets.add(id);
      link = page["@odata.nextLink"];
    }
    return [...targets].map((id): Target => ({ kind: "graph", id }));
  }

  async function save(botId: string, agentId: string, connection: StoredMailConnection, folderId: string, action: Operation["action"],
    targets: Target[], reviewAction: MailReviewAction, message?: Preview["message"]) {
    const current = await checked(botId, connection.id, folderId, action);
    const authorization = "shared:" + current.generation;
    if (current.generation !== connection.generation) return fail("MAIL_CONNECTION_CHANGED");
    const id = randomUUID();
    const operation: Operation = { authorization, botId, agentId, connectionId: connection.id, folderId, action, targets, message,
      folder: connection.folders.find(({ id }) => id === folderId)?.name ?? folderId, alias: connection.alias, address: connection.address,
      status: "pending", reviewAction, count: targets.length, offset: 0, processed: 0, skipped: 0, failed: 0 };
    await writeJson(folderFile(id), operation, { flush: true });
    return { draftId: id, count: operation.count, status: operation.status };
  }
  async function prepareMark(botId: string, agentId: string, input: MarkInput) {
    if ("references" in input) {
      const refs = await Promise.all(input.references.map((token) => reference(botId, token)));
      const [{ connectionId, folder }] = refs;
      if (refs.some((ref) => ref.connectionId !== connectionId || ref.folder !== folder)) return fail("MAIL_SINGLE_FOLDER_REQUIRED");
      const connection = await checked(botId, connectionId, folder, "markRead");
      const targets = [...new Map(refs.map(({ target }) => [JSON.stringify(target), target])).values()];
      const pending = [];
      if ("imap" in connection.secret) {
        pending.push(...await imap(botId, connection.id, folder, "markRead", true, async (client, validity) => {
          const valid = targets.filter((target): target is Extract<Target, { kind: "imap" }> => target.kind === "imap" && target.validity === validity);
          if (!valid.length) return [];
          const uids = await client.search({ uid: valid.map(({ uid }) => uid).join(","), seen: false }, { uid: true });
          if (!uids) return fail("MAIL_CONNECTION_FAILED");
          const set = new Set(uids);
          return valid.filter(({ uid }) => set.has(uid));
        }));
      } else {
        const token = await access(botId, connection.id, folder, "markRead");
        for (const target of targets) {
          const message = await getGraph(target, token, folder);
          if (message?.isRead === false) pending.push(target);
        }
      }
      return pending.length ? save(botId, agentId, connection, folder, "markRead", pending, "markRead") : { status: "no_unread", count: 0 };
    }
    const choice = await select(botId, input.connectionId, input.folder);
    if ("choices" in choice) return { errorCode: "MAIL_ACCOUNT_REQUIRED", choices: choice.choices };
    const targets = await unread(botId, choice.connection, choice.folder.id);
    return targets.length ? save(botId, agentId, choice.connection, choice.folder.id, "markRead", targets, "bulkMarkRead") : { status: "no_unread", count: 0 };
  }

  async function prepareTrash(botId: string, agentId: string, token: string) {
    const ref = await reference(botId, token);
    const connection = await checked(botId, ref.connectionId, ref.folder, "trash");
    const message = await readMessage(botId, ref, "trash");
    return save(botId, agentId, connection, ref.folder, "trash", [ref.target], "trash", message);
  }

  const visible = (value: Operation): Preview => ({
    action: value.action, status: value.status, alias: value.alias, address: value.address, folder: value.folder, count: value.count,
    message: value.message, errorCode: value.errorCode, processed: value.processed, skipped: value.skipped, failed: value.failed,
  });
  async function get(botId: string, agentId: string, id: string) {
    const value = await readJson<Operation | null>(folderFile(id), null);
    if (!value || value.botId !== botId || value.agentId !== agentId) return fail("MAIL_DRAFT_NOT_FOUND");
    return value;
  }
  async function checkOperation(value: Operation) {
    const { botId, connectionId, folderId, action, authorization } = value;
    const connection = await checked(botId, connectionId, folderId, action);
    if (value.exemptionRevision && (!value.reviewAction || value.exemptionRevision !== connection.generation ||
        !mailReviewExempt(connection, botId, value.reviewAction))) return fail("MAIL_EXEMPTION_CHANGED");
    if (authorization !== "shared:" + connection.generation &&
        (value.reviewAction || authorization !== connections.authorization(connection, botId, folderId, action))) {
      return fail("MAIL_PERMISSION_DENIED");
    }
    return connection;
  }
  function run(botId: string, agentId: string, id: string, confirm: boolean | "exempt") {
    return exclusive(id)(async () => {
      const value = await get(botId, agentId, id);
      if (value.status !== "pending") {
        if (value.status === "processing" && confirm) enqueue(id, value);
        return visible(value);
      }
      if (confirm) {
        const connection = await checkOperation(value);
        if (confirm === "exempt") {
          if (!value.reviewAction || !mailReviewExempt(connection, botId, value.reviewAction)) return visible(value);
          value.exemptionRevision = connection.generation;
        }
      }
      value.status = confirm ? "processing" : "cancelled";
      await writeJson(folderFile(id), value, { flush: true });
      if (confirm) enqueue(id, value);
      return visible(value);
    });
  }
  async function execute(botId: string, agentId: string, id: string) {
      const value = await get(botId, agentId, id);
      if (value.status !== "processing") return;
      const persist = () => writeJson(folderFile(id), value, { flush: true });
      const { folderId: folder, connectionId, action } = value;
      if (action === "trash" && value.inFlight) {
        value.status = "unknown";
        await persist();
        return visible(value);
      }
      let retries = 0;
      while (value.offset < value.targets.length) {
        const connection = await checkOperation(value).catch((error) => {
          value.errorCode = mailError(error);
          return undefined;
        });
        if (!connection) {
          if (signal.aborted) return;
          value.failed += value.count - value.offset;
          value.status = "completed";
          await persist();
          return;
        }
        const targets = value.targets.slice(value.offset, value.offset + ("imap" in connection.secret ? batchSize : 1));
        let processed = 0, skipped = 0, failed = 0;
        try {
          const begin = async () => {
            if (action === "trash") { value.inFlight = true; await persist(); }
            await checkOperation(value);
          };
          if ("imap" in connection.secret) {
            await imap(botId, connectionId, folder, action, false, async (client, validity) => {
              const ids = targets.flatMap((target) => target.kind === "imap" && target.validity === validity ? [target.uid] : []);
              if (!ids.length) { skipped = targets.length; return; }
              const found = await client.search({ uid: ids.join(","), ...(action === "markRead" && { seen: false }) }, { uid: true });
              if (!found) return fail("MAIL_CONNECTION_FAILED");
              const eligible = found.filter((uid) => ids.includes(uid));
              skipped = targets.length - eligible.length;
              if (!eligible.length) return;
              if (action === "trash") {
                const trash = (await client.list()).find(({ specialUse, flags }) => specialUse === "\\Trash" && !flags.has("\\Noselect"));
                if (!trash || trash.path === folder || !client.capabilities.has("MOVE")) return fail("MAIL_TRASH_UNAVAILABLE");
                await begin();
                if (!await client.messageMove(eligible, trash.path, { uid: true })) return fail("MAIL_MUTATION_UNKNOWN");
              } else {
                await begin();
                if (!await client.messageFlagsAdd(eligible, ["\\Seen"], { uid: true })) return fail("MAIL_MUTATION_FAILED");
              }
              processed = eligible.length;
            }, action === "markRead");
          } else {
            const token = await access(botId, connectionId, folder, action);
            const target = targets[0];
            const message = await getGraph(target, token, folder, action === "markRead");
            if (target.kind !== "graph" || !message || action === "markRead" && message.isRead) skipped = 1;
            else {
              await begin();
              await graphRequest(graphMessageUrl(folder, target.id) + (action === "trash" ? "/move" : ""), token, {
                method: action === "trash" ? "POST" : "PATCH", headers: { "Content-Type": "application/json" },
                body: JSON.stringify(action === "trash" ? { destinationId: "deleteditems" } : { isRead: true }),
              }, action === "markRead");
              processed = 1;
            }
          }
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof Error && ["MAIL_PERMISSION_DENIED", "MAIL_CONNECTION_NOT_FOUND", "MAIL_CONNECTION_CHANGED", "MAIL_EXEMPTION_CHANGED"].includes(error.message)) {
            value.errorCode = error.message;
            value.failed += value.count - value.offset;
            value.status = "completed";
            await persist();
            return visible(value);
          }
          if (error instanceof GraphError && error.status === 404) {
            skipped = targets.length;
          } else if (action === "markRead" && retries < 2 && (
            error instanceof GraphError && (error.status === 429 || error.status >= 500) ||
            error instanceof Error && ["TimeoutError", "TypeError", "MAIL_RECONNECTING"].includes(error.name === "Error" ? error.message : error.name)
          )) {
            retries++;
            const retryAfter = error instanceof GraphError ? error.retryAfter : 0;
            await delay(Math.min(30_000, Math.max(retryAfter, 1_000 * 2 ** retries)), undefined, { signal });
            continue;
          }
          if (error instanceof Error && error.message === "MAIL_TRASH_UNAVAILABLE") value.errorCode = error.message;
          const definite = error instanceof GraphError && error.status < 500 || error instanceof Error && error.message === "MAIL_MUTATION_FAILED";
          if (action === "trash" && value.inFlight && !definite) {
            if (targets[0]?.kind === "graph") {
              const target = targets[0];
              const moved = await (async () => {
                const token = await access(botId, connectionId, folder, "trash");
                const trash = z.object({ id: z.string() }).parse(await (await graphRequest(graphRoot + "/me/mailFolders/deleteditems?$select=id", token)).json());
                return !!await getGraph(target, token, trash.id);
              })().catch(() => false);
              if (moved) {
                value.processed++;
                value.offset++;
                delete value.inFlight;
                await persist();
                continue;
              }
            }
            value.status = "unknown";
            await persist();
            return visible(value);
          }
          failed = targets.length - skipped;
        }
        retries = 0;
        value.processed += processed;
        value.skipped += skipped;
        value.failed += failed;
        value.offset += targets.length;
        delete value.inFlight;
        await persist();
      }
      value.status = "completed";
      await persist();
      return visible(value);
  }
  return { search, prepareMark, prepareTrash, run,
    attachment, eventFiles,
    read: async (botId: string, token: string, agentId: string) => readMessage(botId, await reference(botId, token), "read", agentId),
    get: async (botId: string, agentId: string, id: string) => visible(await get(botId, agentId, id)),
  };
}
export function mask(address: string) { return address.slice(0, 1) + "…" + address.slice(address.lastIndexOf("@")); }
