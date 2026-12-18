import type { ImapFlow } from "imapflow";
import { matchMail, type MailHeader, type MailSnapshot, type MailTrigger } from "../shared/mail.ts";
import type { EventTasks, MailCursor, MailItem, MailSubscription } from "./event-tasks.ts";
import { imapBody, imapHeader, imapHeaderFields } from "./mail-imap.ts";
import { imapAccount, type createMailPool } from "./mail-pool.ts";
import { mailError, type MailConnections, type StoredMailConnection } from "./mail-connections.ts";
import { asMailHeader, graphBody, GraphError, graphFields, graphHeader, graphPage, graphRequest, graphRoot } from "./mail-graph.ts";

const interval = 60_000;
const overlap = 5 * 60_000;
type GraphCursor = Extract<MailCursor, { kind: "graph" }>;
type GraphPage = ReturnType<ReturnType<typeof graphPage<typeof graphHeader>>["parse"]>;
type Body = Pick<MailSnapshot, "bodyText" | "truncated">;
const unavailableBody: Body = { bodyText: "", truncated: true };
type Watch = {
  connection: StoredMailConnection; account: string; versions: Map<string, string>; idle: boolean; syncedAt?: number; signalledAt?: number; folder: string; tasks: MailSubscription[];
  client?: ImapFlow; busy: boolean; next: number; failures: number; dirty: boolean; closed?: boolean;
};

function folderUrl(folder: string) {
  return graphRoot + "/me/mailFolders/" + encodeURIComponent(folder) + "/messages";
}
function deltaUrl(folder: string) {
  return folderUrl(folder) + "/delta?" + new URLSearchParams({
    $select: graphFields, changeType: "created",
  });
}
function imapCursor(box: { uidValidity: bigint; uidNext: number }): Extract<MailCursor, { kind: "imap" }> {
  return { kind: "imap", validity: String(box.uidValidity), uid: box.uidNext - 1 };
}
const iso = (time: number) => new Date(time).toISOString();
const strippedHeader = ({ from, subject, receivedAt }: MailHeader) => ({ from, subject, receivedAt });

