import type { PaseoAgent, PaseoAgentConfig, PaseoApi, PaseoProviderActions } from "@getpaseo/client";
import type { BotAgentConfig, ManualBotAgent, TaskAgent } from "../shared/bots";

export type PreferredAgentConfig = {
  provider: string;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
};

type ProviderCatalog = Pick<PaseoProviderActions, "listAvailable" | "listModels"> &
  Partial<Pick<PaseoProviderActions, "listModes">>;

export function preferredAgentConfig(
  agent?: Pick<PaseoAgent, "provider" | "model" | "thinkingOptionId" | "effectiveThinkingOptionId" | "currentModeId" | "runtimeInfo"> | null,
): PreferredAgentConfig | null {
  if (!agent?.provider) return null;
  return {
    provider: agent.provider,
    model: agent.runtimeInfo?.model ?? agent.model ?? null,
    thinkingOptionId: agent.effectiveThinkingOptionId ?? agent.runtimeInfo?.thinkingOptionId ?? agent.thinkingOptionId ?? null,
    modeId: agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null,
  };
}

async function pickModelConfig(
  providers: ProviderCatalog,
  provider: string,
  cwd: string,
  preferred?: PreferredAgentConfig | null,
): Promise<PaseoAgentConfig | null> {
  const { models, error } = await providers.listModels(provider, { cwd });
  if (error) return null;
  const selectable = models?.filter((model) => model.isSelectable !== false);
  if (!selectable?.length) return null;
  const requested = preferred?.model?.trim();
  const model = (requested
    ? selectable.find((item) => item.id === requested || item.aliases?.includes(requested))
    : undefined) ?? selectable.find((item) => item.isDefault) ?? selectable[0];
  if (!model) return null;
  const config: PaseoAgentConfig = { provider: `${provider}/${model.id}` };
  if (preferred) {
    const thinking = preferred.thinkingOptionId?.trim();
    if (thinking && model.thinkingOptions?.some((item) => item.id === thinking)) {
      config.thinkingOptionId = thinking;
    }
    const mode = preferred.modeId?.trim();
    if (mode && providers.listModes) {
      const { modes, error: modesError } = await providers.listModes(provider, { cwd });
      if (!modesError && modes?.some((item) => item.id === mode)) {
        config.modeId = mode;
      }
    }
  }
  return config;
}

export async function selectAgentConfig(
  providers: ProviderCatalog,
  cwd: string,
  preferred?: PreferredAgentConfig | null,
): Promise<PaseoAgentConfig> {
  const catalog = await providers.listAvailable();
  if (!catalog.error) {
    if (preferred?.provider && catalog.providers.some((item) => item.provider === preferred.provider && item.available)) {
      const config = await pickModelConfig(providers, preferred.provider, cwd, preferred);
      if (config) return config;
    }
    for (const { provider, available } of catalog.providers) {
      if (!available) continue;
      const config = await pickModelConfig(providers, provider, cwd);
      if (config) return config;
    }
  }
  throw new Error("BOT_AGENT_UNAVAILABLE");
}

type BotCatalog = ProviderCatalog & Pick<PaseoProviderActions, "listControls">;

async function validateModel(
  providers: Pick<ProviderCatalog, "listModels">, cwd: string, candidate: TaskAgent, required: boolean, catalogError = "BOT_MODEL_UNAVAILABLE",
) {
  const { models, error } = await providers.listModels(candidate.provider, { cwd });
  const selectable = models?.filter((item) => item.isSelectable !== false) ?? [];
  const model = candidate.model
    ? selectable.find((item) => item.id === candidate.model || item.aliases?.includes(candidate.model!))
    : selectable.find((item) => item.isDefault) ?? selectable[0];
  if (error) throw new Error(catalogError);
  if (!model && (required || candidate.model)) throw new Error("BOT_MODEL_UNAVAILABLE");
  if (candidate.thinkingOptionId && !model?.thinkingOptions?.some((item) => item.id === candidate.thinkingOptionId)) {
    throw new Error("BOT_THINKING_UNAVAILABLE");
  }
  return model;
}

export async function validateTaskAgent(providers: ProviderCatalog, candidate: TaskAgent, cwd: string) {
  const catalog = await providers.listAvailable();
  if (catalog.error || !catalog.providers.some(({ provider, available }) => provider === candidate.provider && available)) {
    throw new Error("TASK_AGENT_UNAVAILABLE");
  }
  if (!candidate.model && !candidate.thinkingOptionId) return;
  await validateModel(providers, cwd, candidate, false).catch(() => { throw new Error("TASK_AGENT_UNAVAILABLE"); });
}

