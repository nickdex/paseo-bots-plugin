import { settingsRpc } from "@getpaseo/plugin";
import { useRpc, useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { approvalSettings } from "../shared/approval-settings";
import { globalContextLimit, globalContextSettings } from "../shared/global-context";
import type { z } from "zod";
import { messages } from "./strings";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { modelChoices, providerLabel, useAgentOptions, useAgentProviders } from "./agent-options";
import { AgentModelSelect, SelectField } from "./rnr/select";
import { useAssistantData, type AssistantData } from "./data";
import { ConnectSettings } from "./connect";
import { Field, FieldRow, useFieldLayout, ModalText, Muted, row, wrapRow, SettingsTabs, ModalLoading } from "./ui";

type GeneralValues = z.output<typeof approvalSettings.schema>;

const readApprovals = settingsRpc(approvalSettings.id).read;
const approvalToggles = [
  { key: "approveTaskChanges", hint: "approveTaskChangesHint" },
  { key: "approveMcpChanges", hint: "approveMcpChangesHint" },
] as const;

function MemoryModel({ theme, host, data, value, onChange }: Pick<PluginSurfaceProps, "theme" | "host"> & {
  data: AssistantData; value: string; onChange(value: string): void;
}) {
  const { t } = data;
  const [profileId, setProfileId] = useState<string>();
  const [pendingProvider, setPendingProvider] = useState<string>();
  const providers = useAgentProviders(data, true, host.id);
  const available = providers.data?.availableProviders ?? [];
  const profiles = (providers.data?.profiles ?? []).filter(({ provider, model }) =>
    provider && available.includes(provider) && model);
  const [savedProvider, ...parts] = value.split("/");
  const provider = pendingProvider ?? savedProvider;
  const options = useAgentOptions(data, available.includes(provider), provider ? { provider } : undefined, host.id);
  const models = options.data?.models ?? [];
  const model = pendingProvider ? "" : parts.join("/");
  const selected = models.find(({ id, aliases }) => id === model || aliases?.includes(model));
  const failed = providers.isError || (available.includes(provider) && options.isError);
  const unavailable = provider && providers.isSuccess && (!available.includes(provider) || (options.isSuccess && !selected && !!model));
  const { narrow, onLayout } = useFieldLayout();
  const fields = <View onLayout={onLayout} style={{ gap: 12 }}>
    <FieldRow narrow={narrow}>
      <SelectField inline={!narrow} theme={theme} label={t("memoryExtractorModel")} value={provider}
        choices={[{ value: "", label: t("memoryModelAuto") }, ...available.map((id) => ({ value: id, label: providerLabel(id) }))]}
        onChange={(next) => {
          setProfileId(undefined);
          setPendingProvider(next && next !== savedProvider ? next : undefined);
          if (!next) onChange("");
        }} />
      {!!provider && <SelectField inline={!narrow} theme={theme} label={t("scheduleModel")} value={selected?.id ?? model}
        choices={modelChoices(models)} placeholder={t("eventSelectModel")} disabled={!models.length}
        onChange={(id) => { setProfileId(undefined); setPendingProvider(undefined); onChange(provider + "/" + id); }} />}
    </FieldRow>
    {failed && <SettingsAction label={t("botOptionsUnavailable")} actionLabel={t("retry")}
      onPress={() => void (providers.isError ? providers : options).refetch()} />}
    <Muted theme={theme}>{unavailable ? t("memoryModelUnavailable") : t("memoryExtractorModelHint")}</Muted>
  </View>;
  if (!profiles.length) return fields;
  return <AgentModelSelect theme={theme} labels={{ field: t("agentModelConfig"), manual: t("agentManualModel") }}
    profiles={profiles} profileId={profileId} prefillProfiles onChange={(reference) => {
      setProfileId(reference?.profileId);
      const profile = profiles.find(({ id }) => id === reference?.profileId);
      if (profile) {
        setPendingProvider(undefined);
        onChange(profile.provider + "/" + profile.model);
      }
    }}>
    {fields}
  </AgentModelSelect>;
}

function GeneralSettings({ theme, layout, host, data }: PluginSurfaceProps & { data: AssistantData }) {
  const { t } = useTranslation(messages);
  const settings = useSettings(approvalSettings);
  const previousContext = useSettings(globalContextSettings);
  const read = useRpc(readApprovals);
  const [draft, setDraft] = useState<{ changes: Partial<GeneralValues>; saveAt: number }>();
  const [contextText, setContextText] = useState<string>();
  const [savedContext, setSavedContext] = useState<string>();
  const flush = useRef<(() => void) | undefined>(undefined);
  const [pending, setPending] = useState<{ values: GeneralValues; done: Promise<boolean> }>();
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    flush.current = undefined;
    if (!draft || settings.status !== "ready" || reloading || settings.saveError) return;
    const changes = { ...draft.changes };
    if (changes.globalContext !== undefined) changes.globalContext = changes.globalContext.trim();
    const keys = Object.keys(changes) as (keyof GeneralValues)[];
    if (pending) {
      const queued = keys.filter((key) => changes[key] !== pending.values[key]);
      if (queued.length) flush.current = () => {
        void pending.done.then(async (ok) => {
          if (!ok) return;
          const latest = await read({});
          if (latest.status !== "ready") return;
          const values = approvalSettings.schema.parse(latest.values);
          const unchanged = queued.filter((key) => values[key] === pending.values[key]);
          if (!unchanged.length) return;
          const patch = Object.fromEntries(unchanged.map((key) => [key, changes[key]]));
          await settings.save({ ...values, ...patch }, latest.revision);
        }).catch(() => {});
      };
      return;
    }
    const commit = () => {
      clearTimeout(timer);
      flush.current = undefined;
      const clearSaved = () => setDraft((current) => {
        if (!current) return;
        const remaining = { ...current.changes };
        for (const key of keys) {
          if (remaining[key] === draft.changes[key]) delete remaining[key];
        }
        return Object.keys(remaining).length ? { ...current, changes: remaining } : undefined;
      });
      if (keys.every((key) => settings.values[key] === changes[key])) {
        clearSaved();
        return;
      }
      const values = { ...settings.values, ...changes };
      const done = settings.save(values, settings.revision);
      setPending({ values, done });
      void done.then((ok) => {
        setPending(undefined);
        if (!ok) return;
        if (changes.globalContext !== undefined) setSavedContext(changes.globalContext);
        clearSaved();
      });
    };
    const timer = setTimeout(commit, Math.max(0, draft.saveAt - Date.now()));
    flush.current = commit;
    return () => clearTimeout(timer);
  }, [draft, settings, reloading, read, pending]);

  useEffect(() => () => flush.current?.(), []);

  function edit(changes: Partial<GeneralValues>, delay = 0) {
    setDraft((current) => ({ changes: { ...current?.changes, ...changes }, saveAt: Date.now() + delay }));
  }

  if (settings.status === "loading" ||
      (settings.status === "ready" && settings.values.globalContext === undefined && previousContext.status === "loading")) {
    return <ModalLoading theme={theme} label={t("loading")} />;
  }
  if (settings.status !== "ready") return <SettingsAction label={t("failed")} actionLabel={t("retry")} onPress={settings.reload} />;
  if (settings.values.globalContext === undefined && previousContext.status !== "ready") {
    return <SettingsAction label={t("failed")} actionLabel={t("retry")} onPress={previousContext.reload} />;
  }

  const values = { ...settings.values, ...draft?.changes };
  const context = contextText ?? values.globalContext ?? (previousContext.status === "ready" ? previousContext.values.instructions : "");

  const editing = draft?.changes.globalContext !== undefined;
  const saved = !editing && savedContext === context.trim() && savedContext === settings.values.globalContext;
  const savingContext = editing && settings.saving && pending?.values.globalContext === context.trim();

  return <View style={{ gap: 16 }}>
    {settings.saveError && <SettingsAction label={t("generalSettingsSaveFailed")} actionLabel={t("retry")}
      onPress={() => {
        setReloading(true);
        void settings.reload().finally(() => {
          setDraft((current) => current && { ...current, saveAt: Date.now() });
          setReloading(false);
        });
      }} />}
    <View style={{ padding: layout.compact ? 12 : 16, borderRadius: 8, gap: 8, backgroundColor: theme.colors.surface2 }}>
      <View style={wrapRow}>
        <ModalText theme={theme} strong>{t("globalContext")}</ModalText>
        <View accessibilityLiveRegion="polite" style={{ ...row, gap: 4 }}>
          {savingContext && <Muted theme={theme}>{t("savingBot")}</Muted>}
          {saved && <>
            <Icon name="Check" size={14} color={theme.colors.statusSuccess} />
            <Muted theme={theme}>{t("reviewConfirmed")}</Muted>
          </>}
        </View>
      </View>
      <Field theme={theme} hideLabel label={t("globalContext")} placeholder={t("globalContextExample")} value={context}
        maxLength={globalContextLimit} multiline onChangeText={(globalContext) => {
          setContextText(globalContext);
          edit({ globalContext }, 500);
        }} onBlur={() => {
          setContextText(undefined);
          setDraft((current) => current && { ...current, saveAt: Date.now() });
        }} />
      <View style={{ ...wrapRow, alignItems: "flex-start" }}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180 }}>
          <Muted theme={theme}>{t("globalContextHint")}</Muted>
        </View>
        <View style={{ marginStart: "auto" }}><Muted theme={theme}>{context.length} / {globalContextLimit}</Muted></View>
      </View>
    </View>
    <SettingsSection title={t("approvals")}>
      <Muted theme={theme}>{t("approvalScope")}</Muted>
      <SettingsCard>
        {approvalToggles.map(({ key, hint }) => <SettingsSwitch key={key} label={t(key)}
          hint={t(hint)} value={values[key]}
          onValueChange={(value) => edit({ [key]: value })} />)}
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title={t("memory")}>
      <SettingsCard>
        <SettingsSwitch label={t("autoExtractMemories")} hint={t("autoExtractHint")} value={values.autoExtractMemories}
          onValueChange={(autoExtractMemories) => edit({ autoExtractMemories })} />
        <View style={{ padding: layout.compact ? 12 : 16 }}>
          <MemoryModel theme={theme} host={host} data={data} value={values.memoryExtractorModel ?? ""}
            onChange={(memoryExtractorModel) => edit({ memoryExtractorModel })} />
        </View>
      </SettingsCard>
    </SettingsSection>
  </View>;
}

export function BotPluginSettings(props: PluginSurfaceProps & { mailInitially?: boolean }) {
  const { theme, host, mailInitially } = props;
  const data = useAssistantData();
  const { t } = data;
  const [mail, setMail] = useState(!!mailInitially);
  useEffect(() => { if (mailInitially) setMail(true); }, [mailInitially]);
  return <View style={{ gap: 16 }}>
    <SettingsTabs theme={theme} accessibilityLabel={t("pluginSettings")} tabs={["pluginBasics", "connectApps"] as const}
      selected={mail ? "connectApps" : "pluginBasics"} label={t} onSelect={(value) => setMail(value === "connectApps")} />
    <View role="tabpanel" style={mail ? { display: "none" } : undefined}>
      <GeneralSettings data={data} key={host.id} {...props} />
    </View>
    {mail && <View role="tabpanel" style={{ paddingBottom: 16 }}>
      <ConnectSettings key={host.id + String(mailInitially)} theme={theme} hostId={host.id} mailInitially={!!mailInitially} />
    </View>}
  </View>;
}
