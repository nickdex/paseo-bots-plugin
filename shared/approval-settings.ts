import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { globalContextValue } from "./global-context";
export const defaultMemoryExtractorModel = "omp/opencode-go/deepseek-v4.1-flash";

export const approvalSettings = defineSettings({
  id: "approvals",
  scope: "host",
  version: 1,
  schema: z.object({
    approveTaskChanges: z.boolean().default(true),
    approveMcpChanges: z.boolean().default(true),
    autoExtractMemories: z.boolean().default(true),
    memoryExtractorModel: z.string().trim().min(1).max(240).default(defaultMemoryExtractorModel),
    globalContext: globalContextValue.optional(),
  }),
});
