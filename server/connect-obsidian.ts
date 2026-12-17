import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { obsidianNotePath, type ObsidianConnectionIssue, type ObsidianWrite } from "../shared/obsidian.ts";
import { ConnectError, type ConnectCredential, type ConnectProvider } from "./connect-provider.ts";

const execute = promisify(execFile);
const searchInput = z.strictObject({ query: z.string().trim().min(1).max(300) });
const readInput = z.strictObject({ path: obsidianNotePath, vault: z.string().min(1).optional() });
const searchResult = z.array(z.object({
  filename: obsidianNotePath, score: z.number(), matches: z.array(z.object({ context: z.string() })),
})).max(20);
export type ObsidianCredential = Extract<ConnectCredential, { kind: "obsidian" }>;

type VaultChoice = { name: string; id: string };

export class ObsidianConnectionError extends Error {
  readonly issue: ObsidianConnectionIssue;
  readonly vaults?: VaultChoice[];
  constructor(code: string, issue: ObsidianConnectionIssue = "failed", vaults?: VaultChoice[]) {
    super(code);
    this.issue = issue;
    this.vaults = vaults;
  }
}

async function cli(args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const candidates = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)
    .map(dir => join(dir, process.platform === "win32" ? "Obsidian.com" : "obsidian"));
  if (process.platform === "darwin") candidates.push("/Applications/Obsidian.app/Contents/MacOS/obsidian-cli");
  for (const file of candidates) {
    if (!await access(file, constants.X_OK).then(() => true, () => false)) continue;
    const disabled = /^command line interface is not enabled/i;
    let diagnostic: string;
    try {
      const { stdout, stderr } = await execute(file, args, { signal, timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true });
      diagnostic = stdout.trim() || stderr.trim();
      if (!disabled.test(diagnostic)) return stdout.trim();
    } catch (error) {
      signal.throwIfAborted();
      const failure = error as { stdout?: string; stderr?: string; killed?: boolean };
      diagnostic = failure.stderr?.trim() || failure.stdout?.trim() || "";
      if (failure.killed) throw new ObsidianConnectionError("OBSIDIAN_CLI_TIMEOUT", "timeout");
    }
    if (disabled.test(diagnostic)) throw new ObsidianConnectionError("OBSIDIAN_CLI_DISABLED", "disabled");
    throw new ObsidianConnectionError("OBSIDIAN_CLI_FAILED");
  }
  throw new ObsidianConnectionError("OBSIDIAN_CLI_MISSING", "missing");
}

// Only encoded JSON crosses into this fixed CLI program. Check identity in the
// same renderer that accesses the note, even when the CLI routes by name.
const program = String.raw`async payload => {
  const input = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0))));
  const { vault } = app;
  const { account, basePath, vaultId } = input;
  if (vault.getName() !== account || vault.adapter.getBasePath() !== basePath ||
      (vaultId && app.appId !== vaultId)) return "changed";
  if (!vaultId) return { vaultId: app.appId };
  const { path, operation, query, markdown } = input;
  if (operation === "search") {
    const results = [];
    const needle = query.toLowerCase();
    for (const file of vault.getMarkdownFiles()) {
      if (file.path.length > 1024 || file.path.split("/").some(part =>
          !part || part.trim() !== part || part.endsWith("."))) continue;
      if (!/\.md$/i.test(file.path) || /(^|\/)\.|[\\\x00-\x1f\x7f:*?"<>|]/.test(file.path)) continue;
      const text = await vault.read(file);
      const index = text.toLowerCase().indexOf(needle);
      if (index < 0) continue;
      const context = text.slice(Math.max(0, index - 100), index + query.length + 100);
      results.push({ filename: file.path, score: 1, matches: [{ context }] });
      if (results.length === 20) break;
    }
    return results;
  }
  const file = vault.getFileByPath(path);
  if (operation === "create") {
    if (file || await vault.adapter.exists(path)) return "conflict";
    await vault.create(path, markdown);
    return "done";
  }
  if (!file || file.path !== path) return "conflict";
  const original = await vault.read(file);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(original));
  const version = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  if (operation === "read") return { path, markdown: original, version };
  if (operation !== "append" && operation !== "replace") return "failed";
  if (input.version !== version || file.path !== path) return "conflict";
  let state = "conflict";
  await vault.process(file, current => {
    if (file.path !== path || current !== original) return current;
    state = "done";
    return operation === "append" ? current + markdown : markdown;
  });
  return state;
}`;

type VaultRequest = Pick<ObsidianCredential["vaults"][number], "account" | "basePath"> & (
  { vaultId?: never } | { vaultId: string } & (
    { operation: "search"; query: string } | { operation: "read"; path: string } | ObsidianWrite
  )
);

async function invoke(input: VaultRequest, signal: AbortSignal) {
  const data = Buffer.from(JSON.stringify(input)).toString("base64");
  const code = `(${program})('${data}').then(JSON.stringify)`;
  const output = await cli(["vault=" + input.account, "eval", "code=" + code], signal);
  if (!output.startsWith("=> ")) throw new ObsidianConnectionError("OBSIDIAN_CLI_RESPONSE");
  let result: unknown;
  try {
    result = JSON.parse(output.slice(3));
  } catch {
    throw new ObsidianConnectionError("OBSIDIAN_CLI_RESPONSE");
  }
  if (result === "changed") throw new Error("OBSIDIAN_CONNECTION_CHANGED");
  return result;
}

