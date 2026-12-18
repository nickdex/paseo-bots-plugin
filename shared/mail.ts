import { eventAgent } from "./agent-selection.ts";
import { z } from "zod";

export const mailProvider = z.enum(["gmail", "outlook", "m365", "icloud", "custom", "qq", "163"]);
export type MailProvider = z.infer<typeof mailProvider>;
export const microsoft = (provider: MailProvider) => provider === "outlook" || provider === "m365";
export const mailPresets = {
  gmail: { imap: "imap.gmail.com", smtp: "smtp.gmail.com", port: 465, help: "https://myaccount.google.com/apppasswords" },
  icloud: { imap: "imap.mail.me.com", smtp: "smtp.mail.me.com", port: 587, help: "https://account.apple.com/" },
  qq: { imap: "imap.qq.com", smtp: "smtp.qq.com", port: 465, help: "https://mail.qq.com/" },
  "163": { imap: "imap.163.com", smtp: "smtp.163.com", port: 465, help: "https://mail.163.com/" },
};
export function providerForAddress(address: string): MailProvider | undefined {
  switch (address.trim().toLowerCase().split("@").at(-1)) {
    case "outlook.com": case "hotmail.com": case "live.com": case "msn.com": return "outlook";
    case "gmail.com": case "googlemail.com": return "gmail";
    case "icloud.com": case "me.com": case "mac.com": return "icloud";
    case "qq.com": return "qq";
    case "163.com": return "163";
  }
}

export const address = z.string().trim().toLowerCase().pipe(z.email());
export const endpoint = z.object({
  host: z.string().trim().min(1).max(253).regex(/^[a-z0-9.:-]+$/i),
  port: z.number().int().min(1).max(65535),
  tls: z.enum(["implicit", "starttls"]),
  user: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(4096),
});
export type MailEndpoint = z.infer<typeof endpoint>;
export const mailOperators = {
  from: ["equals", "notEquals", "domain", "notDomain"],
  recipients: ["equals", "notEquals", "domain", "notDomain"],
  subject: ["contains", "notContains", "equals", "startsWith"],
  body: ["contains", "notContains"],
  attachment: ["present", "absent"],
} as const;
export const mailRule = z.object({
  field: z.enum(["from", "recipients", "subject", "body", "attachment"]),
  operator: z.enum(["equals", "notEquals", "domain", "notDomain", "contains", "notContains", "startsWith", "present", "absent"]),
  value: z.string().trim().max(500).optional(),
}).refine(({ field, operator, value }) =>
  (mailOperators[field] as readonly string[]).includes(operator) && (
    field === "attachment" || !!value && (
      operator === "domain" || operator === "notDomain" ? /^(?:[\p{L}\d-]+\.)+[\p{L}\d-]+$/u.test(value)
      : field === "from" || field === "recipients" ? address.safeParse(value).success : true
    )
  ), "MAIL_INVALID_FILTER");
