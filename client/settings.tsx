import { useAvatarDraft } from "./avatar-field";
import { StarterSettings, type StarterTab } from "./starter-settings";
import { useToast } from "@getpaseo/plugin/client/ui";
import { SelectField } from "./rnr/select";
import { MailSettingsLink, mailboxLabel, useMail } from "./mail-settings";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation, type PluginHostSummary } from "@getpaseo/plugin/client";
import { Pressable, View } from "react-native";
import { useAssistantData, type AssistantData } from "./data";
import { BotProfileFields } from "./bot-profile-fields";
import type { ColorValidation } from "./color-picker";
import { McpSettings } from "./private-mcp";
import { suspendedMailEvent } from "./event-tasks";
import { Collection } from "./collection";
import { messages } from "./strings";
import { ActionBar, Button, ConfirmDelete, InfoLabel, ModalLoading, ModalState, ModalText, SettingsTabs, Status, row, wrapRow, useUiMetrics, type Theme } from "./ui";
import { defaultBotColor, type Bot, type Profile } from "../shared/bots";

const tabs = ["role", "starters", "memory", "skills", "mcp", "tasks"] as const;
type HostOptions = {
  hosts: readonly PluginHostSummary[];
  currentHostId: string;
  currentHostLabel: string;
  reachableHostIds?: ReadonlySet<string>;
  registeredHostIds?: ReadonlySet<string>;
};

export function AssistantSettings({ theme, id, live, onClose, onSuspend, hostId, starterTab, ...hostOptions }: {
  theme: Theme; id?: string; live: boolean; onClose(): void;
  starterTab?: StarterTab; hostId?: string; onSuspend?(): void;
} & HostOptions) {
  const { locale } = useTranslation(messages);
  const data = useAssistantData(live);
  const [tab, setTab] = useState<typeof tabs[number]>(starterTab ? "starters" : suspendedMailEvent(hostId ?? "", id) ? "tasks" : "role");
  const [visited, visit] = useState(!!starterTab);
  const { t } = data;
  const details = useQuery({ queryKey: ["assistants", id, "details", hostId], enabled: Boolean(id),
    queryFn: () => data.call({ op: "get", id: id!, hostId }), retry: false });
  if (id && !details.data?.bot) {
    if (!details.isError) return <ModalLoading theme={theme} label={t("loading")} />;
    const target = hostOptions.hosts.find((host) => host.serverId === (hostId ?? hostOptions.currentHostId));
    const offline = target && target.status !== "online";
    return <ModalState theme={theme} text={offline ? t("hostUnavailable") : data.label(details.error)} icon="CircleAlert" error>
      <Button theme={theme} primary label={t("retry")} onPress={() => void details.refetch()} />
    </ModalState>;
  }

  return <View style={{ gap: 16 }}>
    {id && <SettingsTabs {...{ theme, tabs }} selected={tab} label={t}
      onSelect={(value) => { data.setError(""); if (value === "starters") visit(true); setTab(value); }} />}
    {id && visited && <View style={{ display: tab === "starters" ? "flex" : "none" }}>
      <StarterSettings theme={theme} owner={"bot:" + id} hostId={hostId ?? hostOptions.currentHostId} initial={starterTab} close={onClose} />
    </View>}
    {tab === "starters" ? null : tab === "role" ? <ProfileEditor key={id ?? "new"} {...{ theme, data, onClose, hostId }} {...hostOptions} bot={details.data?.bot} />
      : id && (tab === "mcp" ? <McpSettings key={`${hostId ?? "local"}:${id}`} {...{ theme, id, data, hostId }} hasChat={Boolean(details.data?.bot?.agentId)} />
      : <Collection key={tab} {...{ theme, id, data, locale, tab, details, hostId, onSuspend }} />)}
  </View>;
}

