import { ConnectionNotice } from "./connect";
import { SelectField } from "./rnr/select";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import type { mailCard, mailDraftChange, MailDelivery, MailConnection, MailDraft, MailTrigger, MailChange, mailResponse, mailboxReview, mailboxManagementReview } from "../shared/mail";
import { useAssistantData, type AssistantData } from "./data";
import { useEventAgentChoice, useEventAgentOptions } from "./agent-options";
import { EventAgentFields, EventTaskEditor, useEventTasks } from "./event-tasks";
import { filterDescription, MailboxFields, mailboxLabel, MailFilterEditor, MailPreview, MailRow,
  MailConnectForm, NewMailboxForm, mailImpact, mailDeliveryLabel, useMail, useMailFilterEditor, useMailPreview } from "./mail-settings";
import { ActionBar, Button, Disclosure, Field, FormCard, Muted, NoticeCard, Message, ModalDismiss, ModalLoading, ModalText, UiMetrics, useUiMetrics, wrapRow, type Theme } from "./ui";

type CardProps = PluginTimelineItemProps<z.infer<typeof mailCard>>;

export function MailCard({ theme, host, agentId, layout, item: { data: card } }: CardProps) {
  return <UiMetrics compact={layout.compact || layout.platform !== "web"}>
    {card.kind === "connect" ? <ConnectCard {...{ theme, host }} card={card} />
      : card.kind === "event-active" ? <ActiveCard theme={theme} id={card.botId} hostId={host.id} taskId={card.id} line={card.line} />
      : <CardContent {...{ theme, host, agentId, card }} />}
  </UiMetrics>;
}

function ConnectCard({ theme, host, card }: Pick<CardProps, "theme" | "host"> & {
  card: Extract<z.infer<typeof mailCard>, { kind: "connect" }>;
}) {
  const data = useAssistantData();
  const { t } = data;
  const mail = useMail({ data, id: "", hostId: host.id }, true, true);
  const cache = useQueryClient();
  const resultKey = ["mail-connection-card", host.id, card.id];
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState(() => cache.getQueryData<MailConnection | null>(resultKey));
  function finish(connection: MailConnection | null) {
    cache.setQueryData(resultKey, connection);
    setResult(connection);
  }
  if (result === null) return <NoticeCard theme={theme} testID="mail-connect-cancelled" icon="CircleX" title={t("mailDraftCancelled")} />;
  if (result) return <NoticeCard theme={theme} testID="mail-connect-complete" icon="MailCheck" title={t("mailConnected")}>
    <MailRow theme={theme} label={t(result.send ? "mailSendingEnabled" : "mailSendingDisabled")}>{mailboxLabel(result)}</MailRow>
  </NoticeCard>;
  if (!connecting) return <ConnectionNotice theme={theme} testID="mail-connect-needed" title={t("mailConnect")} icon="mail"
    actions={<Button theme={theme} primary label={t("mailConnect")} onPress={() => setConnecting(true)} />}>
    <ModalText theme={theme} wrap>{t("connectMailNeeded")}</ModalText>
    <ModalText theme={theme} size="caption" muted wrap>{t("connectMailSettingsHint")}</ModalText>
  </ConnectionNotice>;
  return <NewMailboxForm {...{ theme, data, mail }} id="" hostId={host.id} initialAddress={card.address}
    onDone={finish} onCancel={() => finish(null)} />;
}

