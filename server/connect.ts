import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { MinutesLanguage } from "../shared/minutes-language.ts";
import { connectApp, connectSettingsApps, connectApps, type ConnectApp, type ConnectLocale, type ConnectState } from "../shared/connect.ts";
import { composioManageUrl } from "./connect-composio.ts";
import { readJson, writeJson } from "./json-file.ts";
import { createKeyedSerialQueue } from "./serial-queue.ts";
import { ConnectError, connectCredential, type ConnectArgs, type ConnectCredential, type ConnectProvider, type ProviderContext } from "./connect-provider.ts";

const connection = z.object({ revision: z.uuid(), credential: connectCredential });
type Connection = z.infer<typeof connection>;
type Attempt = { controller: AbortController; state: Extract<ConnectState, { kind: "waiting" }> | { kind: "starting" } };

export function createConnect(root: string, lifetime: AbortSignal, providers: Record<(typeof connectApps)[ConnectApp]["provider"], ConnectProvider>) {
  const directory = join(root, "connect");
  const queue = createKeyedSerialQueue<ConnectApp>();
  const attempts = new Map<ConnectApp, Attempt>();
  const feedback = new Map<ConnectApp, Exclude<ConnectState, { kind: "connected" }>>();
  const readPolicyMessages = new Map<ConnectApp, NonNullable<ConnectError["providerMessage"]>>();
  const leases = new Map<ConnectApp, AbortController>();
  function resolve(id: ConnectApp) {
    const app = connectApps[connectApp.parse(id)];
    return { app, provider: providers[app.provider], file: join(directory, id + ".json") };
  }
  async function saved(file: string) {
    const value = await readJson<unknown>(file, null);
    if (file === join(directory, "obsidian.json") &&
        z.object({ credential: z.object({ kind: z.literal("obsidian"), key: z.string() }) }).safeParse(value).success) return null;
    return connection.nullable().parse(value);
  }
  function publicState(id: ConnectApp, record: Connection): ConnectState {
    const { account } = record.credential;
    const providerMessage = readPolicyMessages.get(id);
    return { kind: "connected", revision: record.revision, account,
      ...(record.credential.kind === "composio" && { manageUrl: composioManageUrl(record.credential.dashboardSpace) }),
      ...(record.credential.kind === "obsidian" && { vaults: record.credential.vaults.map(v => v.account) }),
      ...(record.credential.kind === "minutes" && { minutesLanguage: record.credential.language }),
      ...(record.credential.kind === "lark" && { identity: record.credential.identity }),
      ...(providerMessage && { providerMessage }) };
  }
  async function state(id: ConnectApp): Promise<ConnectState> {
    const { file } = resolve(id);
    const record = await saved(file);
    const pending = attempts.get(id);
    const stored = record ? { saved: true } : {};
    if (pending) return { ...pending.state, ...stored };
    const last = feedback.get(id);
    if (last) return { ...last, ...stored };
    if (!record) return { kind: "connect" };
    if (record.credential.kind === "lark" && record.credential.identity === "user" && !record.credential.userId) {
      return { kind: "reauthorize", saved: true };
    }
    if (record.credential.kind === "oauth" && record.credential.expiresAt !== undefined &&
        record.credential.expiresAt <= Date.now() && !record.credential.refreshToken) return { kind: "reauthorize", saved: true };
    return publicState(id, record);
  }
  async function checkPrerequisites(id: ConnectApp, context: ProviderContext) {
    const { app, provider } = resolve(id);
    const result = await provider.inspect(app, context);
    if (result !== "ready") {
      feedback.set(id, { kind: result });
      return false;
    }
    const last = feedback.get(id)?.kind;
    if (last === "install_required" || last === "platform_unsupported") feedback.delete(id);
    return true;
  }
  function invalidateLease(id: ConnectApp) {
    leases.get(id)?.abort();
    leases.delete(id);
  }
  function cancel(id: ConnectApp) {
    return queue(id)(async () => {
      const pending = attempts.get(id);
      if (pending) {
        attempts.delete(id);
        pending.controller.abort(new ConnectError("cancelled"));
        feedback.set(id, { kind: "cancelled" });
      }
      return state(id);
    });
  }
  function disconnect(id: ConnectApp) {
    return queue(id)(async () => {
      const { file, provider } = resolve(id);
      const pending = attempts.get(id);
      attempts.delete(id);
      pending?.controller.abort(new ConnectError("cancelled"));
      invalidateLease(id);
      const previous = await saved(file);
      await writeJson(file, null, { flush: true });
      feedback.delete(id);
      readPolicyMessages.delete(id);
      if (previous) await provider.dispose?.(previous.credential, { root: directory, signal: lifetime });
      return state(id);
    });
  }
  async function attachSession(id: ConnectApp, readSession: NonNullable<ConnectProvider["readSession"]>) {
    const { file } = resolve(id);
    try {
      const credential = await readSession({ root: directory, signal: lifetime });
      if (credential === "install_required") {
        feedback.set(id, { kind: "install_required" });
      } else {
        const previous = await saved(file);
        const sameIdentity = previous?.credential.kind === "lark" &&
          previous.credential.identity === credential.identity && previous.credential.userId === credential.userId;
        if (!sameIdentity || previous.credential.account !== credential.account) {
          await writeJson(file, { revision: sameIdentity ? previous.revision : randomUUID(), credential }, { flush: true, signal: lifetime });
        }
        if (!sameIdentity) invalidateLease(id);
        feedback.delete(id);
        readPolicyMessages.delete(id);
      }
    } catch (error) {
      feedback.set(id, error instanceof ConnectError
        ? { kind: error.state, ...(error.providerMessage && { providerMessage: error.providerMessage }) }
        : { kind: "failed" });
    }
    return state(id);
  }
  function begin(id: ConnectApp, locale: ConnectLocale) {
    return queue(id)(async () => {
      const { app, provider, file } = resolve(id);
      if (attempts.has(id) || provider.connectVault) return state(id);
      if (provider.readSession) return attachSession(id, provider.readSession);
      const context = { root: directory, signal: lifetime };
      if (!await checkPrerequisites(id, context)) return state(id);
      const current = await state(id);
      if (current.kind === "connected") return current;
      const controller = new AbortController();
      const signal = AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(10 * 60_000)]);
      const attempt: Attempt = { controller, state: { kind: "starting" } };
      attempts.set(id, attempt);
      feedback.delete(id);
      void provider.authorize(app, {
        ...context, signal, locale,
        onUrl(url) {
          if (!signal.aborted && attempts.get(id) === attempt) attempt.state = { kind: "waiting", url };
        },
        commit(credential) {
          return queue(id)(async () => {
            signal.throwIfAborted();
            if (attempts.get(id) !== attempt) throw new ConnectError("cancelled");
            const previous = await saved(file);
            await writeJson(file, { revision: randomUUID(), credential }, { flush: true, signal });
            feedback.delete(id);
            invalidateLease(id);
            attempts.delete(id);
            if (previous) await provider.dispose?.(previous.credential, { root: directory, signal: lifetime });
          });
        },
      }).catch(async (error: unknown) => {
        await queue(id)(async () => {
          if (attempts.get(id) !== attempt) return;
          attempts.delete(id);
          feedback.set(id, { kind: signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" ? "timed_out" :
            error instanceof ConnectError ? error.state : "failed" });
        });
      });
      return { ...attempt.state, saved: current.saved };
    });
  }
  function configureObsidian(input: { vaults?: string[]; revision?: string; remove?: string }) {
    const id = "obsidian";
    return queue(id)(async () => {
      const { provider, file } = resolve(id);
      const previous = await saved(file);
      const existing = previous?.credential.kind === "obsidian" ? previous.credential : undefined;
      if (!input.revision && (await state(id)).kind === "connected") return state(id);
      if (input.revision && (!existing || previous?.revision !== input.revision)) throw new Error("CONNECT_UNAVAILABLE");
      if (!provider.connectVault) throw new Error("CONNECT_UNAVAILABLE");
      let credential;
      if (input.remove && existing) {
        const vaults = existing.vaults.filter(v => v.account !== input.remove);
        if (vaults.length === existing.vaults.length) throw new Error("CONNECT_UNAVAILABLE");
        credential = vaults.length ? { ...existing, account: vaults.map(v => v.account).join(", "), vaults } : null;
      } else {
        credential = await provider.connectVault(lifetime, input.vaults, input.revision ? existing : undefined);
      }
      await writeJson(file, credential && { revision: randomUUID(), credential }, { flush: true, signal: lifetime });
      invalidateLease(id);
      feedback.delete(id);
      return state(id);
    });
  }
  function useRevision<T>(id: ConnectApp, revision: string, run: () => Promise<T>) {
    return queue(id)(async () => {
      const current = await state(id);
      if (current.kind !== "connected" || current.revision !== revision) throw new Error("CONNECT_UNAVAILABLE");
      lifetime.throwIfAborted();
      return run();
    });
  }
  function useObsidian<T>(revision: string, run: (credential: Extract<ConnectCredential, { kind: "obsidian" }>, signal: AbortSignal) => Promise<T>) {
    return queue("obsidian")(async () => {
      const { file } = resolve("obsidian");
      const record = await saved(file);
      if (record?.credential.kind !== "obsidian" || record.revision !== revision || (await state("obsidian")).kind !== "connected") {
        throw new Error("OBSIDIAN_CONNECTION_CHANGED");
      }
      return run(record.credential, lifetime);
    });
  }
  async function access<T>(id: ConnectApp, use: (record: Connection, context: ProviderContext) => Promise<T>, revision?: string) {
    const { app, file, provider } = resolve(id);
    const { record, context } = await queue(id)(async () => {
      let record = await saved(file);
      if (!record || (revision && revision !== record.revision) || (await state(id)).kind !== "connected") throw new Error("CONNECT_UNAVAILABLE");
      const lease = leases.get(id) ?? new AbortController();
      const context = { root: directory, signal: AbortSignal.any([lifetime, lease.signal]) };
      if (!await checkPrerequisites(id, context)) throw new Error("CONNECT_UNAVAILABLE");
      leases.set(id, lease);
      const credential = record.credential;
      if (credential.kind === "oauth" && credential.expiresAt !== undefined && credential.expiresAt < Date.now() + 30_000 && provider.refresh) {
        try {
          record = { ...record, credential: await provider.refresh(app, credential, context) };
          await writeJson(file, record, { flush: true, signal: context.signal });
        } catch (error) {
          if (error instanceof ConnectError && error.state === "reauthorize") feedback.set(id, { kind: "reauthorize" });
          throw error;
        }
      }
      return { record, context };
    });
    try {
      const result = await use(record, context);
      context.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (error instanceof ConnectError && (error.state === "reauthorize" || error.providerMessage) && !context.signal.aborted) {
        await queue(id)(async () => {
          if ((await saved(file))?.revision === record.revision) {
            if (error.providerMessage) readPolicyMessages.set(id, error.providerMessage);
            else {
              invalidateLease(id);
              feedback.set(id, { kind: error.state });
            }
          }
        });
      }
      throw error;
    }
  }
  function allowed(id: ConnectApp, name: string) {
    const app = connectApps[id];
    return !("readTools" in app) || app.readTools.some((tool) => tool === name);
  }
  return {
    state, cancel, begin, disconnect, configureObsidian, useObsidian, useRevision,
    updateMinutesLanguage(language: MinutesLanguage) {
      return queue("minutes")(async () => {
        const { file } = resolve("minutes");
        const record = await saved(file);
        if (record?.credential.kind !== "minutes") throw new Error("CONNECT_UNAVAILABLE");
        await writeJson(file, { ...record, credential: { ...record.credential, language } }, { flush: true, signal: lifetime });
        return state("minutes");
      });
    },
    recheck(id: ConnectApp) {
      return queue(id)(async () => {
        const { provider } = resolve(id);
        if (provider.readSession) return attachSession(id, provider.readSession);
        if (!attempts.has(id) && await checkPrerequisites(id, { root: directory, signal: lifetime }) && feedback.get(id)?.kind === "permission") feedback.delete(id);
        return state(id);
      });
    },
    async list() {
      return Object.fromEntries(await Promise.all(connectSettingsApps.map(async (id) => [id, await state(id)])));
    },
    details(id: ConnectApp, revision: string) {
      const { provider } = resolve(id);
      return access(id, ({ credential }, context) => {
        if (!provider.details) throw new Error("CONNECT_UNAVAILABLE");
        return provider.details(credential, context);
      }, revision);
    },
    tools(id: ConnectApp) {
      const { app, provider } = resolve(id);
      return access(id, async ({ credential }, context) =>
        (await provider.tools(app, credential, context)).filter(({ name }) => allowed(id, name)));
    },
    read(id: ConnectApp, name: string, args: ConnectArgs) {
      const { app, provider } = resolve(id);
      if (!allowed(id, name)) return Promise.reject(new Error("CONNECT_TOOL_DENIED"));
      return access(id, ({ credential }, context) => provider.read(app, credential, name, args, context));
    },
  };
}