function ProfileEditor({ theme, data, bot, hostId, hosts, currentHostId, currentHostLabel,
  reachableHostIds, registeredHostIds, onClose }: {
  theme: Theme; data: AssistantData; bot?: Bot; hostId?: string; onClose(): void;
} & HostOptions) {
  const [selectedHostId, setSelectedHostId] = useState(hostId ?? currentHostId);
  const avatarDraft = useAvatarDraft(data, selectedHostId, bot);
  const [profile, setProfile] = useState<Profile>(() => ({
    name: bot?.name ?? "", role: bot?.role ?? "", portrait: bot?.portrait ?? "bean", color: bot?.color ?? defaultBotColor,
    delegationNote: bot?.delegationNote ?? "", defaultMailboxId: bot?.defaultMailboxId,
  }));
  const [original] = useState(profile);
  const savedAvatarOnly = avatarDraft.saved && avatarDraft.custom && !avatarDraft.change && profile === original;
  const [hovered, setHovered] = useState<string | null>(null);
  const tooltip = { hovered, setHovered };
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [nameFocusRequest, requestNameFocus] = useState(0);
  const colorValidation = useRef<ColorValidation>(null);
  const { target } = useUiMetrics();
  const { t, pending, pendingInput, error, change, setError } = data;
  const toast = useToast();
  const selectableHosts = [
    { serverId: currentHostId, label: currentHostLabel, available: true },
    ...hosts.filter((host) => host.status === "online" && host.serverId !== currentHostId)
      .map((host) => ({ serverId: host.serverId, label: host.label || host.serverId,
        available: Boolean(reachableHostIds?.has(host.serverId)) })),
  ];
  const showHostSelector = !bot && (selectableHosts.length > 1 || selectedHostId !== currentHostId);
  const selectedHostAvailable = selectableHosts.some((host) => host.serverId === selectedHostId && host.available);
  const unregistered = selectableHosts.some((host) => host.serverId !== currentHostId && !registeredHostIds?.has(host.serverId));
  async function save() {
    if (!profile.name.trim()) {
      requestNameFocus((count) => count + 1);
      return;
    }
    if (avatarDraft.blocked || colorValidation.current?.validate() === false) return;
    if (!bot && !selectedHostAvailable) return setError(t("hostUnavailable"));
    const { name, role, agentConfig, defaultMailboxId, portrait, color, ...fields } = profile;
    const presetChanged = portrait !== original.portrait || color !== original.color;
    const avatar = avatarDraft.change ?? (presetChanged && !avatarDraft.custom ? { expected: null, file: null } : undefined);
    const result = await change(bot
      ? { op: "update", id: bot.id, hostId, avatar, profile: {
        ...fields,
        ...(presetChanged && !avatarDraft.custom && { portrait, color }),
        agentConfig,
        ...(name !== bot.name && { name }),
        ...(role !== bot.role && { role }),
        ...(defaultMailboxId !== bot.defaultMailboxId && { defaultMailboxId }),
      } }
      : { op: "create", profile, avatar: avatarDraft.change, hostId: selectedHostId });
    if (result) onClose();
  }
  async function toggleArchived(target: Bot) {
    const result = await change({ op: target.archivedAt ? "restore" : "archive", id: target.id, hostId });
    if (!result) return;
    if (result.pausedTaskCount) toast.show(t("archivedTasksPaused", { count: result.pausedTaskCount }));
    if (result.unresumedTaskCount) toast.error(t("restoredTasksFailed", { count: result.unresumedTaskCount }));
    onClose();
  }
  if (bot && confirmDelete) return <ConfirmDelete {...{ theme, data }} title={t("removeNamedBot", { name: bot.name })}
    description={t("removeBotImpact")}
    onCancel={() => setConfirmDelete(false)}
    onDelete={() => void change({ op: "delete", id: bot.id, hostId }).then((result) => { if (result) onClose(); })} />;

  const hostField = showHostSelector && <>
    <View style={{ ...wrapRow, gap: 4 }}>
      {selectableHosts.map((host) => {
        const selected = selectedHostId === host.serverId;
        const disabled = pending || avatarDraft.busy || !host.available;
        return <Pressable key={host.serverId} accessibilityRole="button"
          accessibilityLabel={host.label} accessibilityState={{ selected, disabled }} disabled={disabled}
          onPress={() => {
            if (!selected) avatarDraft.choose();
            setSelectedHostId(host.serverId);
            setProfile((current) => ({ ...current, agentConfig: undefined }));
          }}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
            minHeight: target, maxWidth: "100%", paddingHorizontal: 12, paddingVertical: 4, borderRadius: 8, borderWidth: 1,
            borderColor: selected ? theme.colors.accent : theme.colors.border,
            backgroundColor: selected ? theme.colors.surface2 : hovered || pressed ? theme.colors.surface1 : "transparent",
            opacity: host.available ? 1 : 0.5,
          })}>
          <ModalText theme={theme} strong={selected}>{host.label}</ModalText>
        </Pressable>;
      })}
    </View>
    {unregistered && <ModalText theme={theme} muted size="caption">{t("hostRegistrationHint")}</ModalText>}
    {!selectedHostAvailable && <ModalText theme={theme} muted size="caption">{t("hostUnavailable")}</ModalText>}
  </>;
  return <View style={{ gap: 16 }}>
    <BotProfileFields {...{ avatarDraft, theme, data, hostField, nameFocusRequest, colorValidation }} id={bot?.id} hostId={selectedHostId}
      roleExtra={bot && <DefaultMailboxField {...{ theme, data, hostId }} id={bot.id} value={profile.defaultMailboxId ?? ""}
        onChange={(value) => setProfile((current) => ({ ...current, defaultMailboxId: value || null }))} />}
      nameError={nameFocusRequest > 0 && !profile.name.trim() ? t("nameRequired") : undefined}
      profile={profile.agentConfig === undefined ? { ...profile, agentConfig: bot?.agentConfig } : profile}
      onChange={(fields) => setProfile((current) => ({ ...current, ...fields }))} />
    <Status {...{ theme }} text={error} />
    <ActionBar leading={bot && <View style={{ ...row, gap: 4 }}>
      <Button {...{ theme }} label={t("removeBot")}
        icon="Trash2" iconOnly tooltip={tooltip} danger disabled={pending} onPress={() => setConfirmDelete(true)} />
      <View aria-hidden style={{ width: 1, height: 18, backgroundColor: theme.colors.border }} />
      <Button {...{ theme }} iconOnly tooltip={tooltip} label={t(bot.archivedAt ? "restoreBot" : "archiveBot")} icon={bot.archivedAt ? "ArchiveRestore" : "Archive"}
        disabled={pending} busy={pendingInput?.op === "archive" || pendingInput?.op === "restore"} onPress={() => void toggleArchived(bot)} />
    </View>}>
      <Button {...{ theme }} quiet label={t(savedAvatarOnly ? "avatarClose" : "cancel")} onPress={onClose} disabled={pending} />
      {!savedAvatarOnly && <Button {...{ theme }} primary label={t(pendingInput?.op === "update" || pendingInput?.op === "create" ? "savingBot" : bot ? "save" : "create")} onPress={() => void save()}
        busy={pending && pendingInput?.op !== "archive" && pendingInput?.op !== "restore"} disabled={pending || avatarDraft.blocked || (!bot && !selectedHostAvailable)} />}
    </ActionBar>
  </View>;
}

