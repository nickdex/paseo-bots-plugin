import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { connectLocale } from "./connect.ts";
import { minutesLanguage, minutesOutput } from "./minutes-language.ts";

export const meetingEnvironment = z.enum(["online", "offline"]);
export const meetingMode = z.enum(["listen", "called", "join"]);
export const meetingState = z.enum(["draft", "cancelled", "checking", "active", "interrupted", "stopping", "stopFailed", "paused", "done"]);
export const meetingIssue = z.enum(["busy", "disconnected", "unsupported", "model", "permission", "source", "binding", "interrupted", "stop", "stale"]);
const version = z.int().nonnegative();
export const meetingAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), version, environment: meetingEnvironment, mode: meetingMode, language: minutesLanguage.optional() }),
  z.object({ action: z.literal("language"), version, language: minutesLanguage }),
  z.object({ action: z.literal("mode"), version, mode: meetingMode }),
  z.object({ action: z.enum(["reconnect", "cancel", "pause", "resume", "end", "retryStop", "recover", "recheck", "reset"]), version }),
]);
const evidence = z.object({ segment: z.int().positive(), line: z.int().positive(), elapsedMs: z.int().nonnegative(), text: z.string(), original: z.string().optional() });
const gaps = z.array(z.object({ from: z.number(), to: z.number() }).nullable()).optional();
const item = z.strictObject({ label: z.string().trim().min(1).max(60), text: z.string().trim().min(1).max(1200), seq: z.int().positive() });
const topic = z.strictObject({ heading: z.string().trim().min(1).max(160), items: z.array(item).min(1).max(20) });
export const meetingNotes = z.strictObject({ title: z.string().trim().min(1).max(160), topics: z.array(topic).min(1).max(20) });
export type MeetingNotes = z.infer<typeof meetingNotes>;
export const meetingRecap = z.object({
  notes: meetingNotes.optional(), times: z.array(version).optional(),
  meetingId: z.uuid(), hasText: z.boolean().optional(), originalMissing: z.boolean().optional(), availableFrom: z.int().positive().optional(), gaps, output: minutesOutput, elapsedMs: z.number(),
  pauses: z.array(z.object({ from: z.number(), to: z.number() })), gap: z.boolean(),
});
export const meetingSnapshot = z.object({
  device: z.string().optional(), resuming: z.boolean().optional(),
  id: z.uuid(), version, name: z.string(), host: z.string(), environment: meetingEnvironment, mode: meetingMode,
  state: meetingState, remoteMissing: z.boolean().optional(), originalMissing: z.boolean().optional(), availableFrom: z.int().positive().optional(), language: minutesLanguage, recovered: z.boolean(), stopRetries: z.int().nonnegative(), issue: meetingIssue.optional(), simulated: z.boolean(), connected: z.boolean().optional(),
  canReconnect: z.boolean().optional(), published: z.boolean().optional(), gaps, gap: z.boolean(), elapsedMs: z.number(), listener: z.enum(["starting", "listening", "interrupted", "finished"]).optional(), recap: meetingRecap.optional(),
});
export const meetingCard = z.object({ id: z.uuid() });
export const meetingCardKind = "bot-minutes-meeting";
export const meetingRecapKind = "bot-minutes-recap";
export const meetingRpc = defineRpc({
  name: "bot-minutes-meeting",
  input: z.union([
    meetingCard.extend({ agentId: z.string().min(1), control: meetingAction.optional(), locale: connectLocale.optional(),
      read: z.object({ afterSeq: version, beforeSeq: z.int().positive().optional(), limit: z.int().min(1).max(100) }).optional() }),
    z.strictObject({ replayDraft: z.literal(true), agentId: z.string().min(1), environment: meetingEnvironment.optional(), mode: meetingMode.optional() }),
  ]),
  output: z.object({ meeting: meetingSnapshot.optional(), transcript: z.object({
    lines: z.array(evidence.extend({ seq: z.int().positive() })), nextSeq: version, hasMore: z.boolean(), hasEarlier: z.boolean(), gaps, gap: z.boolean(),
  }).optional() }),
});
export type MeetingAction = z.infer<typeof meetingAction>;
export type MeetingSnapshot = z.infer<typeof meetingSnapshot>;
export type MeetingRecap = z.infer<typeof meetingRecap>;
