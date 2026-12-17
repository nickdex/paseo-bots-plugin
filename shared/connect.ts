import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { minutesLanguage } from "./minutes-language.ts";
import { obsidianConnectionIssue } from "./obsidian.ts";

export const feishuScopePolicyMessage = "The requested scope is blocked by data security policy. Please check your data security settings. Access denied due to platform policy. If you have questions, contact customer support for help.";

export const connectApps = {
  minutes: { provider: "minutes", name: "Minutes", icon: "minutes", description: "connectMinutesDescription" },
  composio: {
    provider: "composio", name: "Composio", icon: "composio", description: "connectComposioDescription",
  },
  obsidian: {
    provider: "obsidian", name: "Obsidian", icon: "obsidian", description: "connectObsidianDescription",
    readTools: ["search_obsidian_notes", "read_obsidian_note"],
  },
  notion: {
    provider: "remote-mcp", name: "Notion", icon: "notion", description: "connectNotionDescription",
    endpoint: "https://mcp.notion.com/mcp",
    oauth: { origins: ["https://mcp.notion.com"], scopes: ["default"] },
    identityTool: "notion-get-self",
  },
  "feishu-docs": {
    provider: "lark-cli", name: "Feishu Docs", icon: "feishu-docs", description: "connectFeishuDescription",
    installUrl: "https://github.com/larksuite/cli/blob/main/README.zh.md#安装与快速开始",
    readTools: ["search_feishu_documents", "read_feishu_document"],
  },
  "apple-apps": {
    provider: "apple-apps", name: "Apple apps", icon: "apple-apps", description: "connectAppleDescription",
    readTools: [
      "list-emails", "read-email", "search-emails", "list-folders", "list-calendars", "list-events",
      "list-contacts", "search-contacts", "read-contact", "list-contact-accounts", "list-contact-groups",
      "list-reminder-lists", "list-reminders", "search-reminders", "list-note-folders", "list-notes", "read-note",
      "search-notes", "list-chats", "read-messages", "list-safari-tabs", "get-current-safari-url",
    ],
  },
} as const satisfies Record<string, {
  name: string; icon: string; description: string; readTools?: readonly string[];
} & ({ provider: "remote-mcp"; endpoint: string; identityTool?: string; oauth: { origins: readonly string[]; scopes: readonly string[] } } |
  { provider: "lark-cli"; installUrl: string } | { provider: "apple-apps" | "obsidian" | "composio" | "minutes" })>;

export const connectAppIds = Object.keys(connectApps).filter((id): id is keyof typeof connectApps => Object.hasOwn(connectApps, id));
export const connectApp = z.enum(connectAppIds);
export type ConnectApp = z.infer<typeof connectApp>;
export type ConnectDefinition = (typeof connectApps)[ConnectApp];
export const connectLocale = z.enum(["en", "zh"]);
export type ConnectLocale = z.infer<typeof connectLocale>;

const waiting = z.object({ kind: z.literal("waiting"), url: z.url(), saved: z.boolean().optional() });
export const connectSettingsApps = connectAppIds.filter((id) => id !== "notion");
export const currentConnectApp = (id: ConnectApp) => id === "notion" ? "composio" : id;

const errors = ["timed_out", "reauthorize", "cancelled", "failed", "permission", "proxy_failed"] as const;
export const connectState = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["connect", "install_required", "platform_unsupported", "starting", ...errors]), saved: z.boolean().optional(),
    providerMessage: z.literal(feishuScopePolicyMessage).optional() }),
  waiting,
  z.object({ kind: z.literal("connected"), account: z.string(), revision: z.uuid(), vaults: z.array(z.string()).optional(),
    identity: z.enum(["user", "bot"]).optional(), minutesLanguage: minutesLanguage.optional(), manageUrl: z.url().optional(), providerMessage: z.literal(feishuScopePolicyMessage).optional() }),
]);
export type ConnectState = z.infer<typeof connectState>;
export const connectCardKind = "bot-connect-app";
export const connectCard = z.object({ id: z.uuid(), app: connectApp, permission: z.literal(true).optional() });
export const connectReference = connectCard.pick({ id: true, app: true }).extend({ agentId: z.string().min(1) });

export const connectedApp = z.object({ slug: z.string(), name: z.string() });
export type ConnectedApp = z.infer<typeof connectedApp>;

export const connectRpc = defineRpc({
  name: "connect-apps",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("list") }),
    z.object({ action: z.literal("minutes-language"), app: z.literal("minutes"), language: minutesLanguage }),
    z.object({ action: z.literal("composio-apps"), revision: z.uuid() }),
    z.object({ action: z.enum(["status", "cancel", "disconnect", "recheck"]), app: connectApp }),
    z.object({ action: z.literal("begin"), app: connectApp, locale: connectLocale }),
    z.strictObject({ action: z.literal("connect-obsidian"), vaults: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).optional(),
      revision: z.uuid().optional(), card: connectReference.optional() }),
    z.strictObject({ action: z.literal("disconnect-obsidian"), revision: z.uuid(), vault: z.string().min(1) }),
    z.object({ action: z.literal("continue"), card: connectReference, revision: z.uuid(), locale: connectLocale }),
  ]),
  output: z.object({
    states: z.partialRecord(connectApp, connectState).optional(), state: connectState.optional(),
    resumed: z.boolean().optional(), error: z.enum(["CONNECT_UNAVAILABLE", "CONNECT_BUSY", "CONNECT_PROXY_FAILED"]).optional(),
    apps: z.array(connectedApp).optional(),
    vaults: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    obsidianIssue: obsidianConnectionIssue.optional(),
  }),
});