const defaultIssueText = {
  disconnected: "mailDefaultDisconnected", reconnecting: "mailDefaultReconnecting", reauthorize: "mailDefaultReauthorize",
  send_disabled: "mailDefaultSendDisabled",
} as const;

function DefaultMailboxField({ theme, data, id, hostId, value, onChange }: {
  theme: Theme; data: AssistantData; id: string; hostId?: string; value: string; onChange(value: string): void;
}) {
  const { t, pending } = data;
  const { query, connections } = useMail({ data, id, hostId });
  const senders = connections.filter(({ send, status }) => send && status === "ready");
  const unavailable = !!value && query.isSuccess && !senders.some(({ id }) => id === value);
  const selected = connections.find(({ id }) => id === value);
  const issue = query.data?.defaultMailboxIssue;
  const error = query.isError ? [t("mailDefaultListFailed"), data.label(query.error)].join(" ")
    : unavailable ? t(issue?.id === value ? defaultIssueText[issue.reason] : "mailDefaultUnavailable") : undefined;
  return <View style={{ gap: 4 }}>
    <SelectField theme={theme} label={t("mailDefault")} value={value} onChange={onChange} placeholder={t("mailDefaultUnset")}
      disabled={pending || !query.isSuccess} error={error}
      choices={senders.map((mailbox) => ({ value: mailbox.id, label: mailboxLabel(mailbox) }))}
      displayValue={unavailable || value && !query.isSuccess
        ? selected ? mailboxLabel(selected) : t("mailAccountUnavailable")
        : undefined}
      fieldLabel={<InfoLabel theme={theme} label={t("mailDefault")}
        help={{ label: t("mailDefaultHelpLabel"), text: t("mailDefaultHelp") }} />} />
    {!!value && query.isSuccess && <View style={{ alignSelf: "flex-start" }}>
      <Button theme={theme} quiet label={t("mailDefaultClear")} disabled={pending} onPress={() => onChange("")} />
    </View>}
    {query.isError ? <View style={{ alignSelf: "flex-start" }}>
      <Button theme={theme} quiet label={t("retry")} busy={query.isFetching} onPress={() => void query.refetch()} />
    </View> : unavailable && <View style={{ alignSelf: "flex-start" }}>
      <MailSettingsLink {...{ theme, t, hostId }} />
    </View>}
  </View>;
}