export const mailFilters = z.array(z.array(mailRule).min(1).max(20)).max(10);
export type MailFilters = z.infer<typeof mailFilters>;
export type MailRule = z.infer<typeof mailRule>;
export const mailAction = z.object({ connectionId: z.uuid(), recipient: address });
export const mailSendAction = mailAction.extend({
  id: z.uuid(), scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("chat") }),
    z.object({ kind: z.literal("schedule"), scheduleId: z.string().min(1).max(200) }),
  ]),
});
export type MailSendAction = z.infer<typeof mailSendAction>;
export const mailTrigger = z.object({
  source: z.literal("email"), event: z.literal("message_received"),
  connectionId: z.uuid(), folder: z.string().min(1).max(2048),
  filters: mailFilters.default([]), forward: mailAction.extend({ trustedFolder: z.literal(true) }).optional(),
});
export type MailTrigger = z.infer<typeof mailTrigger>;
export const mailFolder = z.object({ id: z.string(), name: z.string(), inbox: z.boolean().optional() });
export const mailCapability = z.enum(["event", "read", "markRead", "trash", "send"]);
export type MailCapability = z.infer<typeof mailCapability>;
export const mailGrant = z.object({
  botId: z.string().min(1), folder: z.string().min(1).max(2048), capabilities: z.array(mailCapability).max(5),
});
export type MailGrant = z.infer<typeof mailGrant>;
export const initialMailGrant = mailGrant.extend({ folder: z.string().trim().min(1).max(2048).optional() });
export const mailReviewAction = z.enum(["markRead", "bulkMarkRead", "trash", "sendChat", "sendSchedule", "sendEvent"]);
export type MailReviewAction = z.infer<typeof mailReviewAction>;
export const defaultMailExemptions: readonly MailReviewAction[] = ["markRead"];
const mailReviewExemption = z.object({ botId: z.string().min(1), actions: z.array(mailReviewAction).max(6) });
export const mailConnection = z.object({
  id: z.uuid(), address, provider: mailProvider, folders: z.array(mailFolder),
  alias: z.string().optional(), revision: z.string().optional(), writable: z.boolean().optional(),
  reviewExemptions: z.array(mailReviewExemption).optional(), mergeCandidates: z.array(z.uuid()).optional(),
  activity: z.enum(["idle", "poll"]).optional(), syncedAt: z.number().optional(),
  send: z.boolean(), status: z.enum(["ready", "reconnecting", "reauthorize"]),
});
export type MailConnection = z.infer<typeof mailConnection>;
export const mailDevice = z.object({
  id: z.uuid(), url: z.string(), code: z.string(), expiresAt: z.number(), interval: z.number(),
  actualAddress: address.optional(),
});
export type MailDevice = z.infer<typeof mailDevice>;
export const mailDraftInput = z.object({
  address: address.optional(), connectionId: z.uuid().optional(), folder: z.string().trim().min(1).max(2048).optional(),
  filters: mailFilters.default([]), prompt: z.string().trim().min(1).max(32000),
  forward: z.object({ connectionId: z.uuid().optional(), recipient: address }).optional(),
});
export const mailStatus = z.enum(["awaiting_confirmation", "queued", "submitted", "partial", "failed", "unknown", "cancelled", "invalidated"]);
export const mailRecipients = z.array(address).min(1).max(50);
export type MailStatus = z.infer<typeof mailStatus>;
export const mailDelivery = z.object({
  attachments: z.array(z.object({ name: z.string(), size: z.number(), source: z.enum(["workspace", "mail", "upload"]) })).optional(),
  operationId: z.uuid(), from: address.optional(), alias: z.string().optional(), recipients: mailRecipients,
  subject: z.string(), bodyText: z.string(), status: mailStatus, revision: z.string(), accepted: z.number().optional(),
  errorCode: z.string().optional(), suggestedSenderId: z.uuid().optional(),
});
export type MailDelivery = z.infer<typeof mailDelivery>;
export const mailPreview = z.object({ subject: z.string(), from: z.string(), groups: z.array(z.number()), unknown: z.boolean() });
export const mailChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({ action: z.literal("run_status"), agentId: z.string().min(1).max(160) }),
  z.object({ action: z.literal("snapshot"), runId: z.uuid() }),
  z.object({ action: z.literal("imap"), provider: mailProvider, address, endpoint, id: z.uuid().optional(), revision: z.string().optional() }),
  z.object({ action: z.literal("device_start"), provider: mailProvider, address, id: z.uuid().optional(), revision: z.string().optional(), send: z.boolean().optional(), write: z.boolean().optional() }),
  z.object({ action: z.literal("device_poll"), session: z.uuid(), bind: z.boolean().optional() }),
  z.object({ action: z.literal("device_cancel"), session: z.uuid() }),
  z.object({ action: z.literal("smtp"), id: z.uuid(), endpoint }),
  z.object({ action: z.literal("remove"), id: z.uuid(), revision: z.string().optional() }),
  z.object({ action: z.literal("rename"), id: z.uuid(), revision: z.string(), alias: z.string().trim().max(120) }),
  z.object({ action: z.literal("merge"), id: z.uuid(), revision: z.string(), target: z.uuid(), targetRevision: z.string() }),
  z.object({ action: z.literal("review_exemptions"), id: z.uuid(), revision: z.string(), exemption: mailReviewExemption }),
  z.object({ action: z.literal("revoke_send"), id: z.uuid() }),
  z.object({ action: z.literal("folders"), id: z.uuid() }),
  z.object({ action: z.literal("preview"), trigger: mailTrigger.omit({ forward: true }) }),
  z.object({ action: z.literal("reset"), id: z.uuid(), revision: z.number().int().positive() }),
]);
export const mailSnapshot = z.object({
  from: z.string(), subject: z.string(), receivedAt: z.string(), bodyText: z.string(), truncated: z.boolean(),
});
export const defaultMailboxIssue = z.object({
  id: z.uuid(), reason: z.enum(["disconnected", "reconnecting", "reauthorize", "send_disabled"]),
});
export const mailResponse = z.object({
  defaultMailboxIssue: defaultMailboxIssue.optional(),
  connections: z.array(mailConnection).optional(), connection: mailConnection.optional(),
  device: mailDevice.optional(), microsoftConfigured: z.boolean().optional(),
  bots: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  usage: z.array(z.object({ connectionId: z.uuid(), botId: z.string(), name: z.string() })).optional(),
  matches: z.array(mailPreview).optional(), statuses: z.array(mailStatus).optional(), snapshot: mailSnapshot.optional(),
});
export type MailChange = z.infer<typeof mailChange>;

export type MailSnapshot = z.infer<typeof mailSnapshot>;
export type MailHeader = Omit<MailSnapshot, "bodyText" | "truncated"> & { recipients: string[]; attachment: boolean };
const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();

