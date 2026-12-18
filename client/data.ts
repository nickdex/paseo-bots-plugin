import { parseAvatar } from "../shared/avatar";
import { useRpc, useSubscription, useTranslation, type PluginClientContext, type PluginHostSummary } from "@getpaseo/plugin/client";
import { QueryClient, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { TurboModuleRegistry, type TurboModule } from "react-native";
import { z } from "zod";
import { profileSchema, type TeamResult } from "../shared/teams";
import { assistantChanges, assistantRpc, type ChangeTarget } from "../shared/bots";
import { messages } from "./strings";
import { createSidebarOrder } from "./sidebar-order";

const listKey = ["assistants", "list"];
const changeKey = ["assistants", "change"];
const listStorageKey = "personal-assistants:list:v1";
const orderStorageKey = "personal-assistants:sidebar-order:v1";
const teamStorageKey = (hostId: string) => "personal-assistants:teams:v1:" + hostId;
const archivedAt = z.string().min(1).nullable().transform(value => value ?? undefined);
const listSnapshot = assistantRpc.output.pick({ registeredHostIds: true }).required().extend({
  bots: assistantRpc.output.shape.bot.unwrap().extend({ archivedAt }).array(),
});
const teamSnapshot = profileSchema.pick({ name: true, members: true }).extend({
  id: z.uuid(), agentId: z.string().optional(), archivedAt,
}).array();
const storage = globalThis as typeof globalThis & {
  localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
};
type ChangeInput = z.input<typeof assistantRpc.input>;
type Invoke = (input: ChangeInput) => Promise<z.output<typeof assistantRpc.output>>;
const runtimeKey = Symbol.for("personal-assistants.client.v1");
const orderRuntimeKey = Symbol.for("personal-assistants.sidebar-order.v1");
const app = globalThis as typeof globalThis & {
  [orderRuntimeKey]?: ReturnType<typeof createSidebarOrder>; [runtimeKey]?: {
  sources: Map<string, Invoke>;
  cache: QueryClient;
} };
// Paseo evaluates a separate bundle for each host in the same app. Share the list
// and the host-bound RPC callbacks when Paseo switches sidebar contributions.
const { sources, cache: sharedCache } = app[runtimeKey] ??= { sources: new Map<string, Invoke>(), cache: createAssistantCache() };

interface NativeOrderStorage extends TurboModule {
  multiGet(keys: string[], callback: (errors?: unknown[], values?: [string, string | null][]) => void): void;
  multiSet(values: [string, string][], callback: (errors?: unknown[]) => void): void;
}

// Native Paseo bundles AsyncStorage. Use its registered module without adding a second copy.
const nativeOrderStorage = () => TurboModuleRegistry?.get<NativeOrderStorage>("RNCAsyncStorage");
export const sidebarOrder = app[orderRuntimeKey] ??= createSidebarOrder({
  async exclusive(work) {
    const locks = storage.localStorage && globalThis.navigator?.locks;
    return locks ? locks.request(orderStorageKey, work) : work();
  },
  read: () => readSidebarValue(orderStorageKey),
  write: value => writeSidebarValue(orderStorageKey, value),
});

export async function readSidebarValue(key: string) {
  if (storage.localStorage) return storage.localStorage.getItem(key);
  const native = nativeOrderStorage();
  if (!native) return null;
  return new Promise<string | null>((resolve, reject) => native.multiGet([key], (errors, values) => {
    if (errors?.length) reject(new Error("OPERATION_FAILED"));
    else resolve(values?.[0]?.[1] ?? null);
  }));
}

export async function writeSidebarValue(key: string, value: string) {
  if (storage.localStorage) {
    storage.localStorage.setItem(key, value);
    return;
  }
  const native = nativeOrderStorage();
  if (!native) throw new Error("OPERATION_FAILED");
  await new Promise<void>((resolve, reject) => native.multiSet([[key, value]], (errors) => {
    if (errors?.length) reject(new Error("OPERATION_FAILED"));
    else resolve();
  }));
}

export function useSidebarOrder() {
  useEffect(() => {
    void sidebarOrder.load();
    const synchronize = (event: StorageEvent) => {
      if (event.key === orderStorageKey || event.key === null) void sidebarOrder.refresh().catch(() => {});
    };
    globalThis.addEventListener?.("storage", synchronize);
    return () => globalThis.removeEventListener?.("storage", synchronize);
  }, []);
  return useSyncExternalStore(sidebarOrder.subscribe, sidebarOrder.get, sidebarOrder.get);
}

function createAssistantCache() {
  const cache = new QueryClient();
  cache.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const key = event.query.queryKey;
    if (key.length !== 2) return;
    try {
      if (!storage.localStorage) return;
      if (key[0] === "teams" && typeof key[1] === "string") {
        const teams = cache.getQueryData<TeamResult>(key)?.teams;
        if (!teams) return;
        const name = teamStorageKey(key[1]);
        const value = JSON.stringify(teams.map(({ id, name, members, agentId, archivedAt }) =>
          ({ id, name, members, agentId, archivedAt: archivedAt ?? null })));
        if (storage.localStorage.getItem(name) !== value) storage.localStorage.setItem(name, value);
        return;
      }
      if (!listKey.every((part, index) => key[index] === part)) return;
      const list = cache.getQueryData<AssistantResult>(listKey);
      if (!list?.bots || !list.registeredHostIds?.length) return;
      const bots = list.bots.map(({ id, name, portrait, color, primary, agentId, hostId, hostLabel, offline, archivedAt }) =>
        ({ id, name, portrait, color, primary, agentId, hostId, hostLabel, offline, archivedAt: archivedAt ?? null, role: "" }));
      storage.localStorage.setItem(listStorageKey, JSON.stringify({ bots, registeredHostIds: list.registeredHostIds }));
    } catch { /* The in-memory list still works when local storage is unavailable. */ }
  });
  return cache;
}

