import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep, isAbsolute } from "node:path";
import { z } from "zod";
import { graphPage, graphRequest } from "./mail-graph.ts";

export const MiB = 1024 * 1024;
export type MailTarget = { kind: "imap"; uid: number; validity: string } | { kind: "graph"; id: string };
export type FilePart = { id: string; name: string; type: string; size?: number; unsupported?: boolean };
export type MailFile = {
  name: string; content: Buffer; source: "workspace" | "mail" | "upload";
  origin?: { connectionId: string; folder: string; capability: "read" | "event"; generation: string };
};
export const digest = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");

export function filename(value: string) {
  const name = basename(value.replaceAll("\\", "/")).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return name.replace(/^\.+/, "") || "attachment";
}

export async function readBytes(stream: AsyncIterable<Uint8Array>, limit: number, expected?: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error("MAIL_ATTACHMENT_LIMIT");
    chunks.push(Buffer.from(chunk));
  }
  if (expected !== undefined && expected !== size) throw new Error("MAIL_ATTACHMENT_INCOMPLETE");
  return Buffer.concat(chunks, size);
}

export async function workspaceAttachment(cwd: string, path: string, limit: number, privateRoot?: string): Promise<MailFile> {
  if (!isAbsolute(cwd) || !path || /^[a-z]+:\/\//i.test(path)) throw new Error("MAIL_ATTACHMENT_PATH");
  if (!(await lstat(cwd).catch(() => null))?.isDirectory()) throw new Error("MAIL_ATTACHMENT_PATH");
  const root = await realpath(cwd);
  const file = resolve(root, path);
  const local = relative(root, file);
  if (privateRoot && file.startsWith(privateRoot + sep)) throw new Error("MAIL_ATTACHMENT_PATH");
  if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local) ||
      await realpath(file).catch(() => null) !== file) throw new Error("MAIL_ATTACHMENT_PATH");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Error("MAIL_ATTACHMENT_PATH"); });
  try {
    const info = await handle.stat();
    const current = await lstat(file);
    if (!info.isFile() || current.ino !== info.ino || current.dev !== info.dev || await realpath(file) !== file) throw new Error("MAIL_ATTACHMENT_PATH");
    if (info.size > limit) throw new Error("MAIL_ATTACHMENT_LIMIT");
    const content = await readBytes(handle.createReadStream({ autoClose: false }), limit, info.size);
    return { name: filename(file), source: "workspace", content };
  } finally { await handle.close(); }
}

export async function saveAttachment(root: string, agentId: string, file: MailFile) {
  const dir = join(root, "mail", "downloads", digest(agentId), randomUUID());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, filename(file.name));
  await writeFile(path, file.content, { flag: "wx", mode: 0o600 });
  return { path, name: file.name, size: file.content.length };
}

const graphFiles = graphPage(z.object({
  id: z.string().min(1), name: z.string().nullish(), contentType: z.string().nullish(), size: z.number().int().nonnegative().optional(),
  isInline: z.boolean().optional(), "@odata.type": z.string(),
}));

export async function graphAttachments(url: string, access: string) {
  const parts: FilePart[] = [];
  let next: string | undefined = url + "/attachments?$select=id,name,contentType,size,isInline";
  while (next) {
    const page = graphFiles.parse(await (await graphRequest(next, access)).json());
    for (const item of page.value) {
      if (item.isInline) continue;
      parts.push({ id: item.id, name: filename(item.name ?? ""), type: item.contentType ?? "application/octet-stream",
        size: item.size, unsupported: item["@odata.type"] !== "#microsoft.graph.fileAttachment" });
    }
    next = page["@odata.nextLink"];
  }
  return parts;
}