function CardContent({ theme, host, agentId, card }: Pick<CardProps, "theme" | "host" | "agentId"> & {
  card: Exclude<z.infer<typeof mailCard>, { kind: "connect" | "event-active" }>;
}) {
  const data = useAssistantData();
  const { t, call } = data;
  const [error, setError] = useState("");
  const [pendingAction, setPendingAction] = useState<z.input<typeof mailDraftChange>["action"]>();
  const inFlight = useRef(false);
  const pending = !!pendingAction;
  const executing = pendingAction === "confirm_send" || pendingAction === "confirm_operation" || pendingAction === "confirm_management";
  const queryClient = useQueryClient();
  const id = card.botId;
  const hostId = host.id;
  const invoke = (change: z.input<typeof mailDraftChange>) => call({ op: "mail-draft", id, hostId, agentId, draftId: card.id, kind: card.kind, change });
  const queryKey = ["mail-card", id, hostId, agentId, card.id];
  const draft = useQuery({
    queryKey,
    queryFn: async () => (await invoke({ action: "list" })).mailDraft,
    retry: false,
    refetchInterval: ({ state }) => state.data?.delivery?.status === "queued" || state.data?.operation?.status === "processing" ? 2000
      : state.data?.delivery?.status === "awaiting_confirmation" || state.data?.operation?.status === "pending" ? 5000 : false,
  });
  async function resolve(change: z.input<typeof mailDraftChange>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setError("");
    setPendingAction(change.action);
    try {
      await queryClient.cancelQueries({ queryKey, exact: true });
      const updated = (await invoke(change)).mailDraft;
      if (updated?.delivery || updated?.operation || updated?.draft) queryClient.setQueryData(queryKey, updated);
      else await draft.refetch();
    } catch (error) {
      setError(data.label(error));
      await draft.refetch();
    } finally {
      inFlight.current = false;
      setPendingAction(undefined);
    }
  }
  if (draft.isPending) return <ModalLoading theme={theme} label={t("loading")} />;
  if (draft.isError && !draft.data) return <NoticeCard theme={theme} testID="mail-card-error" icon="CircleAlert" title={t("failed")} action={
    <Button theme={theme} label={t("retry")} onPress={() => void draft.refetch()} />
  }><ModalText theme={theme}>{data.label(draft.error)}</ModalText></NoticeCard>;
  const operation = draft.data?.operation;
  if (operation) return <OperationCard {...{ theme, data, pending, executing, error, resolve, operation }} />;
  const management = draft.data?.management;
  if (management) return <ManagementCard {...{ theme, data, id, hostId, management, pending, executing, error, resolve }}
    submit={async (change) => (await invoke({ action: "confirm_management", change })).mailDraft?.mail ?? {}}
    refresh={draft.refetch} />;
  const saved = draft.data?.draft;
  if (saved?.activationPublished) return null;
  if (saved?.taskId) return <ActiveCard {...{ theme, id, hostId }} taskId={saved.taskId} line={saved.activeLabel ?? ""} />;
  if (saved?.cancelled) return <NoticeCard theme={theme} testID="mail-event-cancelled" icon="CircleX" title={t("mailDraftCancelled")} />;
  if (saved) return <EventDraftCard {...{ theme, data, id, hostId, pending, error, resolve }} draft={saved} />;
  const delivery = draft.data?.delivery;
  if (!delivery) return null;
  return <SendReview {...{ theme, data, delivery, pending, executing, error, resolve }} senders={draft.data?.senders ?? []} exemptSenderIds={draft.data?.exemptSenderIds ?? []} />;
}

type ReviewField = { label: string; value: string };
function MailFiles({ theme, files, t }: {
  theme: Theme; files: NonNullable<MailDelivery["attachments"]>; t: AssistantData["t"];
}) {
  const [width, setWidth] = useState(0);
  const { fontSize } = useUiMetrics();
  const columns = files.length > 1 && width >= 488 * Math.max(1, fontSize / 14);
  const { colors } = theme;
  return <View style={{ gap: 8 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Icon name="Paperclip" size={16} color={colors.foreground} />
      <ModalText theme={theme} strong>{t("mailAttachedFiles", { count: files.length })}</ModalText>
    </View>
    <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {files.map(({ name, size, source }, index) => {
        const sheet = /\.(xlsx?|ods|csv)$/i.test(name);
        const color = sheet ? colors.statusSuccess : /\.pdf$/i.test(name) ? colors.statusDanger : colors.foregroundMuted;
        const label = t(source === "mail" ? "mailFileIncoming" : source === "upload" ? "mailFileUpload" : "mailFileWorkspace");
        const bytes = size < 1024 ? size + " B" : size < 1048576 ? Math.ceil(size / 1024) + " KB" : (size / 1048576).toFixed(1) + " MB";
        return <View key={index} style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, padding: 12,
          width: columns ? (width - 8) / 2 : "100%", backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 8 }}>
          <View style={{ width: 24, height: 24, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: color + "18" }}>
            <Icon name={sheet ? "FileSpreadsheet" : "FileText"} size={22} color={color} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <ModalText theme={theme} strong wrap>{name}</ModalText>
            <ModalText theme={theme} muted size="caption" wrap>{bytes} · {label}</ModalText>
          </View>
        </View>;
      })}
    </View>
  </View>;
}