export function readTeamSnapshot(hostId: string) {
  try {
    const raw = storage.localStorage?.getItem(teamStorageKey(hostId));
    if (raw) return teamSnapshot.parse(JSON.parse(raw));
  } catch { /* A missing or invalid snapshot is a cold start. */ }
}

function readAssistantSnapshot(hostId: string) {
  try {
    const raw = storage.localStorage?.getItem(listStorageKey);
    if (!raw) return;
    const snapshot = listSnapshot.safeParse(JSON.parse(raw));
    if (snapshot.success && snapshot.data.registeredHostIds.includes(hostId)) return snapshot.data;
  } catch { /* A missing or invalid snapshot is a cold start. */ }
}

export function connectAssistantHost(client: PluginClientContext) {
  let hostId: string | undefined;
  let disposed = false;
  const invoke: Invoke = (input) => client.rpc(assistantRpc, input);
  void client.paseo?.hosts.list().then(({ self }) => {
    if (disposed) return;
    hostId = self.serverId;
    sources.set(hostId, invoke);
    void refresh(sharedCache, "list");
  }).catch(() => {});
  return {
    cache: sharedCache,
    disconnect() {
      disposed = true;
      if (hostId && sources.get(hostId) === invoke) sources.delete(hostId);
    },
  };
}

function refresh(cache: QueryClient, target: ChangeTarget) {
  const list = { queryKey: listKey };
  if (target === "list") return cache.invalidateQueries(list);
  const area = target.area === "profile" ? "details" : target.area;
  const scope = ["assistants", target.id, area];
  const detail = cache.invalidateQueries({ queryKey: target.hostId ? [...scope, target.hostId] : scope });
  if (target.area === "tasks") {
    const eventScope = ["assistants", target.id, "event-tasks"];
    return Promise.all([detail, cache.invalidateQueries({ queryKey: target.hostId ? [...eventScope, target.hostId] : eventScope })]);
  }
  if (target.area !== "profile") return detail;
  const cards = ["mail-card", target.id];
  return Promise.all([detail, cache.invalidateQueries(list),
    cache.invalidateQueries({ queryKey: target.hostId ? [...cards, target.hostId] : cards })]);
}

export function useAssistantChanges() {
  const cache = useQueryClient();
  return useSubscription(assistantChanges, {}, ({ target }) => {
    void refresh(cache, target);
  }).status === "live";
}

