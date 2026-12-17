import { randomUUID } from "node:crypto";
import { renderAvatar, validateAvatar } from "./avatar.ts";
import type { AvatarChange, AvatarFile, LibraryAvatar } from "../shared/avatar.ts";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultBotColor, type Bot, type Profile } from "../shared/bots.ts";
import type { McpConfig } from "../shared/private-mcp.ts";
import type { ArchivedTask } from "./archive.ts";
import { createSerialQueue } from "./serial-queue.ts";
import { readJson, writeJson } from "./json-file.ts";

export type Assistant = Omit<Bot, "running" | "waiting"> & {
  history: string[];
  mcpMainUnverified?: true;
  mcpChatWorkspaceId?: string;
  mcpSecondaryChats?: string[];
  scheduleIds?: string[];
  memories?: unknown[];
  latestEventReport?: string;
  defaultMailboxRevision?: string;
  archivedTasks?: ArchivedTask[];
};

type StoredAssistant = Assistant & { privateMcp?: McpConfig };

function publicAssistant({ privateMcp: _privateMcp, ...bot }: StoredAssistant): Assistant {
  return bot;
}

const initial: Profile = { name: "Ally", role: "", portrait: "square", color: defaultBotColor };
type StoredPortrait = Profile["portrait"] | "sprout" | "pebble" | "capsule";

function currentPortrait(portrait: StoredPortrait): Profile["portrait"] {
  switch (portrait) {
    case "sprout": return "bun";
    case "pebble": return "riverStone";
    case "capsule": return "pudding";
    default: return portrait;
  }
}

export function newProfile(profile: Pick<Profile, "name"> & Partial<Profile>): Profile {
  return { ...initial, portrait: "bean", ...profile };
}

function defaultBots(): StoredAssistant[] {
  return [{ ...initial, memoryEnabled: true, id: "primary", primary: true, agentId: null, history: [] }];
}