function MailReviewCard({ theme, files, testID, icon, title, status, fields, body, note, error, actions, children }: {
  theme: Theme; testID: string; icon: string; title: string; status: string;
  files?: ReactNode; fields: ReviewField[]; body?: { label: string; text: string }; note?: string; error?: string;
  actions?: ReactNode; children?: ReactNode;
}) {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const labelWidth = Math.max(0, ...fields.map(({ label }) => widths[label] ?? 0));
  return <FormCard {...{ theme, testID, icon, title }} headingAction={<View style={{ flexShrink: 1, marginStart: "auto" }} accessibilityLiveRegion="polite">
    <ModalText theme={theme} muted size="caption" wrap>{status}</ModalText>
  </View>}>
    {!!fields.length && <View style={{ backgroundColor: theme.colors.surface2, borderRadius: 8, padding: 12, gap: 8 }}>
      {fields.map(({ label, value }) => <View key={label} style={{ flexDirection: "row", alignItems: "flex-start", gap: body ? 6 : 12 }}>
        <View style={body ? { minWidth: labelWidth, maxWidth: "50%", alignItems: "flex-start" } : { width: "30%", minWidth: 0 }}>
          <View onLayout={body ? ({ nativeEvent: { layout } }) => {
            const width = Math.ceil(layout.width);
            setWidths(current => current[label] === width ? current : { ...current, [label]: width });
          } : undefined}>
            <ModalText theme={theme} muted wrap>{label}</ModalText>
          </View>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}><ModalText theme={theme} strong wrap>{value}</ModalText></View>
      </View>)}
    </View>}
    {files}
    {body && <View style={{ gap: 6 }}>
      <ModalText theme={theme} strong>{body.label}</ModalText>
      <ModalText theme={theme} wrap>{body.text}</ModalText>
    </View>}
    {note && <Muted theme={theme}>{note}</Muted>}
    {children}
    {error && <Message theme={theme} text={error} />}
    {actions}
  </FormCard>;
}

type ReviewControls = {
  pending: boolean; executing: boolean; error: string;
  resolve(change: z.input<typeof mailDraftChange>): Promise<void>;
};
function ReviewActions({ theme, t, pending, executing, confirm, label, disabled, danger, processing, onCancel }: {
  theme: Theme; t: AssistantData["t"]; pending: boolean; executing: boolean; label: string;
  disabled?: boolean; danger?: boolean; processing?: boolean; confirm(): void; onCancel(): void;
}) {
  return <ActionBar>
    <Button theme={theme} label={t("cancel")} disabled={pending || processing} onPress={onCancel} />
    <Button theme={theme} label={label} primary danger={danger} disabled={pending || processing || disabled}
      busy={executing || processing} onPress={confirm} />
  </ActionBar>;
}