const errorKeys = {
  AVATAR_INVALID: "avatarInvalid", AVATAR_CONFLICT: "avatarConflict",
  MCP_INVALID: "mcpInvalid", MCP_INVALID_URL: "mcpUrlHint", MCP_INVALID_COMMAND: "mcpCommandHint",
  MCP_INVALID_ARGS: "mcpArgsHint", MCP_INVALID_ACCESS: "mcpInvalidAccess",
  MCP_HOST_ENV_MISSING: "mcpHostEnvMissing", MCP_LOOPBACK_PROXY: "mcpLoopbackProxy",
  MCP_CONFLICT: "mcpConflict", MCP_CWD_UNVERIFIED: "mcpUnverifiedChat", MCP_OPEN_FAILED: "mcpOpenFailed",
  MCP_REOPEN_FAILED: "mcpReopenFailed", MCP_PROVIDER_UNSUPPORTED: "mcpUnsupported",
  MAIL_ATTACHMENT_GRAPH_LIMIT: "mailFileGraphLimit", MAIL_ATTACHMENT_EXPIRED: "mailFileExpired", MAIL_ATTACHMENT_INCOMPLETE: "mailFileIncomplete",
  MAIL_REFERENCE_EXPIRED: "mailReferenceExpired", MAIL_WRITE_AUTH_REQUIRED: "mailWriteAuth",
  MAIL_TRASH_UNAVAILABLE: "mailTrashUnavailable", MAIL_SINGLE_FOLDER_REQUIRED: "mailSingleFolder",
  MAIL_CONNECTION_NOT_FOUND: "mailAccountUnavailable", MAIL_PERMISSION_DENIED: "mailAccessDenied",
  MAIL_CONNECTION_EXISTS: "mailAlreadyConnected", MAIL_CONNECTION_CHANGED: "mailChanged",
  MAIL_MICROSOFT_NOT_CONFIGURED: "mailMicrosoftMissing", MAIL_ACCOUNT_MISMATCH: "mailAccountMismatch",
  MAIL_REAUTHORIZE: "mailReauthorize", MAIL_RECONNECTING: "mailReconnecting",
  MAIL_RATE_LIMITED: "mailReconnecting", MAIL_CONNECTION_FAILED: "mailConnectionFailed",
  MAIL_ORGANIZATION_BLOCKED: "mailOrgBlocked", MAIL_AUTH_DECLINED: "mailDeclined",
  MAIL_CODE_EXPIRED: "mailExpired", MAIL_FOLDER_NOT_FOUND: "mailFolderMissing",
  MAIL_CONTENT_UNAVAILABLE: "mailContentUnavailable", MAIL_ACCESS_SHARED: "mailAccessShared",
  MAIL_EXEMPTION_CHANGED: "mailReviewExemptionChanged", MAIL_DEFAULT_CHANGED: "mailDefaultChanged",
  MAIL_DEFAULT_UNAVAILABLE: "mailDefaultUnavailable", MAIL_DEFAULT_CONFLICT: "mailDefaultConflict",
  MAIL_DRAFT_NOT_FOUND: "mailReviewAgain", MAIL_SEND_REVIEW_REQUIRED: "mailReviewAgain",
  MAIL_SEND_REJECTED: "mailSendRejected", MAIL_SEND_NOT_AUTHORIZED: "mailSendDenied",
  MAIL_DRAFT_CANCELLED: "mailDraftCancelled", MAIL_SEND_RESULT_UNKNOWN: "mailSendUnknown",
  EVENT_TASK_CHANGED: "eventChanged", EVENT_RECEIVER_UNAVAILABLE: "eventReceiverUnavailable",
  TRIGGER_CHANGED: "hubNeedsReview",
  ALREADY_BOUND: "hubAlreadyBound",
  ARCHIVE_HUB_BOUND: "archiveHubBound",
  HUB_NOT_CONNECTED: "hubNotConnected",
  BOT_EXECUTION_UNAVAILABLE: "hubExecutionUnavailable",
  TRIGGER_NOT_AVAILABLE: "hubTriggerUnavailable",
  TARGET_MISMATCH: "hubTargetMismatch",
  PRIMARY_ASSISTANT: "updateAssistantHost",
  ASSISTANT_BUSY: "assistantBusy",
  BOT_AGENT_UNAVAILABLE: "botAgentUnavailable", BOT_PROVIDER_UNAVAILABLE: "botProviderUnavailable",
  BOT_PROFILE_UNAVAILABLE: "agentProfileUnavailable", BOT_MODEL_UNAVAILABLE: "botModelUnavailable",
  BOT_THINKING_UNAVAILABLE: "botThinkingUnavailable", BOT_MODE_UNAVAILABLE: "botModeUnavailable",
  BOT_OPTIONS_UNAVAILABLE: "botOptionsUnavailable",
  MEMORY_CONFLICT: "stale", MEMORY_ID_REQUIRED: "stale",
  INVALID_EXPIRES_AT: "invalidExpiresAt",
  BOT_IMPORT_EXPIRED: "reviewImportExpired",
  REVIEW_NO_CHANGES: "reviewNoChanges",
  TASK_PROMPT_REQUIRED: "reviewTaskPromptRequired", TASK_CADENCE_UNSUPPORTED: "reviewInvalidTiming",
  SKILL_EXISTS: "duplicate",
  INVALID_SKILL_SOURCE: "sourceError",
  NO_SKILLS_FOUND: "sourceError",
  AMBIGUOUS_SKILL_SOURCE: "sourceError",
  INVALID_SKILL_RESOURCE: "sourceError",
  TASK_AGENT_UNAVAILABLE: "scheduleAgentUnavailable",
  SCHEDULE_EXPLICIT_MODEL_REQUIRED: "scheduleExplicitModelRequired",
  SCHEDULE_HOST_MODEL_REFERENCE_UNSUPPORTED: "scheduleModelReferenceUnavailable",
  TASK_MODE_REQUIRED: "selectSchedulePermissions",
} as const;