export function matchMail(filters: MailFilters, message: MailHeader, body?: Pick<MailSnapshot, "bodyText" | "truncated">) {
  const groups: number[] = [];
  let unknown = false;
  for (const [index, group] of filters.entries()) {
    const matches = group.map(({ field, operator, value }) => {
      const expected = normalize(value ?? "");
      if (field === "attachment") return message.attachment === (operator === "present");
      if (field === "from" || field === "recipients") {
        const addresses = field === "from" ? [message.from].filter(Boolean) : message.recipients;
        const domain = operator === "domain" || operator === "notDomain";
        const found = addresses.some((address) => normalize(domain ? address.split("@").at(-1)! : address) === expected);
        return operator === "notEquals" || operator === "notDomain" ? !found : found;
      }
      if (field === "body" && !body) return undefined;
      const text = normalize(field === "subject" ? message.subject : body!.bodyText);
      if (operator === "equals") return text === expected;
      if (operator === "startsWith") return text.startsWith(expected);
      const found = text.includes(expected);
      if (!found && field === "body" && body!.truncated) return undefined;
      return operator === "notContains" ? !found : found;
    });
    if (matches.includes(false)) continue;
    if (matches.includes(undefined)) unknown = true;
    else groups.push(index + 1);
  }
  return { matched: !filters.length || !!groups.length, groups, unknown };
}

export const mailboxManage = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({ action: z.literal("connect"), address: address.optional(), grant: initialMailGrant.partial().optional() }),
  z.object({ action: z.literal("rename"), connectionId: z.uuid().optional(), alias: z.string().trim().max(120).optional() }),
  z.object({ action: z.literal("reconnect"), connectionId: z.uuid().optional() }),
  z.object({ action: z.literal("remove"), connectionId: z.uuid().optional() }),
  z.object({ action: z.literal("grant"), connectionId: z.uuid().optional(), grant: mailGrant.partial().optional() }),
]);
export type MailboxManage = Exclude<z.infer<typeof mailboxManage>, { action: "list" }>;
export const mailboxSearch = z.strictObject({
  connectionId: z.uuid().optional(), folder: z.string().max(2048).optional(),
  from: address.optional(), subject: z.string().trim().min(1).max(250).optional(),
  since: z.iso.datetime().optional(), before: z.iso.datetime().optional(), cursor: z.string().max(16000).optional(),
});
export const mailboxReference = z.string().min(1).max(16000);
export const mailboxMarkRead = z.union([
  z.strictObject({ references: z.array(mailboxReference).min(1).max(100) }),
  z.strictObject({ connectionId: z.uuid().optional(), folder: z.string().max(2048).optional() }),
]);
export const mailboxReview = z.object({
  action: z.enum(["markRead", "trash"]), status: z.enum(["pending", "processing", "completed", "cancelled", "unknown"]),
  alias: z.string().optional(), address, folder: z.string(), count: z.number(), message: mailSnapshot.omit({ bodyText: true, truncated: true }).optional(),
  processed: z.number(), skipped: z.number(), failed: z.number(), errorCode: z.string().optional(),
});
export const mailboxManagementReview = z.object({
  request: mailboxManage, status: z.enum(["pending", "completed", "cancelled"]),
  connections: z.array(mailConnection), bots: z.array(z.object({ id: z.string(), name: z.string() })),
  usage: z.array(z.object({ connectionId: z.uuid(), botId: z.string(), name: z.string() })),
  microsoftConfigured: z.boolean(),
});

export const HOST_MAIL_SCOPE = "host-mailbox";
export const MAIL_CARD_KIND = "bot-mail-card";
export const mailCard = z.discriminatedUnion("kind", [
  z.object({ id: z.uuid(), kind: z.literal("connect"), address: address.optional() }),
  z.object({ botId: z.string(), id: z.uuid(), kind: z.literal("event-active"), line: z.string() }),
  z.object({ botId: z.string(), id: z.uuid(), kind: z.enum(["event", "send", "manage", "operate"]) }),
]);
export const mailDraft = mailDraftInput.extend({
  agent: eventAgent.optional(),
  taskId: z.uuid().optional(), activeLabel: z.string().optional(), activationPublished: z.boolean().optional(), cancelled: z.boolean().optional(),
});
export const mailDraftChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({ action: z.literal("cancel") }),
  z.object({ action: z.literal("confirm_event"), trigger: mailTrigger,
    agent: eventAgent }),
  z.object({ action: z.literal("select_sender"), connectionId: z.uuid(), revision: z.string(), sendIfExempt: z.boolean().optional() }),
  z.object({ action: z.literal("confirm_send"), revision: z.string() }),
  z.object({ action: z.literal("confirm_operation") }),
  z.object({ action: z.literal("confirm_management"), change: mailChange }),
]);
export const mailDraftResponse = z.object({ draft: mailDraft.optional(), delivery: mailDelivery.optional(), senders: z.array(mailConnection).optional(), exemptSenderIds: z.array(z.uuid()).optional(), operation: mailboxReview.optional(), management: mailboxManagementReview.optional(), mail: mailResponse.optional() });
export type MailDraft = z.infer<typeof mailDraft>;