function SendReview({ theme, data, delivery, senders, exemptSenderIds, pending, executing, error, resolve }: ReviewControls & {
  theme: Theme; data: AssistantData; delivery: MailDelivery; senders: MailConnection[]; exemptSenderIds: string[];
}) {
  const { t } = data;
  const [chosenSenderId, setChosenSenderId] = useState<string>();
  const suggested = chosenSenderId ?? delivery.suggestedSenderId;
  const connectionId = senders.find(({ id }) => id === suggested)?.id ?? "";
  const sendIfExempt = exemptSenderIds.includes(connectionId);
  const waiting = delivery.status === "awaiting_confirmation";
  const processing = delivery.status === "queued";
  const selecting = waiting && !delivery.from;
  const cancelled = delivery.status === "cancelled";
  const reason = delivery.errorCode && !cancelled && delivery.status !== "partial" && delivery.status !== "unknown" ? data.label(new Error(delivery.errorCode)) : undefined;
  const fields = [
    ...(delivery.from ? [{ label: t("mailSendAccount"), value: mailboxLabel({ alias: delivery.alias, address: delivery.from }) }] : []),
    { label: t("mailRecipient"), value: delivery.recipients.join(", ") },
    { label: t("mailSubject"), value: delivery.subject },
  ];
  return <MailReviewCard theme={theme} testID="mail-send-card" title={t("mailDraft")} icon="Send" fields={fields}
    status={t(executing ? "mailExecuting" : mailDeliveryLabel[delivery.status])}
    files={!!delivery.attachments?.length && <MailFiles theme={theme} files={delivery.attachments} t={t} />}
    body={{ label: t("mailBody"), text: delivery.bodyText }} error={delivery.status === "invalidated" ? reason : error || reason}
    note={delivery.status === "partial" && delivery.accepted !== undefined ? t("mailPartialCount", { accepted: delivery.accepted, total: delivery.recipients.length })
      : selecting && !senders.length ? t("mailNoSender") : undefined}
    actions={(waiting || processing) && <ReviewActions {...{ theme, t, pending, executing, processing }}
      disabled={selecting && !senders.some(({ id }) => id === connectionId)}
      label={t(selecting ? sendIfExempt ? "mailSelectAndSend" : "mailUseSender" : "mailConfirmSend")}
      onCancel={() => void resolve({ action: "cancel" })}
      confirm={() => void resolve(selecting ? { action: "select_sender", connectionId, revision: delivery.revision, sendIfExempt }
        : { action: "confirm_send", revision: delivery.revision })} />}>
    {selecting && !!senders.length && <SelectField theme={theme} label={t("mailSendAccount")} value={connectionId} disabled={pending}
      placeholder={t("mailChoose")} choices={senders.map((mailbox) => ({ value: mailbox.id, label: mailboxLabel(mailbox) }))}
      onChange={setChosenSenderId} />}
  </MailReviewCard>;
}