export function assistantErrorKey(code: string) {
  if (Object.hasOwn(errorKeys, code)) return errorKeys[code as keyof typeof errorKeys];
  if (code.startsWith("SCHEDULE_HOST_")) return "taskUnavailable";
  return code.endsWith("_NOT_FOUND") ? "stale" : "failed";
}

export function useAvatarPack(id?: string, hostId?: string, revision?: string) {
  const invoke = useRpc(assistantRpc);
  return useQuery({
    queryKey: ["bot-avatar", hostId, id, revision],
    enabled: Boolean(id && revision), staleTime: Infinity, gcTime: 30_000, retry: false,
    queryFn: async () => {
      const call = (hostId && sources.get(hostId)) || invoke;
      const { avatarJson } = await call({ op: "avatar", id: id!, hostId, revision: revision! });
      if (!avatarJson) throw new Error("AVATAR_UNAVAILABLE");
      return parseAvatar(avatarJson);
    },
  });
}

export function useAssistantData(live = false) {
  const invoke = useRpc(assistantRpc);
  const { t, locale } = useTranslation(messages);
  const cache = useQueryClient();
  const [error, setError] = useState("");
  const call = useCallback(async (input: Parameters<typeof invoke>[0]) => {
    const owner = "hostId" in input && input.hostId ? sources.get(input.hostId) : undefined;
    const result = await (owner ?? invoke)(input);
    if (result.error) throw new Error(result.error);
    return result;
  }, [invoke]);
  function label(error: unknown) {
    return t(assistantErrorKey(error instanceof Error ? error.message : ""));
  }
  const mutation = useMutation({ mutationKey: changeKey, mutationFn: call, async onSuccess({ bot }, input) {
    if (input.op !== "update" || !input.hostId || !bot) return;
    const { name, portrait, color } = bot;
    await cache.cancelQueries({ queryKey: listKey });
    cache.setQueryData<AssistantResult>(listKey, (previous) => previous?.bots && ({ ...previous,
      bots: previous.bots.map((item) => item.id === input.id && item.hostId === input.hostId
        ? { ...item, name, portrait, color, avatar: bot.avatar } : item),
    }));
  } });
  async function change(input: Parameters<typeof invoke>[0]) {
    setError("");
    try {
      const result = await mutation.mutateAsync(input);
      if (input.op === "delete") {
        await cache.cancelQueries({ queryKey: listKey });
        cache.setQueryData<AssistantResult>(listKey, (previous) => previous && ({ ...previous,
          bots: previous.bots?.filter((bot) => bot.id !== input.id || bot.hostId !== input.hostId),
        }));
        void refresh(cache, "list");
      } else if (input.op === "archive" || input.op === "restore") {
        const archivedAt = input.op === "archive" ? new Date().toISOString() : undefined;
        await cache.cancelQueries({ queryKey: listKey });
        cache.setQueryData<AssistantResult>(listKey, (previous) => previous && ({ ...previous,
          bots: previous.bots?.map((bot) => bot.id === input.id && bot.hostId === input.hostId ? { ...bot, archivedAt } : bot),
        }));
        void refresh(cache, "list");
        void refresh(cache, { id: input.id, hostId: input.hostId, area: "profile" });
        void refresh(cache, { id: input.id, hostId: input.hostId, area: "tasks" });
      } else if (input.op === "update") {
        void refresh(cache, { id: input.id, hostId: input.hostId, area: "profile" });
      } else if (!live || ("hostId" in input && input.hostId && sources.has(input.hostId))) {
        // A write can target a different host from the component's event subscription.
        switch (input.op) {
          case "create": void refresh(cache, "list"); break;
          case "memory": await refresh(cache, { id: input.id, hostId: input.hostId, area: "details" }); break;
          case "skills":
            if (input.change.action !== "preview") await refresh(cache, { id: input.id, hostId: input.hostId, area: "skills" });
            break;
          case "tasks": await refresh(cache, { id: input.id, hostId: input.hostId, area: "tasks" }); break;
        }
      }
      return result;
    } catch (failure) {
      if (!live && failure instanceof Error && failure.message === "MEMORY_CONFLICT" && input.op === "memory") {
        await refresh(cache, { id: input.id, area: "details" });
      }
      setError(label(failure));
      return null;
    }
  }
  return { call, change, label, error, setError, pending: mutation.isPending, pendingInput: mutation.isPending ? mutation.variables : undefined, t, locale };
}

