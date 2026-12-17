import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const obsidianNotePath = z.string().max(1024).refine(
  (path) => /\.md$/i.test(path) && !/[\\\x00-\x1f\x7f:*?"<>|]/.test(path) &&
    path.split("/").every((part) => part.trim() === part && !!part && !part.startsWith(".") && !part.endsWith(".")),
  "Use a vault-relative Markdown path",
);

export const obsidianNoteVersion = z.string().regex(/^(?:[A-Za-z0-9:_-]{1,256}|"[A-Za-z0-9:_-]{1,256}")$/);
const proposedNote = { vault: z.string().min(1).optional(), path: obsidianNotePath, markdown: z.string().max(24_000).refine((value) => !value.includes("\0")) };
export const obsidianWrite = z.discriminatedUnion("operation", [
  z.strictObject({ ...proposedNote, operation: z.literal("create") }),
  z.strictObject({ ...proposedNote, operation: z.enum(["append", "replace"]), version: obsidianNoteVersion }),
]);
export type ObsidianWrite = z.infer<typeof obsidianWrite>;

export const obsidianReviewKind = "bot-obsidian-review";
export const obsidianReviewCard = z.object({ id: z.uuid(), change: obsidianWrite });
export const obsidianReviewState = z.enum(["pending", "done", "cancelled", "conflict", "unknown", "observed", "connection_changed", "failed"]);
export type ObsidianReviewState = z.infer<typeof obsidianReviewState>;

export const obsidianReviewRpc = defineRpc({
  name: "obsidian-review",
  input: z.object({ action: z.enum(["status", "confirm", "cancel"]), id: z.uuid(), agentId: z.string().min(1) }),
  output: z.object({ state: obsidianReviewState.optional() }),
});

export const obsidianConnectionIssue = z.enum(["missing", "disabled", "timeout", "changed", "failed"]);
export type ObsidianConnectionIssue = z.infer<typeof obsidianConnectionIssue>;