type Context = { theme: Theme; data: AssistantData; id: string; hostId: string };
function EventDraftCard({ theme, data, id, hostId, draft, pending, error, resolve }: Context & {
  draft: MailDraft; pending: boolean; error: string; resolve(change: z.input<typeof mailDraftChange>): Promise<void>;
}) {
  const { t } = data;
  const mail = useMail({ data, id, hostId });
  const [mailbox, setMailbox] = useState({ id: draft.connectionId ?? "", folder: "" });
  const filterEditor = useMailFilterEditor(draft.filters);
  const { filters } = filterEditor;
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const { choice, setChoice, chooseModel } = useEventAgentChoice(draft.agent ?? {});
  const [summaryWidth, setSummaryWidth] = useState(0);
  const { fontSize } = useUiMetrics();
  const [runExpanded, setRunExpanded] = useState(false);
  const [open, setOpen] = useState<string>();
  const [attempted, setAttempted] = useState(false);
  const runtime = useEventAgentOptions(data, hostId, id, choice);
  const [changeMailbox, setChangeMailbox] = useState(false);
  const selectMailbox = useCallback((id: string, folder: string) => {
    setMailbox({ id, folder });
    if (id && folder) setChangeMailbox(false);
  }, []);
  const connection = mail.connections.find(({ id }) => id === mailbox.id);
  const defaultFolder = !mailbox.folder && !changeMailbox ? connection?.folders.find(({ id, name, inbox }) => draft.folder
    ? id === draft.folder || name.toLowerCase() === draft.folder.toLowerCase() : inbox)?.id : undefined;
  const folder = connection?.folders.find(({ id }) => id === (mailbox.folder || defaultFolder));
  const ready = !!folder && connection?.status !== "reauthorize";
  const trigger: MailTrigger = {
    source: "email", event: "message_received", connectionId: mailbox.id, folder: folder?.id ?? "", filters,
    ...(draft.forward && { forward: { connectionId: draft.forward.connectionId ?? mailbox.id, recipient: draft.forward.recipient, trustedFolder: true } }),
  };
  function confirm() {
    setAttempted(true);
    if (!filterEditor.valid) {
      filterEditor.revealErrors();
      setFiltersExpanded(true);
    }
    if (!runtime.agent) setRunExpanded(true);
    if (!filterEditor.valid || !runtime.agent) return;
    void resolve({ action: "confirm_event", trigger, agent: runtime.agent });
  }
  const stackSummary = summaryWidth > 0 && summaryWidth < Math.max(350, fontSize * 26);
  return <FormCard theme={theme} testID="mail-event-draft" icon={ready ? "MailPlus" : "Mail"} title={t(ready ? "mailReview" : "mailConnect")}>
    {(!ready || changeMailbox) && <MailboxFields {...{ theme, data, id, hostId, mail }} value={mailbox.id} folder={folder?.id ?? ""}
      onChange={selectMailbox} initialAddress={draft.address} requestedFolder={draft.folder} locked={pending} />}
    {ready && <View style={{ gap: 12 }}>
      <View onLayout={({ nativeEvent }) => setSummaryWidth(nativeEvent.layout.width)}
        style={{ flexDirection: stackSummary ? "column" : "row", alignItems: stackSummary ? "stretch" : "center", gap: 8, minWidth: 0 }}>
        <View style={stackSummary ? { minWidth: 0 } : { flex: 1, minWidth: 0 }}>
          <MailRow theme={theme} label={t("mailSource")}>{connection && mailboxLabel(connection)} · {folder?.name}</MailRow>
        </View>
        {!changeMailbox && <View style={{ flexShrink: 0, alignSelf: stackSummary ? "flex-end" : "center" }}>
          <Button theme={theme} quiet label={t("mailChoose")} onPress={() => setChangeMailbox(true)} />
        </View>}
      </View>
      <MailRow theme={theme} label={t("mailFilter")}>{filterDescription(t, filters)}</MailRow>
      <MailRow theme={theme} label={t("mailNextAction")}>{t(draft.forward ? "mailForward" : "mailFollowInstructions")}</MailRow>
      <ModalText theme={theme} wrap>{draft.prompt}</ModalText>
      <MailRow theme={theme} label={t("mailModelPermissions")}>{runtime.reference || runtime.agent ? runtime.summary : runtime.summaryError ?? runtime.summary}</MailRow>
      <Disclosure theme={theme} icon="ListFilter" narrow={stackSummary} title={t("mailAdjustFilter")}
        summaryError={filterEditor.invalidRules.size ? t("mailFilterNeedsAttention") : undefined}
        expanded={filtersExpanded} onToggle={() => setFiltersExpanded(!filtersExpanded)}>
        <MailFilterEditor {...filterEditor} theme={theme} t={t} disabled={pending} />
      </Disclosure>
      <Disclosure theme={theme} icon="ScanSearch" narrow={stackSummary} title={t("mailPreview")}>
        <AutomaticMailPreview {...{ data, theme, mail, trigger }} showFilterError={filterEditor.invalidRules.size > 0} />
      </Disclosure>
      <Disclosure theme={theme} icon="SlidersHorizontal" narrow={stackSummary} title={t("mailRunSettings")}
        summary={runtime.summary} summaryError={runtime.summaryError} expanded={runExpanded} onToggle={() => { setRunExpanded(!runExpanded); setOpen(undefined); }}>
        <EventAgentFields {...{ theme, data, choice, setChoice, pending, runtime, attempted, chooseModel, open, setOpen }}
          narrow={summaryWidth < Math.max(396, fontSize * 28)} />
      </Disclosure>
    </View>}
    {error && <Message theme={theme} text={error} />}
    {<ActionBar>
      <Button theme={theme} label={t("cancel")} disabled={pending} onPress={() => void resolve({ action: "cancel" })} />
      {ready && <Button theme={theme} primary label={t("mailConfirmEnable")} busy={pending} disabled={changeMailbox}
        onPress={confirm} />}
    </ActionBar>}
  </FormCard>;
}

