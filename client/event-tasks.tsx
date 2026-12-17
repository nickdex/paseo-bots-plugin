import { useCallback, useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { copyText, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, View } from "react-native";
import type { MailTrigger } from "../shared/mail";
import { filterDescription, filterSummary, MailboxFields, mailboxLabel, MailFilterEditor, MailPreview, mailStatusLabel, useMail, useMailFilterEditor, useMailPreview } from "./mail-settings";
import type { BotAgentConfig } from "../shared/bots";
import { eventTaskConfig, eventTrigger, type EventTask, type EventTaskConfig, type EventTaskMutation } from "../shared/event-tasks";
import { agentChoices, providerLabel, useAgentProviders, useEventAgentChoice, useEventAgentOptions, type AgentChoice } from "./agent-options";
import { AgentModelSelect, SelectField, Select as SharedSelect } from "./rnr/select";
import { useAssistantData, type AssistantData } from "./data";
import { ActionBar, Button, CollectionRow, Disclosure, FormCard, TextAction, ConfirmDelete, ErrorDescription, Field, FieldGroup, FieldRow, ReadField, Message, ModalDismiss, ModalLoading, ModalState, ModalText, Muted, Tooltip, useFieldLayout, useUiMetrics, wrapRow, type Theme } from "./ui";

type Trigger = EventTaskConfig["trigger"];
type Props = { id: string; hostId?: string; theme: Theme; data: AssistantData };
export const eventSourceLabel = { webhook: "eventWebhook", github: "eventGitHub", paseo: "eventPaseo", email: "mailSource" } as const;
export const eventLabel = { request: "eventRequest", pull_request: "eventPr", issues: "eventIssue", turn_finished: "eventTurn", message_received: "mailReceived" } as const;
const sourceEvents = {
  webhook: ["request"], github: ["pull_request", "issues"], paseo: ["turn_finished"], email: ["message_received"],
} as const;

export function eventTriggerLabel(trigger: Trigger, t: AssistantData["t"]) {
  return [t(eventSourceLabel[trigger.source]), "repository" in trigger && trigger.repository, t(eventLabel[trigger.event])].filter(Boolean).join(" · ");
}

function status(task: EventTask) {
  if (task.blocked) return "eventBlocked";
  if (!task.enabled) return "eventPaused";
  if (task.trigger.source === "paseo") return "eventReady";
  if (task.trigger.source === "email") return mailStatusLabel[task.mailStatus ?? "reconnecting"];
  return task.receivedAt ? "eventReceiving" : "eventWaiting";
}

export function useEventTasks({ data, id, hostId }: Pick<Props, "id" | "hostId" | "data">, enabled = true) {
  return useQuery({
    queryKey: ["assistants", id, "event-tasks", hostId, "local"], enabled, retry: false,
    queryFn: async () => (await data.call({ op: "tasks", id, hostId, change: { action: "list", kind: "event_trigger" } })).eventTriggers ?? [],
    refetchInterval: 8_000,
  });
}

export function EventTaskList(props: Props & { onEdit(task?: EventTask): void; onConnect(taskId: string): void }) {
  const { data, id, hostId, theme, onEdit, onConnect } = props;
  const { t } = data;
  const tasks = useEventTasks({ data, id, hostId });
  const profiles = useAgentProviders(data, !!tasks.data?.some(({ agent }) => "profileId" in agent), hostId, id).data?.profiles;
  const emailTasks = (tasks.data ?? []).flatMap(({ trigger }) => trigger.source === "email" ? [trigger] : []);
  const mail = useMail(props, emailTasks.length > 0);
  const empty = tasks.isSuccess && !tasks.data.length;
  const create = <Button theme={theme} primary label={t("eventCreate")} icon="Plus" onPress={() => onEdit()} />;
  return <View style={{ gap: 12 }}>
    <View style={{ ...wrapRow, justifyContent: "flex-end", gap: 12 }}>
      {!empty && create}
    </View>
    {tasks.isPending ? <ModalLoading theme={theme} label={t("loading")} />
      : tasks.isError ? <ModalState theme={theme} icon="CircleAlert" text={data.label(tasks.error)} error>
        <Button theme={theme} primary label={t("retry")} onPress={() => void tasks.refetch()} />
      </ModalState>
      : !tasks.data.length ? <ModalState theme={theme} text={t("eventEmpty")} icon="Zap">{create}</ModalState>
      : <View>{tasks.data.map((task, index) => {
        const trigger = task.trigger;
        const mailbox = trigger.source === "email" ? mail.connections.find(({ id }) => id === trigger.connectionId) : undefined;
        const folder = trigger.source === "email" ? mailbox?.folders.find(({ id }) => id === trigger.folder) : undefined;
        const mailboxMissing = trigger.source === "email" && mail.query.isSuccess && !mailbox;
        const duplicate = trigger.source === "email" && emailTasks.filter((other) =>
          other.connectionId === trigger.connectionId && other.folder === trigger.folder).length > 1;
        const details = duplicate && trigger.source === "email" ? filterDescription(t, trigger.filters) : "";
        const title = trigger.source === "email"
          ? [mailbox ? mailboxLabel(mailbox) : mailboxMissing ? t("mailAccountUnavailable") : t("mailReceived"),
            folder?.name ?? (mailbox ? t("mailFolderUnavailable") : undefined)].filter(Boolean).join(" · ")
          : eventTriggerLabel(trigger, t);
        const accessibleTitle = [title, details].filter(Boolean).join(" · ");
        const state = task.enabled && !task.blocked && (mailboxMissing || mailbox?.status === "reauthorize") ? "mailReauthorize"
          : task.enabled && !task.blocked && mailbox?.status === "reconnecting" ? "mailReconnecting" : status(task);
        const connect = (trigger.source === "webhook" || trigger.source === "github") &&
          <TextAction theme={theme} underline label={t("eventConnect")} accessibleLabel={accessibleTitle + " · " + t("eventConnect")} onPress={() => onConnect(task.id)} />;
        return <CollectionRow key={task.id} {...{ theme, title, index }} body={details} strong
          meta={["profileId" in task.agent ? profiles?.find(({ id }) => "profileId" in task.agent && id === task.agent.profileId)?.name ?? task.agent.profileId : providerLabel(task.agent.provider) + " · " + task.agent.model, t(state)].join(" · ")}
          editLabel={t("edit") + " · " + accessibleTitle} onEdit={() => onEdit(task)} trailing={connect} />;
      })}</View>}
  </View>;
}

function Select<Value extends string>({ theme, fieldKey, label, value, options, onChange, disabled, open, setOpen, narrow, error, placeholder, displayValue }: {
  theme: Theme; fieldKey: string; label: string; value: Value; options: readonly { value: Value; label: string }[];
  onChange(value: Value): void; disabled?: boolean; open?: string; setOpen(value: string | undefined): void; narrow: boolean; error?: string; placeholder?: string; displayValue?: string;
}) {
  const errorId = useId();
  return <View style={{ ...(narrow ? {} : { flex: 1 }), minWidth: 0, gap: 8 }}>
    <ModalText theme={theme} strong size="caption">{label}</ModalText>
    <SharedSelect {...{ theme, label, value, disabled, onChange, placeholder, displayValue }} choices={options}
      error={error} descriptionId={error ? errorId : undefined} expanded={open === fieldKey} onToggle={() => setOpen(open === fieldKey ? undefined : fieldKey)}
      onClose={() => setOpen(undefined)} />
    {error && <ErrorDescription id={errorId} text={error} />}
  </View>;
}

export function EventAgentFields({ data, pending, choice, setChoice, chooseModel, runtime, attempted, ...layout }:
  ReturnType<typeof useEventAgentChoice> & {
    data: AssistantData; pending: boolean; runtime: ReturnType<typeof useEventAgentOptions>; attempted: boolean;
    theme: Theme; narrow: boolean; open?: string; setOpen(value?: string): void;
  }) {
  const { theme, narrow } = layout;
  const { t, setError } = data;
  const { providers, options, provider, model, modeId, models, modes, thinking, thinkingOptionId } = runtime;
  const manual = "profileId" in choice ? {} : choice;
  const providerOptions = runtime.catalog.map((value) => ({ value, label: providerLabel(value) }));
  const modeOptions = [{ value: "", label: t("agentModeDefault") }, ...agentChoices(modes)];
  return <AgentModelSelect theme={theme}
    labels={{ field: t("agentModelConfig"), manual: t("agentManualModel") }}
    profiles={runtime.profiles} profileId={runtime.reference?.profileId} pending={pending}
    unavailable={runtime.reference ? runtime.summaryError : runtime.profilesFailed ? t("botOptionsUnavailable") : undefined}
    retry={runtime.profilesFailed ? { label: t("retry"), run: () => void providers.refetch() } : undefined}
    onChange={(value) => { setError(""); layout.setOpen(undefined); chooseModel(value); }}>
    <FieldRow narrow={narrow}>
      <Select {...layout} fieldKey="provider" error={attempted ? runtime.providerError : undefined} label={t("botProvider")} value={provider} options={providerOptions} placeholder={t("eventProviderRequired")}
        displayValue={provider ? providerLabel(provider) : undefined} disabled={pending || !runtime.catalog.length}
        onChange={(provider) => { setError(""); setChoice({ provider }); }} />
      <Select {...layout} fieldKey="model" error={attempted ? runtime.modelError : undefined} label={t("scheduleModel")} value={model} options={models} placeholder={t("eventSelectModel")} disabled={pending || !models.length}
        onChange={(model) => setChoice({ ...manual, model, thinkingOptionId: undefined })} />
    </FieldRow>
    <FieldRow narrow={narrow}>
      {(modes.length > 0 || modeId) && <Select {...layout} fieldKey="permission" label={t("schedulePermissions")}
        value={modeId ?? ""} options={modeOptions} disabled={pending}
        onChange={(modeId) => setChoice({ ...manual, modeId: modeId || undefined })} />}
      {(thinking.length > 0 || thinkingOptionId) ? <Select {...layout} fieldKey="thinking" error={attempted ? runtime.thinkingError : undefined} label={t("scheduleThinking")} value={thinkingOptionId ?? ""} disabled={pending}
        options={[{ value: "", label: t("agentDefault") }, ...agentChoices(thinking)]}
        onChange={(thinkingOptionId) => setChoice({ ...manual, thinkingOptionId })} />
        : !narrow && <View style={{ flex: 1 }} />}
    </FieldRow>
    {providers.isLoading || options.isLoading ? <ModalLoading theme={theme} label={t("loading")} />
      : options.isError && <View style={{ ...wrapRow, gap: 8 }}>
        <Muted theme={theme}>{t("scheduleAgentUnavailable")}</Muted>
        <Button theme={theme} primary label={t("retry")} onPress={() => { if (provider) void options.refetch(); }} />
      </View>}
  </AgentModelSelect>;
}

type SuspendedEvent = {
  id: string; hostId?: string; task?: EventTask; mailbox: { id: string; folder: string };
  prompt: string; filters: MailTrigger["filters"]; keepForward: boolean;
  choice: AgentChoice;
};
const suspendedEvents = new Map<string, SuspendedEvent>();
const resumeListeners = new Set<(draft: SuspendedEvent) => boolean>();
export function resumeMailEventEditor(hostId: string) {
  const draft = suspendedEvents.get(hostId);
  if (draft) for (const listener of resumeListeners) if (listener(draft)) break;
}
export function subscribeMailEventResume(listener: (draft: SuspendedEvent) => boolean) {
  resumeListeners.add(listener);
  return () => { resumeListeners.delete(listener); };
}
export function suspendedMailEvent(hostId: string, id?: string) {
  const draft = suspendedEvents.get(hostId);
  return !id || draft?.id === id ? draft : undefined;
}
export function clearSuspendedMailEvent(hostId?: string, id?: string) {
  const host = hostId ?? "";
  if (suspendedMailEvent(host, id)) suspendedEvents.delete(host);
}

export function EventTaskEditor(props: Props & {
  task?: EventTask; defaults?: BotAgentConfig | null; onSuspend?(): void; onClose(): void; onConnect(taskId: string): void;
}) {
  const { theme, data, id, hostId, task, defaults, onClose, onConnect } = props;
  const { t, pending, pendingInput, error, setError } = data;
  const action = pendingInput?.op === "tasks" ? pendingInput.change.action : undefined;
  const [restored] = useState(() => suspendedMailEvent(hostId ?? "", id));
  const trigger = task?.trigger;
  const [source, setSource] = useState<Trigger["source"]>(restored ? "email" : trigger?.source ?? "webhook");
  const [event, setEvent] = useState<Trigger["event"]>(restored ? "message_received" : trigger?.event ?? "request");
  const [repository, setRepository] = useState(trigger?.source === "github" ? trigger.repository : "");
  const [prompt, setPrompt] = useState(restored?.prompt ?? task?.prompt ?? "");
  const email = trigger?.source === "email" ? trigger : undefined;
  const [mailbox, setMailbox] = useState(restored?.mailbox ?? { id: email?.connectionId ?? "", folder: email?.folder ?? "" });
  const filterEditor = useMailFilterEditor(restored?.filters ?? email?.filters ?? []);
  const { filters } = filterEditor;
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [keepForward, setKeepForward] = useState(restored?.keepForward ?? !!email?.forward);
  const mail = useMail(props, source === "email");
  const [resetting, setResetting] = useState(false);
  const selectMailbox = useCallback((id: string, folder: string) => setMailbox({ id, folder }), []);
  const mailBox = mail.connections.find(({ id }) => id === mailbox.id);
  const mailFolder = mailBox?.folders.find(({ id }) => id === mailbox.folder);
  const emailDraft: MailTrigger = {
    source: "email", event: "message_received", connectionId: mailbox.id, folder: mailbox.folder, filters,
    ...(keepForward && email?.forward && { forward: email.forward }),
  };
  const sameStoredMailbox = email?.connectionId === mailbox.id && email.folder === mailbox.folder;
  const emailIssue = sameStoredMailbox ? undefined : !mailFolder ? "mailFolderMissing" : mailBox?.status === "reauthorize" ? "mailReauthorize" : undefined;
  const preview = useMailPreview(mail, emailDraft);

  const { choice, setChoice, chooseModel } = useEventAgentChoice(restored?.choice ?? task?.agent ?? defaults ?? {});
  const [runExpanded, setRunExpanded] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const { narrow, onLayout } = useFieldLayout();
  const [open, setOpen] = useState<string>();
  const repositoryHint = useId();
  const layout = { theme, open, setOpen, narrow };
  const runtime = useEventAgentOptions(data, hostId, id, choice, true);
  const validTrigger = eventTrigger.safeParse(source === "email" ? emailDraft : { source, event, repository });
  const saved = task && { id: task.id, revision: task.revision };

  function suspend() {
    suspendedEvents.set(hostId ?? "", { id, hostId, task, mailbox, prompt, filters, keepForward, choice });
    props.onSuspend?.();
  }

  async function apply(change: EventTaskMutation) {
    const result = await data.change({ op: "tasks", id, hostId, change });
    if (!result) {
      if ("task" in change || change.action === "resume_event_task") {
        void runtime.providers.refetch();
        if (!runtime.reference && runtime.provider) void runtime.options.refetch();
        setAttempted(true);
        setRunExpanded(true);
      }
      return;
    }
    if (change.action === "create_event_task" && result.savedEventTask &&
      (result.savedEventTask.trigger.source === "webhook" || result.savedEventTask.trigger.source === "github")) {
      onConnect(result.savedEventTask.id);
    } else onClose();
  }

  function save() {
    setAttempted(true);
    setError("");
    if (!runtime.agent) setRunExpanded(true);
    if (source === "email" && !filterEditor.valid) {
      filterEditor.revealErrors();
      setFiltersExpanded(true);
    }
    const parsed = eventTaskConfig.safeParse({ trigger: validTrigger.data, prompt,
      agent: runtime.agent });
    if (!runtime.agent || !parsed.success || (source === "email" && emailIssue)) return;
    void apply(saved ? { action: "update_event_task", ...saved, task: parsed.data } : { action: "create_event_task", task: parsed.data });
  }

  const agentFields = <EventAgentFields {...{ data, pending, choice, setChoice, chooseModel, runtime, attempted }} {...layout} />;
  if (deleting && saved) return <ConfirmDelete {...{ theme, data }} title={t("eventRemove")} description={t("eventRemoveHint")}
    onCancel={() => setDeleting(false)} onDelete={() => void apply({ action: "remove_event_task", ...saved })} />;
  return <FormCard theme={theme} title={t(task ? "eventEdit" : "eventAdd")} icon={source === "email" ? "MailPlus" : "Zap"}>
    <View style={{ gap: 16 }} onLayout={onLayout}>
    <FieldGroup theme={theme} narrow={narrow} testID="bot-event-trigger-group" title={t("eventTriggerGroup")}>
      <FieldRow narrow={narrow}>
        <Select {...layout} fieldKey="source" label={t("eventSource")} value={source} disabled={pending}
          options={(Object.keys(eventSourceLabel) as Trigger["source"][]).map((value) => ({ value, label: t(eventSourceLabel[value]) }))}
          onChange={(value) => { setError(""); setSource(value); setEvent(sourceEvents[value][0]); }} />
        <Select<Trigger["event"]> {...layout} fieldKey="event" label={t("eventType")} value={event} disabled={pending || source !== "github"}
          options={sourceEvents[source].map((value) => ({ value, label: t(eventLabel[value]) }))} onChange={setEvent} />
      </FieldRow>
      {source === "github" && <View style={{ gap: 8 }}>
        <Field theme={theme} label={t("eventRepository")} value={repository} onChangeText={setRepository}
          placeholder={t("eventRepositoryPlaceholder")} describedBy={repositoryHint}
          error={attempted && !validTrigger.success ? t("eventRepositoryInvalid") : undefined}
          editable={!pending} maxLength={200} code />
        <View nativeID={repositoryHint}><Muted theme={theme}>{t("eventRepositoryHint")}</Muted></View>
      </View>}
      {source === "paseo" && <Muted theme={theme}>{t("eventPaseoScope")}</Muted>}
      {source === "email" && <MailboxFields {...{ theme, data, id, hostId, mail }} value={mailbox.id} folder={mailbox.folder}
        locked={pending} onChange={selectMailbox} beforeOpen={suspend} />}
      {source === "email" && task?.mailStatus === "reset" && saved && <View style={{ gap: 8 }}>
        <Message theme={theme} text={t("mailResetHint")} />
        <Button theme={theme} label={t("mailResetConfirm")} busy={resetting} disabled={pending} onPress={() => {
          setResetting(true); setError("");
          void mail.run({ action: "reset", ...saved }).then(onClose).catch((error) => setError(data.label(error))).finally(() => setResetting(false));
        }} />
      </View>}
    </FieldGroup>
    {source === "email" ? <>
      <Disclosure theme={theme} icon="ListFilter" narrow={narrow} testID="mail-filters" title={t("mailFilter")}
        summary={filterSummary(t, filters)} summaryError={filterEditor.invalidRules.size ? t("mailFilterNeedsAttention") : undefined}
        expanded={filtersExpanded} onToggle={() => setFiltersExpanded(!filtersExpanded)}>
        <MailPreview {...{ data, theme }} trigger={emailDraft} result={preview}>
          <MailFilterEditor {...filterEditor} theme={theme} t={t} disabled={pending} />
        </MailPreview>
      </Disclosure>
      <FieldGroup {...{ theme, narrow }}>
        <Field theme={theme} label={t("eventPrompt")} value={prompt} onChangeText={setPrompt} placeholder={t("eventPromptPlaceholder")}
          error={attempted && !prompt.trim() ? t("taskPromptRequired") : undefined} multiline maxLength={32_000} editable={!pending} />
        {email?.forward && <SelectField theme={theme} label={t("mailNextAction")} value={keepForward ? "forward" : "notify"} disabled={pending}
          choices={[{ value: "notify", label: t("mailFollowInstructions") }, { value: "forward", label: t("mailForward") }]}
          onChange={(value) => setKeepForward(value === "forward")} />}
      </FieldGroup>
      <Disclosure theme={theme} icon="SlidersHorizontal" narrow={narrow} title={t("mailRunSettings")}
        summary={runtime.summary} summaryError={runtime.summaryError} expanded={runExpanded}
        onToggle={() => { setRunExpanded(!runExpanded); setOpen(undefined); }}>
        {agentFields}
      </Disclosure>
    </> : <FieldGroup theme={theme} narrow={narrow} testID="bot-event-execution-group" title={t("eventExecutionGroup")}>
      {agentFields}
      <Field theme={theme} label={t("eventPrompt")} value={prompt} onChangeText={setPrompt} placeholder={t("eventPromptPlaceholder")}
        error={attempted && !prompt.trim() ? t("taskPromptRequired") : undefined} multiline maxLength={32_000} editable={!pending} />
    </FieldGroup>}
    {(source !== "email" || !!mailBox) && <Muted theme={theme}>{t("eventAutoRunHint")}</Muted>}
    {(error || (attempted && (source === "email" && emailIssue || !runtime.agent))) && <Message theme={theme}
      text={error || t(source === "email" && emailIssue ? emailIssue : "eventConfigUnavailable")} />}
    <ActionBar leading={saved && <Button theme={theme} label={t("eventDelete")} icon="Trash2" iconOnly danger disabled={pending}
      onPress={() => setDeleting(true)} />}>
      {saved && <Button theme={theme} outline label={t(task.enabled ? "pause" : "resume")} disabled={pending}
        busy={action === "pause_event_task" || action === "resume_event_task"}
        onPress={() => {
          if (!task.enabled && !runtime.agent) { setAttempted(true); setRunExpanded(true); return; }
          void apply({ action: task.enabled ? "pause_event_task" : "resume_event_task", ...saved });
        }} />}
      <Button theme={theme} quiet label={t("cancel")} disabled={pending} onPress={onClose} />
      {(source !== "email" || sameStoredMailbox || mail.connections.some(({ folders }) => folders.length)) &&
        <Button theme={theme} primary label={t(source === "email" && !saved ? "mailSaveEnable" : "save")} disabled={pending}
          busy={action === "create_event_task" || action === "update_event_task"} onPress={save} />}
    </ActionBar>
    </View>
  </FormCard>;
}

export function EventConnectionSettings(props: Props & { taskId: string; onClose(): void; dialogSource?: "webhook" | "github" }) {
  const { data, theme, id, hostId, taskId, onClose, dialogSource } = props;
  const { t } = data;
  const { target } = useUiMetrics();
  const tasks = useEventTasks({ data, id, hostId });
  const profiles = useAgentProviders(data, !!tasks.data?.some(({ agent }) => "profileId" in agent), hostId, id).data?.profiles;
  const task = tasks.data?.find(({ id }) => id === taskId);
  const connection = useQuery({
    queryKey: ["event-connection", hostId, id, taskId, task?.trigger.source],
    enabled: task?.trigger.source === "webhook" || task?.trigger.source === "github", retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: async () => (await data.call({ op: "tasks", id, hostId, change: { action: "event_connection", id: taskId } })).eventConnection,
  });
  const [feedback, setFeedback] = useState<"eventCopied" | "eventCopyFailed">();
  const [help, setHelp] = useState<"hover" | "pinned">();
  const [helpFocused, setHelpFocused] = useState(false);
  const helpId = useId();
  const helpButton = useRef<View>(null);
  const stopHelpKey = useRef<() => void>(undefined);
  const bindHelpButton = useCallback((node: View | null) => {
    stopHelpKey.current?.();
    stopHelpKey.current = undefined;
    helpButton.current = node;
    if (!node || Platform.OS !== "web") return;
    type Key = { key: string; repeat: boolean; preventDefault(): void; stopImmediatePropagation(): void };
    const button = node as unknown as {
      addEventListener(type: string, listener: (event: Key) => void, capture: boolean): void;
      removeEventListener(type: string, listener: (event: Key) => void, capture: boolean): void;
    };
    function space(event: Key) {
      if (event.key !== " ") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) setHelp((open) => open === "pinned" ? undefined : "pinned");
    }
    button.addEventListener("keyup", space, true);
    stopHelpKey.current = () => button.removeEventListener("keyup", space, true);
  }, []);

  const helpPanel = useRef<View>(null);
  const dialogDismiss = useRef<(() => void) | null>(null);
  const settingsDismiss = useContext(ModalDismiss);
  const helpDismiss = dialogSource ? dialogDismiss : settingsDismiss;
  useLayoutEffect(() => {
    if (!help || !helpDismiss) return;
    function dismiss() {
      helpDismiss!.current = null;
      setHelp(undefined);
    }
    helpDismiss.current = dismiss;
    type Pointer = { target?: unknown };
    type Browser = {
      addEventListener(type: string, listener: (event: Pointer) => void, capture: boolean): void;
      removeEventListener(type: string, listener: (event: Pointer) => void, capture: boolean): void;
    };
    const button = helpButton.current as unknown as { ownerDocument?: { defaultView?: Browser } } | null;
    const browser = Platform.OS === "web" ? button?.ownerDocument?.defaultView : undefined;
    function outside(event: Pointer) {
      const contains = (node: unknown) => (node as { contains(target: unknown): boolean } | null)?.contains(event.target);
      if (!contains(helpButton.current) && !contains(helpPanel.current)) dismiss();
    }
    browser?.addEventListener("pointerdown", outside, true);
    return () => {
      if (helpDismiss.current === dismiss) helpDismiss.current = null;
      browser?.removeEventListener("pointerdown", outside, true);
    };
  }, [help, helpDismiss]);
  async function copy(value: string) {
    setFeedback(undefined);
    try { await copyText(value); setFeedback("eventCopied"); } catch { setFeedback("eventCopyFailed"); }
  }
  const github = task?.trigger.source === "github" ? task.trigger : undefined;
  const fields = connection.data;
  const loading = (!task && tasks.isFetching) || connection.isLoading;
  const pr = github?.event === "pull_request";
  const title = t((task?.trigger.source ?? dialogSource) === "github" ? "eventConnectGitHub" : "eventConnectWebhook");
  const helpControl = task && fields && <Pressable ref={bindHelpButton} accessibilityRole="button"
    accessibilityLabel={t("eventConnectionHelp")} accessibilityState={{ expanded: Boolean(help) }}
    aria-controls={help ? helpId : undefined}
    onHoverIn={() => setHelp((open) => open ?? "hover")}
    onHoverOut={() => setHelp((open) => open === "hover" ? undefined : open)}
    onFocus={() => setHelpFocused(true)}
    onBlur={() => { setHelpFocused(false); setHelp((open) => open === "pinned" ? undefined : open); }}
    onPress={() => setHelp((open) => open === "pinned" ? undefined : "pinned")}
    style={({ pressed }) => ({
      width: target, height: target, alignItems: "center", justifyContent: "center", borderRadius: 8,
      backgroundColor: pressed || help ? theme.colors.surface2 : "transparent",
      borderWidth: 1, borderColor: helpFocused ? theme.colors.accent : "transparent",
    })}>
    <Icon name="Info" size={16} color={theme.colors.foregroundMuted} />
  </Pressable>;
  const icon = github || dialogSource === "github" ? "Github" : "Webhook";
  const content = <View style={{ gap: 12, position: "relative" }}>
    {task && <Muted theme={theme}>{t(status(task))}</Muted>}
    {loading && <ModalLoading theme={theme} label={t("loading")} />}
    {!loading && (!task || connection.isError) && <ModalState theme={theme} icon="CircleAlert" error
      text={tasks.isError || connection.isError ? data.label(tasks.error ?? connection.error) : t("stale")}>
      {(tasks.isError || connection.isError) && <Button theme={theme} primary label={t("retry")}
        onPress={() => void (tasks.isError ? tasks.refetch() : connection.refetch())} />}
    </ModalState>}
    {task && fields && <>
      {help && <Tooltip anchor={helpButton} panelRef={helpPanel} id={helpId} theme={theme}
        pinned={help === "pinned"} nativeTop={0} testID="bot-event-connect-instructions">
        <ModalText theme={theme} size="caption" wrap>{t(github ? (pr ? "eventGitHubPrSteps" : "eventGitHubIssueSteps") : "eventWebhookSteps")}</ModalText>
        <ModalText theme={theme} size="caption" wrap>{github
          ? t(pr ? "eventGitHubPrTest" : "eventGitHubIssueTest", { repo: github.repository })
          : t("eventWebhookFirstTest")}</ModalText>
        <ModalText theme={theme} size="caption" wrap>{t("eventPublicAccess", { origin: fields.localOrigin })}</ModalText>
        <ModalText theme={theme} size="caption" wrap>{t("eventPublicUrl")}</ModalText>
      </Tooltip>}
      <View testID="bot-event-connect-fields" style={{
        flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 8, paddingVertical: 8, paddingHorizontal: 12,
        borderRadius: 8, backgroundColor: theme.colors.surface2,
      }}>
        <ReadField theme={theme} label={t("eventConnectionType")}>
          <ModalText theme={theme} strong>{t(eventLabel[task.trigger.event])}</ModalText>
        </ReadField>
        {github && <ReadField theme={theme} label={t("eventRepository")}>
          <ModalText theme={theme} strong>{github.repository}</ModalText>
        </ReadField>}
      </View>
      {([
        [github ? "eventPayloadUrl" : "eventUrl", fields.url, fields.url],
        [github ? "eventSecret" : "eventAuthorization", github ? fields.secret : "Bearer " + fields.secret,
          github ? "••••••••••••••••" : "Bearer ••••••••••••••••"],
      ] as const).map(([key, value, display]) => <View key={key} style={{ gap: 8 }}>
        <ModalText theme={theme} strong size="caption">{t(key)}</ModalText>
        <View style={{ ...wrapRow, gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0 }}><ModalText theme={theme} numberOfLines={2}>{display}</ModalText></View>
          <Button theme={theme} outline label={t("eventCopy")} accessibleLabel={t("eventCopyField", { field: t(key) })}
            onPress={() => void copy(value)} />
        </View>
      </View>)}
      {!github && <View style={{ alignItems: "flex-start" }}>
        <Button theme={theme} outline label={t("eventWebhookTestCopy")} onPress={() => void copy(
          `curl -X POST '${fields.localOrigin}/bot-events/webhook/${taskId}' -H 'Authorization: Bearer ${fields.secret}' -H "Idempotency-Key: $(uuidgen)"`
        )} />
      </View>}
      {feedback && <View accessibilityLiveRegion="polite">
        {feedback === "eventCopyFailed" ? <Message theme={theme} text={t(feedback)} /> : <Muted theme={theme}>{t(feedback)}</Muted>}
      </View>}
    </>}
    <ActionBar><Button theme={theme} primary label={t(dialogSource ? "cancel" : "eventBack")} onPress={onClose} /></ActionBar>
  </View>;

  if (!dialogSource) return <FormCard theme={theme} title={title} icon={icon} headingAction={helpControl}>{content}</FormCard>;
  return <Modal open title={title} icon={<View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
    <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
    {helpControl}
  </View>} onOpenChange={(visible) => {
    if (visible) return;
    if (dialogDismiss.current) dialogDismiss.current();
    else onClose();
  }}>
    <Modal.Content contentContainerStyle={{ padding: 16 }}>{content}</Modal.Content>
  </Modal>;
}

export function EventConnectionButton({ source, taskId, id, hostId, theme }: Omit<Props, "data"> & {
  source: "webhook" | "github"; taskId: string;
}) {
  const [open, setOpen] = useState(false);
  const data = useAssistantData();
  const label = data.t(source === "github" ? "eventConnectGitHub" : "eventConnectWebhook");
  return <>
    <Button theme={theme} outline label={label} icon="ArrowUpRight" onPress={() => setOpen(true)} />
    {open && <EventConnectionSettings {...{ theme, data, id, hostId, taskId }} dialogSource={source} onClose={() => setOpen(false)} />}
  </>;
}
