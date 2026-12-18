import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { digest, MiB, type MailFile } from "./mail-attachments.ts";
import { join } from "node:path";
import { mailRecipients, type MailDelivery, type MailSendAction, type MailSnapshot, type MailReviewAction } from "../shared/mail.ts";
import { GraphError, graphRequest, graphRoot } from "./mail-graph.ts";
import { canSendMail, mailReviewExempt, type MailConnections, mailError, mailTransport } from "./mail-connections.ts";
import { createJsonStore } from "./json-file.ts";
import { createKeyedSerialQueue, createSerialQueue } from "./serial-queue.ts";

export type SendScope =
  | { kind: "event"; agentId: string; taskId: string; mailboxId: string; folder: string }
  | { kind: "schedule"; agentId: string; scheduleId: string; runId: string }
  | { kind: "chat"; agentId: string };
type Delivery = Omit<MailDelivery, "status" | "recipients" | "revision"> & {
  status: MailDelivery["status"] | "sending"; botId: string; scope: SendScope;
  reviewAgentId?: string; defaultMailboxId?: string | null; defaultMailboxRevision?: string; connectionId?: string; generation?: string; sendGrants?: string[];
  files?: (Omit<MailFile, "content"> & { size: number; hash: string })[];
  expiresAt?: number;
  key?: string; retryAt?: number; attempts?: number; cardPublished?: boolean; exemptionRevision?: string;
  recipient?: string; recipients?: string[]; revision?: string; confirmedRevision?: string;
};
type State = { actions: Record<string, MailSendAction[]>; deliveries: Delivery[] };
export type SendDraft = { subject: string; bodyText: string } | { note?: string };
type SendProposal = {
  attachments?: MailFile[];
  recipients: string[]; reviewAgentId: string; defaultMailboxId?: string | null; defaultMailboxRevision?: string; suggestedSenderId?: string;
};
function visible({ files, operationId, from, alias, recipient, recipients, subject, bodyText, status, errorCode, revision, accepted, suggestedSenderId }: Delivery): MailDelivery {
  return { attachments: files?.map(({ name, size, source }) => ({ name, size, source })), operationId, from, alias, recipients: recipients ?? [recipient!], subject, bodyText,
    status: status === "sending" ? "queued" : errorCode === "MAIL_DRAFT_CANCELLED" ? "cancelled" : status, errorCode, revision: revision ?? "", accepted, suggestedSenderId };
}
function deliveryResult(delivery: MailDelivery) {
  const { operationId, status, errorCode } = delivery;
  return { operationId, status, errorCode };
}
function compose(draft: SendDraft, snapshot?: MailSnapshot) {
  if (snapshot) {
    if ("subject" in draft) throw new Error("MAIL_SEND_INVALID_DRAFT");
    return {
      subject: ("Fwd: " + snapshot.subject).replace(/[\r\n]/g, " ").slice(0, 998),
      bodyText: [draft.note, ["---------- Forwarded message ----------", "From: " + snapshot.from,
        "Received: " + snapshot.receivedAt, "Subject: " + snapshot.subject].join("\n"), snapshot.bodyText,
        ...(snapshot.truncated ? ["[Original message truncated]"] : [])].filter(Boolean).join("\n\n"),
    };
  }
  if (!("subject" in draft)) throw new Error("MAIL_SEND_INVALID_DRAFT");
  return { subject: draft.subject.replace(/[\r\n]/g, " "), bodyText: draft.bodyText };
}

type DefaultSnapshot = Pick<Delivery, "botId" | "defaultMailboxId" | "defaultMailboxRevision">;
const defaultChangedCode = "MAIL_DEFAULT_CHANGED";