export function createStore(root: string, seedOnRead = true, directory = async () => process.cwd()) {
  const file = join(root, "assistants.json");
  const serialized = createSerialQueue();
  const avatars = join(root, "avatars");
  const avatarPath = (revision: string) => join(avatars, revision + ".json");
  const libraryFile = join(root, "avatar-library.json");
  async function library() {
    const entries = await readJson<LibraryAvatar[] | null>(libraryFile, null);
    if (entries) return entries;
    const existing: LibraryAvatar[] = [];
    for (const { avatar } of await readSaved() ?? []) {
      if (!avatar) continue;
      const id = avatar.source ?? avatar.revision;
      const json = await readJson(avatarPath(id), "");
      const thumbnail = json && await validateAvatar(json, directory).catch(() => "");
      if (thumbnail) existing.push({ id, name: avatar.name, thumbnail });
    }
    await writeJson(libraryFile, existing, { flush: true });
    return existing;
  }
  async function uploadAvatar(file: AvatarFile) {
    const thumbnail = await validateAvatar(file.json, directory).catch(() => { throw new Error("AVATAR_INVALID"); });
    const entry = { id: randomUUID(), name: file.name, thumbnail };
    const entries = await library();
    await writeJson(avatarPath(entry.id), file.json, { flush: true });
    try {
      await writeJson(libraryFile, [entry, ...entries], { flush: true });
    } catch (error) {
      await rm(avatarPath(entry.id), { force: true });
      throw error;
    }
    return entry;
  }
  async function sourceEntry(source: string) {
    const entry = (await library()).find((item) => item.id === source);
    if (!entry) throw new Error("AVATAR_INVALID");
    return entry;
  }
  async function artwork(source: string, tint?: string) {
    const json = await readJson(avatarPath(source), "");
    return renderAvatar(json, directory, tint).catch(() => { throw new Error("AVATAR_INVALID"); });
  }
  async function saveAvatar(bots: StoredAssistant[], bot: StoredAssistant, change?: AvatarChange, signal?: AbortSignal) {
    if (change && change.expected !== (bot.avatar?.revision ?? null)) throw new Error("AVATAR_CONFLICT");
    if (change && "source" in change) {
      const { source, tint } = change;
      const { name } = await sourceEntry(source);
      await artwork(source, tint);
      bot.avatar = { revision: randomUUID(), name, source, tint };
    } else if (change?.file) {
      const { id, name } = await uploadAvatar(change.file);
      bot.avatar = { revision: id, name, source: id };
    } else if (change && bot.avatar) {
      await library();
      delete bot.avatar;
    }
    await save(bots, signal);
  }
  const save = (bots: StoredAssistant[], signal?: AbortSignal) => writeJson(file, bots, { indent: 2, signal });
  async function readSaved(): Promise<StoredAssistant[] | null> {
    const stored = await readJson<(Omit<StoredAssistant, "portrait"> & { portrait: StoredPortrait })[] | undefined>(file, undefined);
    return stored === undefined ? null : stored.map((bot) => ({ ...bot, portrait: currentPortrait(bot.portrait), memoryEnabled: bot.memoryEnabled ?? true }));
  }
  async function read(): Promise<StoredAssistant[]> {
    const saved = await readSaved();
    if (saved || !seedOnRead) return saved ?? [];
    const bots = defaultBots();
    await save(bots);
    return bots;
  }
  function find(bots: StoredAssistant[], id: string) {
    const bot = bots.find((item) => item.id === id);
    if (!bot) throw new Error("ASSISTANT_NOT_FOUND");
    return bot;
  }
  const workspace = (id: string) => join(root, "bots", id, "workspace");
  const chatCreation = (id: string) => join(root, "bots", id, "chat-creation.json");
  function mutate<T>(work: (bots: StoredAssistant[]) => Promise<T> | T) {
    return serialized(async () => {
      const bots = await read();
      const result = await work(bots);
      if (result !== false) await save(bots);
      return result;
    });
  }
  return {
    snapshot: () => serialized(async () => (await readSaved())?.map(publicAssistant) ?? null),
    initialize: (seedDefault: boolean) => serialized(async () => {
      if (await readSaved()) return;
      await save(seedDefault ? defaultBots() : []);
    }),
    list: () => serialized(async () => (await read()).map(publicAssistant)),
    get: (id: string) => serialized(async () => publicAssistant(find(await read(), id))),
    listAvatars: () => serialized(library),
    uploadAvatar: (file: AvatarFile) => serialized(() => uploadAvatar(file)),
    avatarSource: (source: string, tint?: string) => serialized(async () => {
      await sourceEntry(source);
      return artwork(source, tint);
    }),
    readAvatar: (id: string, revision: string) => serialized(async () => {
      const { avatar } = find(await read(), id);
      if (avatar?.revision !== revision) throw new Error("AVATAR_CONFLICT");
      return artwork(avatar.source ?? revision, avatar.tint);
    }),
    readMcp: (id: string) => serialized(async () => find(await read(), id).privateMcp ?? { revision: 0, servers: [] }),
    writeMcp: (id: string, revision: number, config: McpConfig) => mutate((bots) => {
      const bot = find(bots, id);
      if ((bot.privateMcp?.revision ?? 0) !== revision) throw new Error("MCP_CONFLICT");
      bot.privateMcp = config;
    }),
    workspace,
    readChatCreation: (id: string) => readJson<{ agentId: string; workspaceId: string } | null>(chatCreation(id), null),
    saveChatCreation: (id: string, attempt: { agentId: string; workspaceId: string }) =>
      writeJson(chatCreation(id), attempt, { flush: true }),
    clearChatCreation: (id: string) => rm(chatCreation(id), { force: true }),
    create: (
      profile: Pick<Profile, "name"> & Partial<Profile> & { memoryEnabled?: boolean },
      { prepare, signal, avatar }: { avatar?: AvatarChange; prepare?: (workspace: string) => Promise<void>; signal?: AbortSignal } = {},
    ) => serialized(async () => {
      signal?.throwIfAborted();
      const bots = await read();
      const bot: Assistant = { ...newProfile(profile),
        memoryEnabled: profile.memoryEnabled ?? true, id: randomUUID(), primary: false, agentId: null, history: [] };
      try {
        await prepare?.(workspace(bot.id));
        signal?.throwIfAborted();
        bots.push(bot);
        await saveAvatar(bots, bot, avatar, signal);
      } catch (error) {
        if (prepare) await rm(dirname(workspace(bot.id)), { recursive: true, force: true });
        throw error;
      }
      return bot;
    }),
    update: (id: string, profile: Partial<Profile> & { memoryEnabled?: boolean }, avatar?: AvatarChange) => serialized(async () => {
      const bots = await read();
      const bot = find(bots, id);
      const { defaultMailboxId, ...changes } = profile;
      if (defaultMailboxId !== undefined && (bot.defaultMailboxId ?? null) !== defaultMailboxId) {
        bot.defaultMailboxId = defaultMailboxId;
        bot.defaultMailboxRevision = randomUUID();
      }
      Object.assign(bot, changes);
      await saveAvatar(bots, bot, avatar);
      return publicAssistant(bot);
    }),
    archive: (id: string, tasks: ArchivedTask[]) => mutate((bots) => {
      const bot = find(bots, id);
      bot.archivedAt = new Date().toISOString();
      bot.archivedTasks = tasks;
      return publicAssistant(bot);
    }),
    restore: (id: string) => mutate((bots) => {
      const bot = find(bots, id);
      delete bot.archivedAt;
      delete bot.archivedTasks;
      return publicAssistant(bot);
    }),
    remove: (id: string) => serialized(async () => {
      const bots = await read();
      const bot = find(bots, id);
      if (bot.avatar) await library();
      bots.splice(bots.indexOf(bot), 1);
      await save(bots);
      return publicAssistant(bot);
    }),
    bind: (id: string, agentId: string, verified = true, workspaceId?: string) => mutate((bots) => {
      const bot = find(bots, id);
      if (bot.agentId && bot.agentId !== agentId) {
        bot.history.unshift(bot.agentId);
        delete bot.unread;
      }
      if (verified) {
        delete bot.mcpMainUnverified;
        if (workspaceId && bot.mcpChatWorkspaceId !== workspaceId) {
          bot.mcpChatWorkspaceId = workspaceId;
          delete bot.mcpSecondaryChats;
        }
      }
      else if (bot.agentId !== agentId) bot.mcpMainUnverified = true;
      bot.agentId = agentId;
      return publicAssistant(bot);
    }),
    bindSecondaryMcpChat: (id: string, agentId: string, workspaceId: string) => mutate((bots) => {
      const bot = find(bots, id);
      if (bot.mcpChatWorkspaceId !== workspaceId || bot.mcpMainUnverified || !bot.agentId) return false;
      if (!bot.mcpSecondaryChats?.includes(agentId)) bot.mcpSecondaryChats = [...(bot.mcpSecondaryChats ?? []), agentId];
      return true;
    }),
    setSchedule: (id: string, scheduleId: string, owned: boolean) => mutate((bots) => {
      const bot = find(bots, id);
      const ids = bot.scheduleIds ?? [];
      if (ids.includes(scheduleId) === owned) return false;
      bot.scheduleIds = owned ? [...ids, scheduleId] : ids.filter((value) => value !== scheduleId);
      return true;
    }),
    recordResult: (id: string, agentId: string, failed: boolean, permission?: true, event?: { id: string; at: string }) => mutate((bots) => {
      const bot = bots.find((item) => item.id === id);
      if (!bot || bot.history.includes(agentId)) return false;
      if (event) {
        const marker = event.at + ":" + event.id;
        if (bot.latestEventReport && bot.latestEventReport >= marker) return false;
        bot.latestEventReport = marker;
      }
      bot.unread = { id: event?.id ?? randomUUID(), failed, agentId, ...(permission && { permission }) };
      return true;
    }),
    markViewed: (id: string, agentId: string, resultId: string) => mutate((bots) => {
      const bot = find(bots, id);
      if (!bot.unread || (bot.unread.agentId ?? bot.agentId) !== agentId || bot.unread.id !== resultId) return false;
      delete bot.unread;
      return true;
    }),
  };
}
