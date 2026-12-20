import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { botAgentConfig } from "./bots";
import { globalContextValue } from "./global-context";

export const approvalSettings = defineSettings({
  id: "approvals",
  scope: "host",
  version: 1,
  schema: z.object({
    approveTaskChanges: z.boolean().default(true),
    approveMcpChanges: z.boolean().default(true),
    autoExtractMemories: z.boolean().default(true),
    memoryExtractorModel: z.preprocess((value) => {
      if (typeof value !== "string") return value;
      const [provider, ...model] = value.trim().split("/");
      return value.trim() ? { provider, model: model.join("/") } : null;
    }, botAgentConfig.nullable().default(null)),
    globalContext: globalContextValue.optional(),
  }),
});
