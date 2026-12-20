import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { Switch, View } from "react-native";
import type { BotAgentConfig, ManualBotAgent } from "../shared/bots";
import { agentChoices, modelChoices, modelThinking, providerLabel, useAgentModes, useAgentOptions, useAgentProviders } from "./agent-options";
import type { AssistantData } from "./data";
import { Button, Disclosure, ErrorDescription, ModalLoading, ModalText, ReviewControlReveal, row, useFieldLayout, useUiMetrics, type Theme } from "./ui";
import type { agentConfigErrorField } from "./review-content";
import { AgentModelSelect, Select, type SelectProps } from "./rnr/select";

type Choice<Value extends string = string> = { value: Value; label: string };
type SelectField<Value extends string = string> = {
  key: string; label: string; value: Value; choices: readonly Choice<Value>[]; change(value: Value): void; disabled?: boolean;
};
type ToggleField = { key: string; label: string; toggle: boolean; change(value: boolean): void };
type ControlField = SelectField | ToggleField;

export function agentConfigSummary(config: BotAgentConfig | null | undefined, hostDefault: string, modelLabel?: string, profileName?: string, narrow = false) {
  if (!config) return hostDefault;
  if ("profileId" in config) return profileName ?? config.profileId;
  const provider = providerLabel(config.provider);
  const model = modelLabel ?? config.model;
  const identity = narrow ? [model, provider] : [provider, model];
  return [...identity, config.thinkingOptionId, config.modeId].filter(Boolean).join(" · ");
}