function AutomaticMailPreview({ theme, data, mail, trigger, showFilterError }: {
  theme: Theme; data: AssistantData; mail: ReturnType<typeof useMail>; trigger: MailTrigger; showFilterError: boolean;
}) {
  const result = useMailPreview(mail, trigger, true);
  return <MailPreview {...{ theme, data, trigger, result, showFilterError }} automatic />;
}

function ActiveCard({ theme, id, hostId, taskId, line }: Omit<Context, "data"> & { taskId: string; line: string }) {
  const data = useAssistantData();
  const { t } = data;
  const { inset } = useUiMetrics();
  const [open, setOpen] = useState(false);
  const tasks = useEventTasks({ data, id, hostId }, open);
  const dismiss = useRef<(() => void) | null>(null);
  const task = tasks.data?.find(({ id }) => id === taskId);
  return <>
    <NoticeCard theme={theme} testID="mail-event-active" title={t("mailActive")} icon="CircleCheck" tone={theme.colors.statusSuccess}
      subtitle={line} action={<Button theme={theme} label={t("mailViewTask")} onPress={() => setOpen(true)} />} />
    {open && <Modal open title={t("eventViewTask")} onOpenChange={(value) => {
      if (!value) { if (dismiss.current) dismiss.current(); else setOpen(false); }
    }}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: inset, paddingVertical: 20 }}>
        <ModalDismiss.Provider value={dismiss}>
          {tasks.isPending ? <ModalLoading theme={theme} label={t("loading")} />
            : task ? <EventTaskEditor {...{ theme, data, id, hostId, task }} onClose={() => setOpen(false)} onConnect={() => setOpen(false)} />
            : <Message theme={theme} text={tasks.isError ? data.label(tasks.error) : t("stale")} />}
        </ModalDismiss.Provider>
      </Modal.Content>
    </Modal>}
  </>;
}

const managementTitle = {
  connect: "mailConnect", rename: "mailRename", reconnect: "mailReconnect", remove: "mailRemoveTitle", grant: "mailGrantBot",
} as const;

function ManagementCard({ theme, data, id, hostId, management, pending, executing, error, resolve, submit, refresh }: Context & ReviewControls & {
  management: z.output<typeof mailboxManagementReview>;
  submit(change: MailChange): Promise<z.output<typeof mailResponse>>;
  refresh(): Promise<unknown>;
}) {
  const { t } = data;
  const { request, connections, bots, usage, status } = management;
  const [account, setAccount] = useState("connectionId" in request ? request.connectionId ?? "" : "");
  const [alias, setAlias] = useState<string | undefined>(request.action === "rename" ? request.alias : undefined);
  const connection = connections.find(({ id }) => id === account);
  if (request.action === "list") return null;
  if (status !== "pending") return <MailReviewCard theme={theme} testID="mail-management-result" icon="Mail"
    title={t(managementTitle[request.action])} fields={[]} status={t(status === "completed" ? "mailSettingsSaved" : "mailDraftCancelled")} />;
  const action = request.action;
  const cancel = () => void resolve({ action: "cancel" });
  const revision = connection?.revision ?? "";
  function confirm() {
    if (!connection || !revision) return;
    const target = { id: connection.id, revision };
    const change: MailChange | undefined = action === "rename" ? { ...target, action, alias: alias ?? connection.alias ?? "" }
      : action === "remove" ? { ...target, action } : undefined;
    if (change) void resolve({ action: "confirm_management", change });
  }

  const fields = connection ? [{ label: t("mailSource"), value: mailboxLabel(connection) }] : [];
  const impact = connection ? mailImpact(connection, bots, usage) : [];
  if (impact.length) fields.push({ label: t("mailAffected"), value: impact.join("\n") });
  const usesConnectionForm = action === "connect" || action === "reconnect" && !!connection;
  return <MailReviewCard theme={theme} testID="mail-management-draft" icon="Mail" title={t(managementTitle[action])}
    status={t(executing ? "mailExecuting" : "mailAwaitingReview")} fields={fields} error={error}
    actions={!usesConnectionForm && <ReviewActions {...{ theme, t, pending, executing }} onCancel={cancel} confirm={confirm}
      label={t(action === "remove" ? "remove" : "save")} danger={action === "remove"}
      disabled={!connection || action === "reconnect" || action === "grant"} />}>
    {action !== "connect" && !request.connectionId && <SelectField theme={theme} label={t("mailSource")} value={account} disabled={pending}
      placeholder={t("mailChoose")} choices={connections.map((mailbox) => ({ value: mailbox.id, label: mailboxLabel(mailbox) }))}
      onChange={setAccount} />}
    {action === "rename" && connection && <Field theme={theme} label={t("mailAlias")} value={alias ?? connection.alias ?? ""}
      maxLength={120} onChangeText={setAlias} editable={!pending} />}
    {usesConnectionForm && <MailConnectForm key={connection?.id ?? "new"} {...{ theme, data, id, hostId }} existing={connection}
        initialAddress={action === "connect" ? request.address : undefined}
        mail={{ run: submit, query: { data: { microsoftConfigured: management.microsoftConfigured }, refetch: refresh } }}
        onConnected={() => void refresh()} onCancel={cancel} />}
  </MailReviewCard>;
}