export async function resolveBotConfig(providers: BotCatalog, cwd: string, saved: ManualBotAgent, retryCatalogErrors = false) {
  const catalog = await providers.listAvailable();
  if (catalog.error) throw new Error("BOT_AGENT_UNAVAILABLE");
  if (!catalog.providers.some((item) => item.available && item.provider === saved.provider)) {
    throw new Error("BOT_PROVIDER_UNAVAILABLE");
  }
  const model = await validateModel(providers, cwd, saved, true, retryCatalogErrors ? "BOT_AGENT_UNAVAILABLE" : undefined);
  const { modeId, thinkingOptionId, options } = saved;
  const config: PaseoAgentConfig = { provider: `${saved.provider}/${model!.id}` };
  if (modeId) {
    if (providers.listModes) {
      let result;
      try {
        result = await providers.listModes(saved.provider, { cwd });
      } catch {
        throw new Error("BOT_AGENT_UNAVAILABLE");
      }
      if (result?.error || !Array.isArray(result?.modes)) throw new Error("BOT_AGENT_UNAVAILABLE");
      if (!result.modes.some((item) => item.id === modeId)) throw new Error("BOT_MODE_UNAVAILABLE");
    }
    config.modeId = modeId;
  }
  if (thinkingOptionId) config.thinkingOptionId = thinkingOptionId;
  if (options && Object.keys(options).length) {
    const result = await providers.listControls({ provider: config.provider, cwd, modeId, thinkingOptionId, providerOptions: options });
    if (result.error || Object.entries(options).some(([key, value]) => !result.controls?.some((control) =>
      control.key === key && (control.type === "toggle" ? typeof value === "boolean" :
        control.choices.some((choice) => choice.value === value))))) {
      throw new Error("BOT_OPTIONS_UNAVAILABLE");
    }
    config.options = options;
  }
  return config;
}

export async function resolveAgentSelection(paseo: Pick<PaseoApi, "config" | "providers">, cwd: string,
  saved: BotAgentConfig, event = false, retryCatalogErrors = false): Promise<PaseoAgentConfig> {
  if (!("profileId" in saved)) return resolveBotConfig(paseo.providers, cwd, saved, retryCatalogErrors);
  const { config } = await paseo.config.get().catch(() => { throw new Error("BOT_AGENT_UNAVAILABLE"); });
  const profile = config.agentProfiles?.find(({ id }) => id === saved.profileId);
  if (!profile) throw new Error("BOT_PROFILE_UNAVAILABLE");
  if (event && !profile.model) throw new Error("BOT_MODEL_UNAVAILABLE");
  const { provider, model, thinkingOptionId, modeId, featureValues, options } = profile;
  const resolved = await resolveBotConfig(paseo.providers, cwd,
    { provider, model, thinkingOptionId, modeId }, retryCatalogErrors);
  const settings = { ...featureValues, ...options };
  if (Object.keys(settings).length) resolved.options = settings;
  return resolved;
}

export async function listAgentOptions(paseo: Pick<PaseoApi, "config" | "providers">, cwd: string, draft?: ManualBotAgent) {
  const { providers } = paseo;
  if (!draft) {
    const [result, settings] = await Promise.all([
      providers.listAvailable(), paseo.config.get().catch(() => undefined),
    ]);
    if (result.error) throw new Error("BOT_AGENT_UNAVAILABLE");
    return { providers: [...result.providers.filter(({ available }) => available), ...result.providers.filter(({ available }) => !available)]
        .map(({ provider }) => provider),
      availableProviders: result.providers.filter(({ available }) => available).map(({ provider }) => provider),
      profiles: (settings?.config.agentProfiles ?? []).map(({ id, name, provider, model, thinkingOptionId }) => ({ id, name, provider, model, thinkingOptionId })),
      profilesUnavailable: !settings };
  }
  const { provider, model, modeId, thinkingOptionId, options } = draft;
  const models = await providers.listModels(provider, { cwd });
  if (models.error) throw new Error("BOT_AGENT_UNAVAILABLE");
  const selectable = (models.models ?? []).filter((item) => item.isSelectable !== false).map((item) => {
    const source = item.metadata?.sourceLabel ?? item.metadata?.source ?? item.metadata?.provider;
    return { ...item, source: typeof source === "string" && source ? source : item.id };
  });
  const selected = model || (selectable.find((item) => item.isDefault) ?? selectable[0])?.id;
  if (!selected) return { models: selectable, controls: [] };
  const controls = await providers.listControls({
    provider: `${provider}/${selected}`, cwd, modeId, thinkingOptionId, providerOptions: options,
  }).catch(() => null);
  const publicOptions = Object.fromEntries((controls?.controls ?? []).flatMap(({ key }) => {
    const value = controls?.options?.[key];
    return typeof value === "boolean" || typeof value === "string" ? [[key, value]] : [];
  }));
  return { models: selectable,
    ...(controls && !controls.error && { controls: controls.controls ?? [], options: publicOptions }) };
}