export function BotAgentSettings({ theme, data, id, hostId, config: selection, onChange, pending = data.pending, focusRequest, issue, title, defaultsHint, unavailableHint }: {
  theme: Theme; data: AssistantData; id?: string; hostId?: string; config?: BotAgentConfig | null;
  onChange(value: BotAgentConfig | null): void; pending?: boolean; focusRequest?: number; title?: string; defaultsHint?: string; unavailableHint?: string;
  issue?: { field: NonNullable<ReturnType<typeof agentConfigErrorField>>; text: string };
}) {
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<string>();
  const failedControl = useRef<View>(null);
  const revealControl = useContext(ReviewControlReveal);
  const focusedRequest = useRef(0);
  const errorId = useId();
  useLayoutEffect(() => {
    if (!focusRequest) return;
    setExpanded(true);
    setOpen(undefined);
  }, [focusRequest]);
  const { t } = data;
  const { target } = useUiMetrics();
  const { narrow, onLayout } = useFieldLayout();
  const providers = useAgentProviders(data, expanded || Boolean(selection && (unavailableHint || "profileId" in selection)), hostId, id);
  const profiles = providers.data?.profiles ?? [];
  const reference = selection && "profileId" in selection ? selection : undefined;
  const profile = profiles.find(({ id }) => id === reference?.profileId);
  const config = selection && "provider" in selection ? selection : undefined;
  const lastManual = useRef<ManualBotAgent | null>(config ?? null);
  const missingProfile = reference && providers.isSuccess && !providers.data?.profilesUnavailable && !profile
    ? t("agentProfileUnavailable") : undefined;
  const available = providers.data?.providers ?? [];
  const provider = config?.provider ?? "";
  const providerChoices = provider && !available.includes(provider) ? [provider, ...available] : available;
  const checked = unavailableHint && profile?.provider ? { provider: profile.provider, model: profile.model } : config;
  const options = useAgentOptions(data, Boolean(unavailableHint && checked) || ((expanded || Boolean(config?.model)) && !reference),
    checked ?? (available[0] ? { provider: available[0] } : undefined), hostId, id);
  const { models = [], controls, options: effective } = options.data ?? {};
  const unavailable = missingProfile ?? (unavailableHint && checked && (
    providers.data?.availableProviders?.includes(checked.provider) === false || options.isError ||
    (options.isSuccess && !models.some(({ id, aliases }) => !checked.model || id === checked.model || aliases?.includes(checked.model)))
  ) ? unavailableHint : undefined);
  const modes = useAgentModes(data, expanded && !reference, provider, hostId, id).data ?? [];
  const fallback = { value: "", label: t("agentDefault") };
  const disabled = !config || pending;
  const thinking = modelThinking(models, config?.model);
  const fields: ControlField[] = [
    { key: "provider", label: t("botProvider"), value: provider,
      choices: [{ value: "", label: t("hostDefault") }, ...providerChoices.map((value) => ({ value, label: providerLabel(value) }))],
      disabled: pending || !providers.isSuccess,
      change: (value: string) => onChange(value ? { provider: value } : null) },
    { key: "model", label: t("scheduleModel"), value: config?.model ?? "", choices: [fallback, ...modelChoices(models)],
      disabled: disabled || !models.length,
      change: (model: string) => config && onChange({ ...config, model: model || undefined, thinkingOptionId: undefined, options: undefined }) },
    { key: "thinking", label: t("scheduleThinking"), value: config?.thinkingOptionId ?? "", choices: [fallback, ...agentChoices(thinking)],
      disabled: disabled || !thinking.length,
      change: (thinkingOptionId: string) => config && onChange({ ...config, thinkingOptionId: thinkingOptionId || undefined }) },
  ];
  if (modes.length || config?.modeId) {
    fields.push({ key: "mode", label: t("schedulePermissions"), value: config?.modeId ?? "", choices: [{ value: "", label: t("agentModeDefault") }, ...agentChoices(modes)],
      disabled, change: (modeId: string) => config && onChange({ ...config, modeId: modeId || undefined }) });
  }
  if (config) {
    for (const control of controls ?? []) {
      const value = config.options?.[control.key] ?? effective?.[control.key] ?? control.defaultValue;
      function update(option: string | boolean) {
        onChange({ ...config!, options: { ...config!.options, [control.key]: option } });
      }
      const key = "option:" + control.key;
      fields.push(control.type === "toggle" ? { key, label: control.label, toggle: value === true, change: update }
        : { key, label: control.label, value: typeof value === "string" ? value : "", choices: control.choices,
          disabled: pending || !control.choices.length, change: update });
    }
  }
  const hint = modes.find(({ id }) => id === config?.modeId)?.description;
  const failed = providers.isError || providers.data?.profilesUnavailable || (Boolean(config) && (options.isError || (options.isSuccess && !controls)));
  const loading = providers.isLoading || (Boolean(config) && options.isPending);
  const failedKey = issue?.field === "options"
    ? fields.find((field) => !("toggle" in field) && field.key.startsWith("option:"))?.key ?? "provider"
    : issue?.field;
  const failedField = fields.find((field): field is SelectField => !("toggle" in field) && field.key === failedKey);
  const canFocus = failedField && !failedField.disabled;
  useLayoutEffect(() => {
    const control = failedControl.current;
    if (!expanded || !issue || !focusRequest || focusRequest === focusedRequest.current || !control) return;
    revealControl?.(control, !!canFocus);
    if (canFocus) focusedRequest.current = focusRequest;
  }, [expanded, focusRequest, canFocus, issue?.field, issue?.text, revealControl]);
  return <View onLayout={onLayout}>
    <Disclosure narrow={narrow} theme={theme} icon="SlidersHorizontal" title={title ?? t("botAdvanced")}
      summary={agentConfigSummary(selection, t("hostDefault"),
        modelChoices(models).find(({ value }) => value === config?.model)?.label, profile?.name, narrow)}
      summaryError={expanded && unavailableHint ? undefined : unavailable} compactSummary expanded={expanded}
      onToggle={() => { setExpanded(!expanded); setOpen(undefined); }}>
      <AgentModelSelect theme={theme} labels={{ field: t("agentModelConfig"), manual: t("agentManualModel") }}
        profiles={profiles} profileId={reference?.profileId} pending={pending} unavailable={unavailable}
        onChange={(value) => {
          if (!reference) lastManual.current = config ?? null;
          onChange(value ?? lastManual.current);
          setOpen(undefined);
        }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 10, rowGap: 12 }}>
          {fields.map((field) => <View key={field.key} style={{ flexBasis: narrow ? "100%" : "45%", flexGrow: 1, minWidth: 0, gap: 8 }}>
            <ModalText theme={theme} strong size="caption">{field.label}</ModalText>
            {"toggle" in field ? <View style={{ minHeight: target, justifyContent: "center", alignItems: "flex-start" }}>
              <Switch value={field.toggle} disabled={pending} onValueChange={field.change} accessibilityLabel={field.label}
                trackColor={{ false: theme.colors.surface2, true: theme.colors.accent }} />
            </View> : <AgentSelect {...{ field, theme }} expanded={open === field.key}
              controlRef={failedKey === field.key ? failedControl : undefined}
              descriptionId={failedKey === field.key ? errorId : undefined}
              error={failedKey === field.key ? issue?.text : undefined}
              onToggle={() => setOpen(open === field.key ? undefined : field.key)} onClose={() => setOpen(undefined)} />}
          </View>)}
          {!narrow && fields.length % 2 === 1 && <View style={{ flexBasis: "45%", flexGrow: 1 }} />}
        </View>
      </AgentModelSelect>
      {loading && <ModalLoading theme={theme} label={t("loading")} />}
      {failed && <View style={{ ...row, flexWrap: "wrap" }}>
        <ModalText theme={theme} muted size="caption">{t("botOptionsUnavailable")}</ModalText>
        <Button theme={theme} label={t("retry")} outline onPress={() => {
          void providers.refetch();
          if (checked) void options.refetch();
        }} />
      </View>}
      {hint && <ModalText theme={theme} muted size="caption">{hint}</ModalText>}
      <ModalText theme={theme} muted size="caption">{defaultsHint ?? t("botScheduleDefaults")}</ModalText>
      {issue && <ErrorDescription id={errorId} text={issue.text} />}
    </Disclosure>
  </View>;
}

export function AgentSelect<Value extends string>({ field, ...props }:
  Omit<SelectProps<Value>, "label" | "value" | "choices" | "disabled" | "onChange"> & { field: SelectField<Value> }) {
  return <Select {...props} label={field.label} value={field.value} choices={field.choices}
    disabled={field.disabled} onChange={field.change} />;
}