function OperationCard({ theme, data, operation, pending, executing, error, resolve }: ReviewControls & {
  theme: Theme; data: AssistantData; operation: z.output<typeof mailboxReview>;
}) {
  const { t } = data;
  const { action, status, count, alias, address, folder, message, processed, skipped, failed, errorCode } = operation;
  if (action === "markRead" && count === 0) return <NoticeCard theme={theme} testID="mail-operation-empty"
    icon="MailCheck" title={t("mailNoUnread")} />;
  const trash = action === "trash";
  const processing = status === "processing";
  const waiting = status === "pending";
  const statusText = executing || processing ? "mailExecuting" : waiting ? "mailAwaitingReview"
    : status === "unknown" ? "mailMutationUnknown"
      : status === "cancelled" ? "mailDraftCancelled"
        : failed || trash && !processed ? "failed" : trash ? "mailTrashed" : "mailMarkReadDone";
  const fields = [
    { label: t("mailSource"), value: mailboxLabel({ alias, address }) },
    { label: t("mailFolder"), value: folder },
    ...(message ? [
      { label: t("mailFrom"), value: message.from },
      { label: t("mailSubject"), value: message.subject },
      { label: t("mailDate"), value: Number.isNaN(Date.parse(message.receivedAt)) ? message.receivedAt : new Date(message.receivedAt).toLocaleString(data.locale) },
    ] : []),
  ];
  const note = waiting ? trash ? t("mailTrashReviewHint") : t("mailBulkPreview", { count, folder })
    : processing && !trash ? t("mailBulkProgress", { count: Math.max(0, count - processed - skipped - failed) })
      : status === "completed" ? t(trash ? "mailTrashResult" : "mailBulkResult", { processed, skipped, failed }) : undefined;
  const reason = errorCode ? data.label(new Error(errorCode)) : trash && status === "completed" && skipped ? t("mailTrashUnavailableTarget")
    : trash && status === "completed" && !processed ? t("mailTrashFailed") : undefined;
  return <MailReviewCard theme={theme} testID="mail-operation-card" icon={trash ? "Trash2" : "MailCheck"} fields={fields}
    title={t(trash ? "mailTrashReview" : "mailBulkRead")} status={t(statusText)} note={note} error={error || reason}
    actions={(waiting || processing) && <ReviewActions {...{ theme, t, pending, executing, processing }}
      label={trash ? t("mailGrantTrash") : t("mailBulkConfirm", { count })} danger={trash}
      onCancel={() => void resolve({ action: "cancel" })} confirm={() => void resolve({ action: "confirm_operation" })} />} />;
}