export function createMailSend(root: string, connections: MailConnections,
  active: (value: Pick<Delivery, "botId" | "scope" | "reviewAgentId">) => Promise<boolean>, signal: AbortSignal,
  defaultChanged: (value: DefaultSnapshot) => Promise<boolean> = async () => false) {
  const file = join(root, "mail", "delivery.json");
  const directory = join(root, "mail", "outbox");
  const copyPath = (value: Delivery) => join(directory, value.operationId);
  const expired = (value: Delivery) => value.expiresAt !== undefined && value.expiresAt <= Date.now();
  async function discard(value: Delivery) {
    if (value.files) await rm(copyPath(value), { force: true }).catch(() => undefined);
  }
  async function invalidate(value: Delivery, code = defaultChangedCode) {
    value.status = "invalidated";
    value.errorCode = expired(value) ? "MAIL_ATTACHMENT_EXPIRED" : code;
    await discard(value);
    return visible(value);
  }
  async function invalid(value: Delivery) {
    return expired(value) || await defaultChanged(value);
  }
  function checkSize(value: Delivery, smtp: boolean) {
    const files = value.files ?? [];
    if (files.length > 10 || files.reduce((sum, file) => sum + file.size, 0) > (smtp ? 18 : 2) * MiB)
      throw new Error(smtp ? "MAIL_ATTACHMENT_LIMIT" : "MAIL_ATTACHMENT_GRAPH_LIMIT");
  }
  async function copies(value: Delivery) {
    if (!value.files) return;
    if (expired(value)) throw new Error("MAIL_ATTACHMENT_EXPIRED");
    const bytes = await readFile(copyPath(value)).catch(() => { throw new Error("MAIL_ATTACHMENT_INCOMPLETE"); });
    let offset = 0;
    const attachments = [];
    for (const { name, size, hash, origin } of value.files) {
      if (origin) {
        const source = await connections.require(value.botId, origin.connectionId, origin.capability, origin.folder);
        if (source.status !== "ready" || source.generation !== origin.generation) throw new Error("MAIL_CONNECTION_CHANGED");
      }
      const content = bytes.subarray(offset, offset + size);
      if (content.length !== size || digest(content) !== hash) throw new Error("MAIL_ATTACHMENT_INCOMPLETE");
      attachments.push({ filename: name, content });
      offset += size;
    }
    if (offset !== bytes.length) throw new Error("MAIL_ATTACHMENT_INCOMPLETE");
    return attachments;
  }
  const process = createSerialQueue();
  const publish = createKeyedSerialQueue<string>();
  const { read, mutate } = createJsonStore<State>(file, () => ({ actions: {}, deliveries: [] }));
  const reviewAction = ({ chat: "sendChat", schedule: "sendSchedule", event: "sendEvent" } as const) satisfies Record<SendScope["kind"], MailReviewAction>;
  async function account(botId: string, id: string) {
    const connection = await connections.require(botId, id, "send");
    if (!canSendMail(connection) || connection.aliases?.some((alias) => alias.id === id)) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
    return connection;
  }
  async function bind(value: Delivery, id: string) {
    const connection = await account(value.botId, id);
    checkSize(value, "imap" in connection.secret);
    Object.assign(value, {
      connectionId: id, generation: connection.sendGeneration, from: connection.address, alias: connection.alias,
      revision: randomUUID(),
    });
    return connection;
  }
  function queueIfExempt(value: Delivery, connection: Awaited<ReturnType<typeof account>>) {
    if (value.files || !mailReviewExempt(connection, value.botId, reviewAction[value.scope.kind])) return;
    value.exemptionRevision = connection.generation;
    value.confirmedRevision = value.revision;
    value.status = "queued";
  }
  async function allowed(value: Delivery) {
    if (await defaultChanged(value)) throw new Error(defaultChangedCode);
    if (!value.connectionId || !value.revision || !await active(value)) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
    const connection = await account(value.botId, value.connectionId);
    if (connection.sendGeneration !== value.generation || connection.address !== value.from) {
      throw new Error("MAIL_SEND_NOT_AUTHORIZED");
    }
    if (await defaultChanged(value)) throw new Error(defaultChangedCode);
    if (value.files && value.exemptionRevision) throw new Error("MAIL_SEND_REVIEW_REQUIRED");
    if (value.exemptionRevision && (connection.generation !== value.exemptionRevision ||
        !mailReviewExempt(connection, value.botId, reviewAction[value.scope.kind]))) throw new Error("MAIL_EXEMPTION_CHANGED");
    return connection;
  }
  const recovered = mutate(async (state) => {
    let changed = false;
    for (const entry of state.deliveries) {
      if (entry.status === "sending" || entry.status === "queued" && !entry.confirmedRevision && entry.attempts) {
        entry.status = "unknown";
        entry.errorCode = "MAIL_SEND_RESULT_UNKNOWN";
      } else if (!entry.revision && (entry.status === "awaiting_confirmation" || entry.status === "queued")) {
        entry.status = "failed";
        entry.errorCode = "MAIL_SEND_REVIEW_REQUIRED";
      } else continue;
      changed = true;
    }
    const pending = new Set(state.deliveries.filter(item => item.files &&
      (item.status === "awaiting_confirmation" || item.status === "queued")).map(item => item.operationId));
    const stored = await readdir(directory).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    for (const id of stored) {
      if (!pending.has(id) && /^[a-f0-9-]{36}$/.test(id)) await rm(join(directory, id), { force: true }).catch(() => undefined);
    }
    return changed || undefined;
  });

  async function submit(value: Delivery) {
    let status: MailDelivery["status"] = "failed";
    let errorCode: string | undefined;
    let retryAt: number | undefined;
    let began = false;
    let accepted: number | undefined;
    try {
      if (!value.revision || value.confirmedRevision !== value.revision || !value.recipients) {
        throw new Error("MAIL_SEND_REVIEW_REQUIRED");
      }
      const recipients = value.recipients;
      const connection = await allowed(value);
      if (signal.aborted) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
      if ("imap" in connection.secret) {
        if (!connection.secret.smtp) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
        const attachments = await copies(value);
        const transport = mailTransport(connection.secret.smtp);
        try {
          began = true;
          const result = await transport.sendMail({
            from: connection.address, to: recipients, subject: value.subject, text: value.bodyText, attachments,
            envelope: { from: connection.address, to: recipients },
            messageId: "<" + value.operationId + "@paseo.local>",
          });
          accepted = result.accepted?.length ?? 0;
          if (!accepted) throw new Error("MAIL_SEND_REJECTED");
        } finally {
          transport.close();
        }
      } else {
        const access = await connections.access(value.botId, connection.id, true);
        await allowed(value);
        const attachments = await copies(value);
        if (signal.aborted) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
        began = true;
        await graphRequest(graphRoot + "/me/sendMail", access, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: { subject: value.subject, body: { contentType: "Text", content: value.bodyText },
            attachments: attachments?.map(({ filename, content }) => ({
              "@odata.type": "#microsoft.graph.fileAttachment", name: filename, contentBytes: content.toString("base64"),
            })),
            toRecipients: recipients.map((address) => ({ emailAddress: { address } })) } }),
        });
      }
      status = accepted !== undefined && accepted < recipients.length ? "partial" : "submitted";
      if (status === "partial") errorCode = "MAIL_SEND_PARTIAL";
    } catch (error) {
      const responseCode = (error as { responseCode?: number } | null)?.responseCode;
      const graphStatus = error instanceof GraphError ? error.status : undefined;
      const definite = (responseCode && responseCode >= 400 && responseCode < 600) || (graphStatus && graphStatus >= 400 && graphStatus < 500);
      const command = (error as { command?: string } | null)?.command;
      const beforeData = typeof command === "string" && /^(CONN|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)\b/.test(command);
      const attempts = value.attempts ?? 1;
      if (!began && mailError(error) === "MAIL_EXEMPTION_CHANGED") {
        status = "awaiting_confirmation";
        errorCode = "MAIL_EXEMPTION_CHANGED";
      } else if (!began && mailError(error) === defaultChangedCode) {
        status = "invalidated";
        errorCode = defaultChangedCode;
      } else if (attempts < 3 && (graphStatus === 429 || (responseCode && responseCode >= 400 && responseCode < 500))) {
        status = "queued";
        retryAt = Date.now() + Math.max(2_000 * 2 ** attempts, error instanceof GraphError ? error.retryAfter : 0);
      } else if (began && !definite && !beforeData && mailError(error) !== "MAIL_SEND_REJECTED") {
        status = "unknown";
        errorCode = "MAIL_SEND_RESULT_UNKNOWN";
      } else errorCode = !began || mailError(error) === "MAIL_REAUTHORIZE" ? mailError(error) : "MAIL_SEND_REJECTED";
    }
    await mutate((state) => {
      const entry = state.deliveries.find(({ operationId }) => operationId === value.operationId);
      if (!entry || entry.status !== "sending") return;
      Object.assign(entry, { status, errorCode, retryAt, accepted });
      if (status === "awaiting_confirmation") {
        delete entry.confirmedRevision;
        delete entry.exemptionRevision;
      }
      return true;
    });
    if (status !== "queued" && status !== "awaiting_confirmation") await discard(value);
  }

  async function tick() {
    await recovered;
    return process(async () => {
      const deliveries = (await read()).deliveries;
      for (const value of deliveries) {
        if (value.status === "awaiting_confirmation" && value.files && expired(value)) await preview(value);
      }
      const pending = deliveries.filter(({ status, retryAt }) => status === "queued" && (!retryAt || retryAt <= Date.now()));
      for (const item of pending) {
        if (signal.aborted) return;
        const operation = await mutate((state) => {
          const entry = state.deliveries.find(({ operationId }) => item.operationId === operationId);
          if (entry?.status !== "queued") return;
          entry.status = "sending";
          entry.attempts = (entry.attempts ?? 0) + 1;
          return entry;
        });
        if (operation) await submit(operation);
      }
    });
  }

  async function preview(value: Delivery) {
    if (value.status !== "awaiting_confirmation" || !await invalid(value)) return visible(value);
    const result = await mutate(async (state) => {
      const entry = state.deliveries.find(item => item.operationId === value.operationId)!;
      return entry.status === "awaiting_confirmation" ? invalidate(entry) : visible(entry);
    });
    return result!;
  }

  function find(state: State, botId: string, agentId: string, id: string) {
    const value = state.deliveries.find((item) => item.operationId === id && item.botId === botId &&
      (item.reviewAgentId ?? (item.scope.kind === "chat" ? item.scope.agentId : undefined)) === agentId);
    if (!value) throw new Error("MAIL_DRAFT_NOT_FOUND");
    return value;
  }

  return {
    tick,
    async unpublished(botId: string, chatId: string) {
      await recovered;
      return (await read()).deliveries.filter((item) => item.botId === botId && item.reviewAgentId === chatId &&
        !item.cardPublished && !!item.revision).map(({ operationId }) => operationId);
    },
    publish(botId: string, chatId: string, id: string, append: () => Promise<void>) {
      return publish(id)(async () => {
        const value = find(await read(), botId, chatId, id);
        if (value.cardPublished) return;
        await append();
        await mutate((state) => {
          find(state, botId, chatId, id).cardPublished = true;
          return true;
        });
      });
    },
    legacyActions: async (botId: string) => (await read()).actions?.[botId] ?? [],
    async prepare(botId: string, scope: SendScope, proposal: SendProposal, draft: SendDraft, snapshot?: MailSnapshot) {
      await recovered;
      const { reviewAgentId, defaultMailboxId, defaultMailboxRevision, suggestedSenderId } = proposal;
      const parsed = mailRecipients.safeParse(proposal.recipients);
      if (!parsed.success) throw new Error("MAIL_SEND_RECIPIENT_REQUIRED");
      const recipients = [...new Set(parsed.data)];
      const body = compose(draft, snapshot);
      const files = proposal.attachments?.length ? proposal.attachments.map(({ content, ...info }) =>
        ({ ...info, size: content.length, hash: digest(content) })) : undefined;
      const key = scope.kind === "chat" ? undefined : createHash("sha256").update(JSON.stringify([
        botId, scope, reviewAgentId, defaultMailboxId ?? null, recipients, body, ...(files ? [files] : []),
        ...(defaultMailboxRevision || suggestedSenderId ? [defaultMailboxRevision, suggestedSenderId] : []),
      ])).digest("hex");
      let staged: Delivery | undefined;
      const delivery = await mutate(async (state) => {
        const existing = key && state.deliveries.find((item) => item.key === key);
        if (existing) return visible(existing);
        const value: Delivery = {
          ...body, files, expiresAt: files && Date.now() + 7 * 86_400_000, recipients, reviewAgentId, defaultMailboxId, defaultMailboxRevision, suggestedSenderId,
          operationId: randomUUID(), botId, scope, key,
          status: "awaiting_confirmation", revision: randomUUID(),
        };
        if (defaultMailboxId) {
          try { queueIfExempt(value, await bind(value, defaultMailboxId)); }
          catch (error) {
            if (mailError(error).startsWith("MAIL_ATTACHMENT_")) throw error;
            throw new Error("MAIL_DEFAULT_UNAVAILABLE");
          }
        }
        if (await defaultChanged(value)) throw new Error(defaultChangedCode);
        if (!await active(value)) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
        if (files) {
          checkSize(value, true);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          staged = value;
          await writeFile(copyPath(value), Buffer.concat(proposal.attachments!.map(file => file.content)), { mode: 0o600, flag: "wx", flush: true });
        }
        state.deliveries.push(value);
        return visible(value);
      }).catch(async error => {
        if (staged) await discard(staged);
        throw error;
      });
      return { ...deliveryResult(delivery!), needsSender: !delivery!.from };
    },
    async get(botId: string, agentId: string, id: string) {
      await recovered;
      return preview(find(await read(), botId, agentId, id));
    },
    async exemptSenders(botId: string, agentId: string, id: string, senders: string[]) {
      const value = find(await read(), botId, agentId, id);
      if (value.files) return [];
      const available = await Promise.all(senders.map(async (connectionId) => {
        const connection = await account(botId, connectionId).catch(() => undefined);
        return connection && mailReviewExempt(connection, botId, reviewAction[value.scope.kind]) ? connectionId : undefined;
      }));
      return available.filter((connectionId) => connectionId !== undefined);
    },
    async select(botId: string, agentId: string, id: string, connectionId: string, revision: string, sendIfExempt?: boolean) {
      await recovered;
      return mutate(async (state) => {
        const value = find(state, botId, agentId, id);
        if (value.status !== "awaiting_confirmation") return visible(value);
        if (await invalid(value)) return invalidate(value);
        if (value.connectionId || value.revision !== revision) throw new Error("MAIL_SEND_REVIEW_REQUIRED");
        // A selection changes the reviewed snapshot and requires a new confirmation.
        const selected = { ...value, suggestedSenderId: undefined };
        try {
          const connection = await bind(selected, connectionId);
          if (sendIfExempt) queueIfExempt(selected, connection);
        }
        catch (error) {
          if (await invalid(value)) return invalidate(value);
          throw error;
        }
        if (!await active(value)) throw new Error("MAIL_SEND_NOT_AUTHORIZED");
        if (await invalid(value)) return invalidate(value);
        Object.assign(value, selected);
        return visible(value);
      });
    },
    async resolve(botId: string, agentId: string, id: string, confirm: boolean, revision?: string) {
      await recovered;
      return mutate(async (state) => {
        const value = find(state, botId, agentId, id);
        if (value.status !== "awaiting_confirmation") return visible(value);
        if (await invalid(value)) return invalidate(value);
        if (confirm) {
          if (value.revision !== revision || !value.connectionId) throw new Error("MAIL_SEND_REVIEW_REQUIRED");
          try { await allowed(value); await copies(value); }
          catch (error) {
            const code = mailError(error);
            if (code === defaultChangedCode || await invalid(value)) return invalidate(value);
            if (value.files && ["MAIL_ATTACHMENT_INCOMPLETE", "MAIL_CONNECTION_CHANGED", "MAIL_CONNECTION_NOT_FOUND",
              "MAIL_FOLDER_NOT_FOUND", "MAIL_SEND_NOT_AUTHORIZED"].includes(code)) return invalidate(value, code);
            throw error;
          }
          value.confirmedRevision = value.revision;
        }
        value.status = confirm ? "queued" : "cancelled";
        if (!confirm) { value.errorCode = "MAIL_DRAFT_CANCELLED"; await discard(value); }
        return visible(value);
      });
    },
    async result(botId: string, agentId: string) {
      await recovered;
      const entries = (await read()).deliveries.filter((item) => item.botId === botId && item.scope.agentId === agentId);
      return (await Promise.all(entries.map(preview))).map(deliveryResult);
    },
  };
}