export function createMailSync(tasks: EventTasks, connections: MailConnections, notify: (id: string) => void, signal: AbortSignal, pool: ReturnType<typeof createMailPool>) {
  const watches = new Map<string, Watch>();
  const accountRetry = new Map<string, { next: number; failures: number }>();
  let pruneAt = 0;
  let lastMetrics = 0;
  let latency: number[] = [];
  function close(watch: Watch) {
    watch.closed = true;
    watch.client?.close();
  }
  signal.addEventListener("abort", () => {
    for (const watch of watches.values()) close(watch);
    watches.clear();
  }, { once: true });

  async function connectionFor(botId: string, trigger: MailTrigger) {
    const connection = await connections.require(botId, trigger.connectionId, "event", trigger.folder);
    if (connection.status === "reauthorize") throw new Error("MAIL_REAUTHORIZE");
    return connection;
  }
  async function validate(botId: string, trigger: MailTrigger) {
    const connection = await connectionFor(botId, trigger);
    if (!connection.folders.some(({ id }) => id === trigger.folder)) throw new Error("MAIL_FOLDER_NOT_FOUND");
    return connection;
  }
  async function baseline(botId: string, trigger: MailTrigger) {
    const connection = await validate(botId, trigger);
    if ("imap" in connection.secret) {
      return pool.use(connection.secret.imap, false, async (client) => {
        const lock = await client.getMailboxLock(trigger.folder, { readOnly: true });
        try {
          if (!client.mailbox) throw new Error("MAIL_CONNECTION_FAILED");
          return imapCursor(client.mailbox);
        } finally { lock.release(); }
      });
    }
    const since = iso(Date.now());
    const access = await connections.access(botId, connection.id);
    await graphRequest(graphRoot + "/me/mailFolders/" + encodeURIComponent(trigger.folder) + "?$select=id", access);
    return { kind: "graph", since, syncedAt: since, url: deltaUrl(trigger.folder), initial: true } satisfies MailCursor;
  }

  async function item(task: MailSubscription, key: string, target: MailItem["target"], header: MailHeader, body: () => Promise<Body>): Promise<MailItem> {
    let result = matchMail(task.trigger.filters, header);
    if (!result.matched && !result.unknown) return { key };
    const content = await body();
    if (!result.matched) result = matchMail(task.trigger.filters, header, content);
    return { key, target, snapshot: result.matched ? { ...strippedHeader(header), ...content } : undefined, unknown: result.unknown };
  }
  async function update(task: MailSubscription, cursor: MailCursor, items: MailItem[] = []) {
    if (signal.aborted) return;
    if (!await connections.require(task.botId, task.trigger.connectionId, "event", task.trigger.folder).catch(() => undefined)) return;
    const saved = await tasks.mailCommit(task, cursor, items);
    if (saved && items.some(({ snapshot }) => snapshot)) {
      const watch = [...watches.values()].find(({ tasks }) => tasks.some(({ id }) => id === task.id));
      if (watch?.signalledAt && latency.length < 500) latency.push(Date.now() - watch.signalledAt);
    }
    if (saved && (saved.mailStatus !== task.mailStatus || items.some(({ snapshot }) => snapshot))) notify(task.botId);
    return saved;
  }
  async function imap(watch: Watch, client: ImapFlow) {
    const { folder } = watch;
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      await imapBatch(watch, client);
    } finally { lock.release(); }
  }
  async function imapBatch(watch: Watch, client: ImapFlow) {
    const { folder } = watch;
    const box = client.mailbox;
    if (!box) throw new Error("MAIL_CONNECTION_FAILED");
    const baseline = imapCursor(box);
    const current: MailSubscription[] = [];
    for (const task of watch.tasks) {
      const cursor = task.mailCursor;
      if (cursor?.kind !== "imap") { await update(task, baseline); continue; }
      if (cursor.validity !== baseline.validity) {
        if (await tasks.mailStatus(task, "reset")) notify(task.botId);
      } else current.push(task);
    }
    if (!current.length) return;
    const first = Math.min(...current.map(({ mailCursor }) => mailCursor?.kind === "imap" ? mailCursor.uid + 1 : 1));
    // A UID range ending in "*" is reversible when its lower bound exceeds the
    // highest existing UID. Filter explicitly before fetching message metadata.
    const uids = await client.search({ uid: first + ":*" }, { uid: true });
    if (!uids) throw new Error("MAIL_CONNECTION_FAILED");
    const sorted = [...new Set(uids)].filter((uid) => uid >= first).sort((a, b) => a - b);
    const batch = sorted.slice(0, 30);
    if (batch.length) {
      const entries = new Map<string, MailItem[]>();
      const messages = new Map((await client.fetchAll(batch, imapHeaderFields, { uid: true })).map((message) => [message.uid, message]));
      for (const uid of batch) {
        if (watch.closed || signal.aborted) return;
        const message = messages.get(uid);
        const header = message && imapHeader(message);
        let content: Promise<Body> | undefined;
        for (const task of current) {
          if (task.mailCursor?.kind !== "imap" || task.mailCursor.uid >= uid) continue;
          const key = JSON.stringify([task.mailIdentity ?? task.trigger.connectionId, folder, baseline.validity, uid]);
          const entry = header && message ? await item(task, key, { kind: "imap", validity: baseline.validity, uid }, header, () => content ??= imapBody(client, message)) : { key };
          const values = entries.get(task.id) ?? [];
          values.push(entry);
          entries.set(task.id, values);
        }
      }
      for (const task of current) {
        if (watch.closed || signal.aborted) return;
        const values = entries.get(task.id);
        if (values?.length) await update(task, { ...baseline, uid: batch[batch.length - 1] }, values);
      }
      if (sorted.length > batch.length) watch.dirty = true;
    }
    for (const task of current) {
      if (task.mailStatus !== "listening" && await tasks.mailStatus(task, "listening")) notify(task.botId);
    }
  }

  async function graph(watch: Watch) {
    const { connection, folder } = watch;
    const access = await connections.access(undefined, connection.id);
    const pages = new Map<string, Promise<GraphPage>>();
    const bodies = new Map<string, Promise<Body>>();
    const initial = iso(Date.now());
    const cursors = watch.tasks.map(({ mailCursor }): GraphCursor =>
      mailCursor?.kind === "graph" ? mailCursor : { kind: "graph", url: deltaUrl(folder), since: initial, syncedAt: initial, initial: true });
    const common = cursors.filter((cursor) => !cursor.initial && !cursor.rebuilding && !cursor.roundStartedAt)
      .sort((a, b) => Date.parse(a.syncedAt) - Date.parse(b.syncedAt))[0];
    for (const [index, subscription] of watch.tasks.entries()) {
      if (watch.closed || signal.aborted) return;
      let cursor = cursors[index];
      if (common && !cursor.rebuilding && !cursor.roundStartedAt &&
          Date.parse(common.syncedAt) <= Date.parse(cursor.initial ? cursor.since : cursor.syncedAt)) {
        cursor = { ...cursor, url: common.url };
      }
      const roundStartedAt = cursor.roundStartedAt ?? iso(Date.now());
      let page;
      try {
        const url = cursor.url;
        let request = pages.get(url);
        if (!request) {
          request = graphRequest(url, access, undefined, true).then(async (response) => graphPage(graphHeader).parse(await response.json()));
          pages.set(url, request);
        }
        page = await request;
      } catch (error) {
        if (error instanceof GraphError && [404, 410].includes(error.status) && !cursor.rebuilding) {
          cursor = { ...cursor, url: deltaUrl(folder), rebuilding: true, gap: !cursor.initial || cursor.gap, roundStartedAt };
          await update(subscription, cursor);
          watch.dirty = true;
          continue;
        }
        throw error;
      }
      const next = page["@odata.nextLink"];
      const url = next ?? page["@odata.deltaLink"];
      if (!url) throw new Error("MAIL_GRAPH_REQUEST_FAILED");
      const entries: MailItem[] = [];
      const messages = page.value.filter((message) => !message["@removed"] && !message.isDraft);
      const keys = messages.map(({ id }) => JSON.stringify([subscription.mailIdentity ?? subscription.trigger.connectionId, id]));
      const seen = await tasks.mailKnown(subscription.id, keys);
      const cutoff = cursor.initial ? Date.parse(cursor.since) : cursor.rebuilding
        ? Math.max(Date.parse(cursor.since), Date.parse(cursor.syncedAt) - overlap) : undefined;
      for (const [index, message] of messages.entries()) {
        if (watch.closed || signal.aborted) return;
        const key = keys[index];
        if (seen.has(key)) continue;
        seen.add(key);
        if (cutoff !== undefined && !(Date.parse(message.receivedDateTime ?? "") >= cutoff)) {
          entries.push({ key });
          continue;
        }
        entries.push(await item(subscription, key, { kind: "graph", id: message.id }, asMailHeader(message), () => {
          let body = bodies.get(message.id);
          if (!body) {
            body = graphBody(access, message.id, folder, true).then((value) => value ?? unavailableBody);
            bodies.set(message.id, body);
          }
          return body;
        }));
      }
      cursor = { ...cursor, url, ...(next ? { roundStartedAt } : {
        syncedAt: roundStartedAt, roundStartedAt: undefined, initial: undefined, rebuilding: undefined,
      }) };
      await update(subscription, cursor, entries);
      if (next) watch.dirty = true;
    }
  }

  async function reconcile(watch: Watch) {
    watch.busy = true;
    watch.dirty = false;
    try {
      if ("imap" in watch.connection.secret) {
        const { imap: endpoint } = watch.connection.secret;
        if (watch.idle && !watch.client?.usable) {
          const client = await pool.idle(endpoint, () => { watch.dirty = true; watch.signalledAt ??= Date.now(); });
          if (watch.closed) { client?.close(); return; }
          watch.client = client;
        }
        if (watch.client?.usable) await imap(watch, watch.client);
        else await pool.use(endpoint, true, (client) => imap(watch, client));
      } else await graph(watch);
      watch.failures = 0;
      watch.syncedAt = Date.now();
      if (!watch.dirty) watch.signalledAt = undefined;
      watch.next = watch.syncedAt + ("imap" in watch.connection.secret && !watch.client ? 120_000 : interval) * (0.85 + Math.random() * 0.3);
      accountRetry.delete(watch.account);
      if (!watch.closed) {
        for (const id of new Set(watch.tasks.map(({ trigger }) => trigger.connectionId))) {
          const connection = await connections.hostGet(id).catch(() => undefined);
          if (connection && connection.generation === watch.versions.get(id))
            await connections.status(connection, "ready");
        }
      }
    } catch (error) {
      if (watch.closed || signal.aborted) return;
      watch.client?.close();
      watch.client = undefined;
      watch.dirty = false;
      const auth = mailError(error) === "MAIL_REAUTHORIZE";
      watch.failures = (accountRetry.get(watch.account)?.failures ?? 0) + 1;
      watch.next = Date.now() + Math.max(error instanceof GraphError ? error.retryAfter : 0,
        Math.min(interval * 5, 2_000 * 2 ** Math.min(watch.failures, 8)) * (0.85 + Math.random() * 0.3));
      if (!auth) accountRetry.set(watch.account, { next: watch.next, failures: watch.failures });
      await connections.status(watch.connection, auth ? "reauthorize" : "reconnecting");
      for (const task of watch.tasks) {
        if (await tasks.mailStatus(task, auth ? "reauthorize" : "reconnecting")) notify(task.botId);
      }
    } finally {
      watch.busy = false;
    }
  }

  async function tick() {
    if (signal.aborted) return;
    const subscriptions = await tasks.mailSubscriptions();
    const desired = new Map<string, { connection: StoredMailConnection; account: string; folder: string; tasks: MailSubscription[]; versions: Map<string, string> }>();
    const stored = new Map<string, StoredMailConnection | undefined>();
    for (const task of subscriptions.filter(({ mailStatus }) => mailStatus !== "reset")) {
      const { connectionId, folder } = task.trigger;
      if (!stored.has(connectionId)) stored.set(connectionId, await connections.hostGet(connectionId).catch(() => undefined));
      const connection = stored.get(connectionId);
      if (!connection || connection.status === "reauthorize" ||
          !connection.folders.some(({ id }) => id === folder)) {
        if (await tasks.mailStatus(task, "reauthorize")) notify(task.botId);
        continue;
      }
      const account = "imap" in connection.secret ? imapAccount(connection.secret.imap)
        : JSON.stringify(["graph", connection.secret.tenant, connection.secret.identity]);
      const key = JSON.stringify([account, folder]);
      const group = desired.get(key);
      if (group) {
        group.tasks.push(task);
        group.versions.set(connectionId, connection.generation);
      } else desired.set(key, { connection, account, folder, tasks: [task], versions: new Map([[connectionId, connection.generation]]) });
    }
    for (const [key, watch] of watches) {
      const group = desired.get(key);
      if (group && watch.versions.size === group.versions.size && [...group.versions].every(([id, generation]) => watch.versions.get(id) === generation)) continue;
      close(watch);
      watches.delete(key);
    }
    const idleAccounts = new Set<string>();
    const preferred = [...desired].sort(([a], [b]) => Number(!!watches.get(b)?.client) - Number(!!watches.get(a)?.client));
    for (const [key, group] of preferred) {
      const idle = "imap" in group.connection.secret && group.connection.folders.some(({ id, inbox }) => id === group.folder && inbox)
        && idleAccounts.size < 8 && !idleAccounts.has(group.account);
      if (idle) idleAccounts.add(group.account);
      let watch = watches.get(key);
      if (!watch) {
        watch = { ...group, idle, next: Date.now(), failures: 0, dirty: true, busy: false };
        watches.set(key, watch);
      }
      if (watch.tasks.some((task) => !group.tasks.some(({ id, revision }) => id === task.id && revision === task.revision)) ||
          group.tasks.some((task) => !watch.tasks.some(({ id, revision }) => id === task.id && revision === task.revision))) watch.dirty = true;
      if (watch.idle !== idle) watch.dirty = true;
      watch.idle = idle;
      if (!idle) { watch.client?.close(); watch.client = undefined; }
      watch.tasks = group.tasks;
      watch.connection = group.connection;

    }
    const now = Date.now();
    const active = new Set([...watches.values()].filter(({ busy }) => busy).map(({ account }) => account));
    const due = [...watches.values()].filter((watch) => !watch.busy && (watch.next <= now || watch.dirty && !watch.failures) &&
      (accountRetry.get(watch.account)?.next ?? 0) <= now)
      .sort((a, b) => (a.syncedAt ?? 0) - (b.syncedAt ?? 0));
    for (const watch of due) {
      if (active.size >= 12) break;
      if (active.has(watch.account)) continue;
      active.add(watch.account);
      void reconcile(watch).catch(() => undefined);
    }
    if (now - lastMetrics >= interval && watches.size) {
      lastMetrics = now;
      latency.sort((a, b) => a - b);
      console.info("Mail sync", { ...pool.counts(), subscriptions: subscriptions.length,
        oldestDueMs: Math.max(0, ...due.map(({ next }) => next ? now - next : 0)), reconnecting: accountRetry.size, idleEnqueueP95Ms: latency[Math.ceil(latency.length * 0.95) - 1] });
      latency = [];
    }
    if (pruneAt <= now) {
      pruneAt = Date.now() + 60 * 60_000;
      await tasks.pruneMailSnapshots();
    }
  }

  async function preview(botId: string, trigger: MailTrigger) {
    const connection = await validate(botId, trigger);
    async function row(header: MailHeader, body: () => Promise<Body>) {
      let result = matchMail(trigger.filters, header);
      if (result.unknown) result = matchMail(trigger.filters, header, await body());
      return { subject: header.subject, from: header.from, groups: result.groups, unknown: !result.matched && result.unknown };
    }
    if ("imap" in connection.secret) return pool.use(connection.secret.imap, false, async (client) => {
      const lock = await client.getMailboxLock(trigger.folder, { readOnly: true });
      try {
      const box = client.mailbox;
      if (!box) throw new Error("MAIL_CONNECTION_FAILED");
      if (!box.exists) return [];
      const messages = await client.fetchAll(Math.max(1, box.exists - 19) + ":*", imapHeaderFields);
      const rows = [];
      for (const message of messages.reverse()) rows.push(await row(imapHeader(message), () => imapBody(client, message)));
      return rows;
      } finally { lock.release(); }
    });
    const access = await connections.access(botId, connection.id);
    const url = folderUrl(trigger.folder) + "?" + new URLSearchParams({ $top: "20", $orderby: "receivedDateTime desc", $select: graphFields });
    const page = graphPage(graphHeader).parse(await (await graphRequest(url, access)).json());
    const rows = [];
    for (const message of page.value) rows.push(await row(asMailHeader(message), async () => await graphBody(access, message.id, trigger.folder) ?? unavailableBody));
    return rows;
  }
  return { tick, validate, baseline, preview, activity(id: string) {
    const active = [...watches.values()].filter(({ tasks }) => tasks.some(({ trigger }) => trigger.connectionId === id));
    if (!active.length) return {};
    return { activity: active.some(({ client }) => client?.usable) ? "idle" as const : "poll" as const,
      syncedAt: Math.max(0, ...active.map(({ syncedAt }) => syncedAt ?? 0)) || undefined };
  } };
}
