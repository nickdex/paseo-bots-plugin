import { filename, type FilePart } from "./mail-attachments.ts";
import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from "imapflow";
import type { MailEndpoint, MailHeader } from "../shared/mail.ts";
import { bodyLimit, visibleMailText } from "./mail-content.ts";
import { mailProxy } from "./mail-proxy.ts";

export function imapClient(endpoint: MailEndpoint) {
  const client = new ImapFlow({
    host: endpoint.host, port: endpoint.port, secure: endpoint.tls === "implicit",
    proxy: mailProxy(endpoint),
    ...(endpoint.tls === "starttls" && { doSTARTTLS: true }),
    auth: { user: endpoint.user, pass: endpoint.password },
    tls: { rejectUnauthorized: true }, logger: false, connectionTimeout: 15_000,
    greetingTimeout: 15_000, socketTimeout: 120_000, maxIdleTime: 55_000,
  });
  client.on("error", () => client.close());
  return client;
}

export async function withImap<T>(endpoint: MailEndpoint, use: (client: ImapFlow) => Promise<T>) {
  const client = imapClient(endpoint);
  try {
    await client.connect();
    return await use(client);
  } finally {
    client.close();
  }
}

export function imapAuthFailed(error: unknown) {
  return typeof error === "object" && error !== null && "authenticationFailed" in error && error.authenticationFailed === true;
}

export async function imapFolders(client: ImapFlow) {
  return (await client.list()).filter(({ flags }) => !flags.has("\\Noselect") && !flags.has("\\NonExistent"))
    .map(({ path, specialUse }) => ({ id: path, name: path, inbox: specialUse === "\\Inbox" || path.toUpperCase() === "INBOX" }));
}

const isAttachment = (part: MessageStructureObject) => part.disposition?.toLowerCase() === "attachment" ||
  (part.disposition?.toLowerCase() !== "inline" && Boolean(part.dispositionParameters?.filename ?? part.parameters?.name));
function hasAttachment(part?: MessageStructureObject): boolean {
  return !!part && (isAttachment(part) || !!part.childNodes?.some(hasAttachment));
}

function textParts(part?: MessageStructureObject): MessageStructureObject[] {
  if (!part || isAttachment(part) || part.type === "message/rfc822" || part.type === "multipart/encrypted") return [];
  if (part.type === "text/plain" || part.type === "text/html") return [part];
  if (part.type === "multipart/alternative") {
    const choices = part.childNodes?.flatMap(textParts) ?? [];
    const selected = choices.find((part) => part.type === "text/plain") ?? choices.find((part) => part.type === "text/html");
    return selected ? [selected] : [];
  }
  if (part.type === "multipart/related") return textParts(part.childNodes?.[0]);
  return part.childNodes?.flatMap(textParts) ?? [];
}

export const imapHeaderFields = { envelope: true, internalDate: true, bodyStructure: true } as const;
export function imapHeader(message: FetchMessageObject): MailHeader {
  const envelope = message.envelope;
  const date = new Date(message.internalDate ?? envelope?.date ?? NaN);
  return {
    from: envelope?.from?.[0]?.address ?? "", subject: (envelope?.subject ?? "").slice(0, 998),
    receivedAt: Number.isFinite(date.getTime()) ? date.toISOString() : "",
    recipients: [...envelope?.to ?? [], ...envelope?.cc ?? []].flatMap(({ address }) => address ?? []),
    attachment: hasAttachment(message.bodyStructure),
  };
}

export async function imapBody(client: ImapFlow, message: FetchMessageObject) {
  const parts = textParts(message.bodyStructure);
  const byteLimit = bodyLimit * 4;
  let truncated = !parts.length && message.bodyStructure?.type !== undefined;
  let bodyText = "";
  let remaining = byteLimit;
  for (const part of parts) {
    if (remaining <= 0 || bodyText.length >= bodyLimit) { truncated = true; break; }
    const { content } = await client.download(String(message.uid), part.part || "1", { uid: true, maxBytes: remaining });
    if (!content) { truncated = true; continue; }
    const chunks: Buffer[] = [];
    for await (const chunk of content) {
      const buffer = Buffer.from(chunk);
      remaining -= buffer.length;
      chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    truncated ||= remaining <= 0 || raw.includes("\uFFFD");
    const text = part.type === "text/html" ? visibleMailText(raw) : raw;
    bodyText += (bodyText ? "\n" : "") + text;
  }
  return { bodyText: bodyText.slice(0, bodyLimit), truncated: truncated || bodyText.length > bodyLimit };
}

export function imapAttachments(part?: MessageStructureObject): FilePart[] {
  if (!part) return [];
  const unsupported = part.type === "message/rfc822" || part.type === "multipart/encrypted";
  if (isAttachment(part) || unsupported) {
    const encoded = ["base64", "quoted-printable"].includes(part.encoding?.toLowerCase() ?? "");
    return [{ id: part.part || "1", name: filename(part.dispositionParameters?.filename || part.parameters?.name || ""),
      type: part.type, size: encoded ? undefined : part.size, unsupported }];
  }
  return part.childNodes?.flatMap(imapAttachments) ?? [];
}