export type AssistantData = ReturnType<typeof useAssistantData>;
export type AssistantResult = Awaited<ReturnType<AssistantData["call"]>>;

export async function fetchAssistantList(calls: ReadonlyMap<string, Invoke>, hosts: readonly PluginHostSummary[], previous?: AssistantResult): Promise<AssistantResult> {
  const knownHostIds = hosts.map(({ serverId }) => serverId).filter(Boolean);
  const responses = await Promise.all([...calls].sort(([a], [b]) => a.localeCompare(b)).map(async ([hostId, invoke]) => {
    try {
      const result = await invoke({ op: "list", knownHostIds });
      if (!result.bots) throw new Error(result.error ?? "OPERATION_FAILED");
      return { hostId, result };
    } catch (error) {
      return { hostId, error };
    }
  }));
  const success = responses.flatMap(({ hostId, result }) => result ? [{ hostId, result }] : []);
  if (!success.length) throw responses[0]?.error ?? new Error("OPERATION_FAILED");
  const registered = new Set(success.flatMap(({ hostId, result }) => result.registeredHostIds ?? [hostId]));
  const hostIds = new Set([...knownHostIds, ...registered]);
  const reachableHostIds: string[] = [];
  const failedHosts: NonNullable<AssistantResult["failedHosts"]> = [];
  const bots = [...hostIds].flatMap((id) => {
    const isReachable = (response: (typeof success)[number]) =>
      response.hostId === id || response.result.reachableHostIds?.includes(id);
    const fresh = success.find(({ hostId }) => hostId === id) ?? success.find(isReachable);
    const host = hosts.find(({ serverId }) => serverId === id);
    if (fresh) {
      reachableHostIds.push(id);
      return (fresh.result.bots ?? []).filter((bot) => (bot.hostId ?? fresh.hostId) === id);
    }
    const failure = success.flatMap(({ result }) => result.failedHosts ?? []).find((item) => item.id === id);
    if (failure || responses.some((response) => response.hostId === id && "error" in response)) {
      failedHosts.push({ id, label: host?.label ?? failure?.label ?? id });
    }
    const snapshot = previous?.bots?.filter((bot) => bot.hostId === id) ?? [];
    const cached = snapshot.length || previous?.registeredHostIds?.includes(id) ? snapshot
      : success.flatMap(({ result }) => result.bots?.filter((bot) => bot.hostId === id) ?? []);
    return [...new Map(cached.map((bot) => [bot.id, { ...bot, offline: true, running: false, waiting: false }])).values()];
  });
  return { bots, reachableHostIds, registeredHostIds: [...registered], failedHosts };
}

export function useAssistantList(data: AssistantData, hostId: string, hosts: readonly PluginHostSummary[]) {
  const cache = useQueryClient();
  const pending = useMutationState({ filters: { mutationKey: changeKey, status: "pending" },
    select: (mutation) => mutation.state.variables as ChangeInput | undefined });
  const query = useQuery({
    queryKey: listKey,
    initialData: () => readAssistantSnapshot(hostId),
    queryFn: () => {
      const calls = new Map([...sources].filter(([id]) => hosts.some((host) => host.serverId === id && host.status === "online")));
      if (!calls.has(hostId)) calls.set(hostId, data.call);
      return fetchAssistantList(calls, hosts, cache.getQueryData(listKey));
    },
    retry: 3,
    refetchInterval: 15_000,
  });
  const list = useMemo(() => {
    if (!query.data?.bots || !pending.some((input) => input?.op === "update")) return query.data;
    const bots = query.data.bots.map((bot) => {
      const edit = pending.findLast((input) => input?.op === "update" && input.id === bot.id && input.hostId === bot.hostId);
      if (edit?.op !== "update") return bot;
      return { ...bot, name: edit.profile.name?.trim() || bot.name,
        portrait: edit.profile.portrait ?? bot.portrait, color: edit.profile.color ?? bot.color };
    });
    return { ...query.data, bots };
  }, [pending, query.data]);
  return { ...query, data: list };
}