export async function connectObsidian(signal: AbortSignal, selected?: string[], existing?: ObsidianCredential): Promise<ObsidianCredential> {
  const list = await cli(["vaults", "verbose"], signal);
  const vaults = list.split(/\r?\n/).map(line => {
    const match = /^([^\t]+)\t([^\t]+)$/.exec(line);
    if (!match) throw new ObsidianConnectionError("OBSIDIAN_VAULT_LIST");
    return { name: match[1], basePath: match[2], id: createHash("sha256").update(line).digest("hex") };
  });
  if (new Set(vaults.map(v => v.name.toLowerCase())).size !== vaults.length) {
    throw new ObsidianConnectionError("OBSIDIAN_VAULT_DUPLICATE", "changed");
  }
  const available = vaults.filter(v => !existing?.vaults.some(old => old.account === v.name || old.basePath === v.basePath));
  if (!selected && (existing || available.length > 1)) {
    throw new ObsidianConnectionError("OBSIDIAN_VAULT_AMBIGUOUS", "failed", available.map(({ name, id }) => ({ name, id })));
  }
  const targets = selected ? available.filter(v => selected.includes(v.id)) : available;
  if (!targets.length || (selected && targets.length !== selected.length)) {
    throw new ObsidianConnectionError("OBSIDIAN_VAULT_CHANGED", "changed");
  }
  const connected = [...(existing?.vaults ?? [])];
  for (const { name: account, basePath } of targets) {
    const result = await invoke({ account, basePath }, signal);
    const { vaultId } = z.object({ vaultId: z.string().min(1) }).parse(result);
    if (connected.some(v => v.vaultId === vaultId)) throw new ObsidianConnectionError("OBSIDIAN_VAULT_CHANGED", "changed");
    connected.push({ account, basePath, vaultId });
  }
  return { kind: "obsidian", account: connected.map(v => v.account).join(", "), vaults: connected };
}

function targetVault(credential: ObsidianCredential, name?: string) {
  const target = name ? credential.vaults.find(v => v.account === name) :
    credential.vaults.length === 1 ? credential.vaults[0] : undefined;
  if (!target) throw new ObsidianConnectionError("OBSIDIAN_VAULT_REQUIRED", "changed");
  return target;
}

export async function readObsidian(credential: ObsidianCredential, path: string, signal: AbortSignal, vault?: string) {
  if (!obsidianNotePath.safeParse(path).success) throw new Error("OBSIDIAN_PATH");
  const target = targetVault(credential, vault);
  const result = await invoke({ ...target, operation: "read" as const, path }, signal);
  const note = z.object({ path: z.literal(path), markdown: z.string().max(96_000), version: z.string().regex(/^[a-f0-9]{64}$/) }).parse(result);
  return { ...note, vault: target.account };
}

export async function writeObsidian(credential: ObsidianCredential, change: ObsidianWrite, signal: AbortSignal) {
  if (!obsidianNotePath.safeParse(change.path).success) throw new Error("OBSIDIAN_PATH");
  const target = targetVault(credential, change.vault);
  try {
    const result = await invoke({ ...target, ...change }, signal);
    return result === "done" || result === "conflict" ? result : "unknown";
  } catch (error) {
    if (error instanceof Error && error.message === "OBSIDIAN_CONNECTION_CHANGED") throw error;
    return "unknown";
  }
}

export const obsidianProvider: ConnectProvider = {
  async inspect() { return "ready"; },
  connectVault: connectObsidian,
  async tools(_app, credential) {
    if (credential.kind !== "obsidian") throw new ConnectError("reauthorize");
    const names = credential.vaults.map(v => v.account);
    const vault = z.enum(names);
    return [
      { name: "search_obsidian_notes", description: "Search local Obsidian Markdown notes.",
        inputSchema: z.toJSONSchema(searchInput) },
      { name: "read_obsidian_note", description: "Read a vault-relative Markdown note and return its version.",
        inputSchema: z.toJSONSchema(readInput.extend({ vault: names.length > 1 ? vault : vault.optional() })) },
    ];
  },
  async read(_app, credential, name, args, { signal }) {
    if (credential.kind !== "obsidian") throw new ConnectError("reauthorize");
    try {
      if (name === "read_obsidian_note") {
        const input = readInput.safeParse(args);
        if (!input.success) throw new Error("CONNECT_INVALID_ARGUMENTS");
        return await readObsidian(credential, input.data.path, signal, input.data.vault);
      }
      const input = searchInput.safeParse(args);
      if (!input.success) throw new Error("CONNECT_INVALID_ARGUMENTS");
      const hits = [];
      for (const target of credential.vaults) {
        const result = await invoke({ ...target, operation: "search" as const, query: input.data.query }, signal);
        hits.push(...searchResult.parse(result).map(hit => ({ ...hit, vault: target.account })));
      }
      return hits;
    } catch (error) {
      if (error instanceof Error && error.message === "OBSIDIAN_CONNECTION_CHANGED") throw new ConnectError("reauthorize");
      throw error;
    }
  },
};
