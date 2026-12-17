import { StarterSettings, type StarterTab } from "./starter-settings";
import { BotAgentSettings, agentConfigSummary } from "./bot-agent-settings";
import { Collection } from "./collection";
import { AssistantSettings } from "./settings";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, View, Pressable, Platform, type PressableStateCallbackType, type TextInput } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useTranslation, useComposers, useHosts, type PluginClientContext, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import type { z } from "zod";
import {
  teamRpc,
  teamRow,
  validateTeam,
  MIN_TEAM_MEMBERS,
  type Team,
  type TeamProfile,
  type Face,
  type Draft,
  type Progress,
  type Post,
  type teamInput,
} from "../shared/teams";
import { defaultBotColor, type Bot } from "../shared/bots";
import { messages } from "./strings";
import { chatSurface, luminance, readableMuted } from "./colors";
import { assistantErrorKey, useAssistantData, useAssistantList } from "./data";
import {
  ActionBar,
  SettingsTabs,
  Button,
  Field,
  FormCard,
  ModalText,
  Muted,
  Portrait,
  TextAction,
  Tooltip,
  row,
  wrapRow,
  useUiMetrics,
  type Theme,
} from "./ui";
import { SelectPopup } from "./select-popup";
import { Text } from "./rnr/text";
import { teamMessagePreview } from "./team-message-preview";

type Input = z.infer<typeof teamInput>;
type TeamView = { theme: Theme; bots: Bot[] };
type Props = TeamView & { hostId: string };
const roster = (ids: string[], bots: Bot[]) => ids.flatMap((id) => bots.filter((b) => b.id === id));
export function useTeams(hostId: string) {
  const invoke = useRpc(teamRpc);
  const cache = useQueryClient();
  const host = useHosts().find((x) => x.serverId === hostId);
  const query = useQuery({ queryKey: ["teams", hostId], queryFn: () => invoke({ op: "list" }), refetchInterval: 2500 });
  const { t } = useTranslation(messages);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const locked = useRef(false);
  async function run(input: Input) {
    if (locked.current && input.op !== "open") return;
    locked.current = true;
    setPending(true);
    setError("");
    try {
      const r = await invoke(input);
      if (r.error) throw Error(r.error);
      await cache.invalidateQueries({ queryKey: ["teams", hostId] });
      return r;
    } catch (e) {
      setError(label(e));
    } finally {
      setPending(false);
      locked.current = false;
    }
  }
  function label(e: unknown) {
    const code = e instanceof Error ? e.message : "";
    if (code.startsWith("BOT_")) return t(assistantErrorKey(code));
    return t((/^team[A-Z]/.test(code) ? code : "teamUnavailable") as "teamUnavailable");
  }
  return {
    teams: query.data?.teams,
    refetch: query.refetch,
    sessions: query.data?.sessions,
    offline: query.isError || !!(host && host.status !== "online"),
    run,
    error,
    pending,
    setError,
    label,
  };
}
type SidebarTeam = Pick<Team, "id" | "name" | "archivedAt" | "agentId" | "memoryEnabled">;
export function teamTiles(teams: SidebarTeam[], sessions: Progress[], hostId: string, offline: boolean): Bot[] {
  const grouped = new Map<string, Progress[]>();
  for (const session of sessions) {
    const group = grouped.get(session.team);
    if (group) group.push(session);
    else grouped.set(session.team, [session]);
  }
  return teams.map(({ id, name, archivedAt, agentId, memoryEnabled }) => {
    const group = grouped.get(id) ?? [];
    const unread = group.find(s => s.unread);
    const failed = group.some(s => s.uncertain || s.tasks.some(t => t.state === "failed" || t.state === "uncertain"));
    return {
      id, name, hostId, archivedAt, agentId: agentId ?? null, primary: false, memoryEnabled: memoryEnabled ?? true,
      portrait: "square", color: defaultBotColor, role: "", offline,
      waiting: group.some(s => Object.keys(s.approvals).length > 0 ||
        s.tasks.some(t => ["lost", "decision", "limit"].includes(t.state))),
      running: group.some(s => s.running || s.tasks.some(t => t.state === "working")),
      unread: unread || failed ? { failed, id: unread?.unread ?? id, agentId: unread?.main } : undefined,
    };
  });
}
export function TeamAvatar({ faces, size = 30 }: { faces: Face[]; size?: number }) {
  const half = size / 2;
  return (
    <View style={{ width: size, height: size }}>
      {faces.slice(0, 4).map((bot, i) => (
        <View
          key={bot.id}
          style={{
            position: "absolute",
            left: faces.length === 3 && i === 2 ? half / 2 : (i % 2) * half,
            top: faces.length === 2 ? half / 2 : Math.floor(i / 2) * half,
          }}
        >
          <Portrait bot={bot} size={faces.length === 1 ? size : half} />
        </View>
      ))}
    </View>
  );
}
export function TeamMenu({ theme, more = false, items }: {
  theme: Theme; more?: boolean; items: [string, string, () => void][];
}) {
  const { t } = useTranslation(messages),
    anchor = useRef<View>(null),
    id = useId();
  const [show, setShow] = useState(false);
  const label = t(more ? "teamMore" : "teamAdd");
  return (
    <View ref={anchor} collapsable={false}>
      <Button theme={theme} compact={!more} iconOnly icon={more ? "Ellipsis" : "Plus"}
        label={label} onPress={() => setShow(!show)} />
      {show && (
        <SelectPopup {...{ anchor, id, label, theme }} menu desiredHeight={items.length * 48 + 16}
          minWidth={more ? 180 : 220} onClose={() => setShow(false)}>
          {items.map(([label, icon, action]) => (
            <Pressable
              key={label}
              accessibilityRole="menuitem"
              onPress={() => {
                setShow(false);
                action();
              }}
              style={{ ...row, minHeight: 44, paddingHorizontal: 12, gap: 8 }}
            >
              <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
              <ModalText theme={theme} color={icon === "Trash2" ? theme.colors.statusDanger : undefined}>
                {label}
              </ModalText>
            </Pressable>
          ))}
        </SelectPopup>
      )}
    </View>
  );
}
function Grid({ theme, bots, ids, selected, toggle, removing, status }: TeamView & {
  ids: string[]; selected?: string[]; toggle?: (id: string) => void;
  removing?: string[]; status?: (id: string) => string;
}) {
  const { t } = useTranslation(messages);
  const { inset } = useUiMetrics();
  const [width, setWidth] = useState(0);
  const gap = 4;
  const columns = Math.max(1, Math.floor((width + gap) / (68 + gap)));
  return (
    <ScrollView style={{ flexGrow: 0, maxHeight: inset === 16 ? 232 : 300 }} nestedScrollEnabled>
      <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ ...wrapRow, gap, paddingVertical: 2 }}>
        {ids.map((id) => {
          const b = bots.find((b) => b.id === id),
            checked = selected?.includes(id),
            bad = !b || !!b.archivedAt;
          const detail = bad ? t("teamArchived") : removing?.includes(id) ? t("teamRemoving") : status?.(id);
          return (
            <Pressable
              key={id}
              accessibilityRole={selected ? "checkbox" : "button"}
              aria-checked={checked}
              disabled={!toggle || (!!selected && bad)}
              onPress={() => toggle?.(id)}
              style={{
                alignItems: "center",
                justifyContent: "center",
                gap: 2,
                minHeight: 64,
                width: Math.max(1, (width - gap * (columns - 1)) / columns),
                borderRadius: 10,
                borderWidth: bad ? 1 : 0,
                borderStyle: "dashed",
                borderColor: theme.colors.statusWarning,
              }}
            >
              <View
                style={{
                  padding: 3,
                  borderRadius: 22,
                  borderWidth: 2,
                  borderColor: checked ? theme.colors.accent : "transparent",
                }}
              >
                {b ? <Portrait bot={b} size={32} /> : <Icon name="Bot" size={32} color={theme.colors.foregroundMuted} />}
                {checked && (
                  <View
                    style={{
                      position: "absolute",
                      right: -3,
                      bottom: -2,
                      borderRadius: 10,
                      padding: 2,
                      backgroundColor: theme.colors.accent,
                    }}
                  >
                    <Icon name="Check" size={12} color="#fff" />
                  </View>
                )}
              </View>
              <ModalText theme={theme} numberOfLines={1} strong={checked} size="caption">
                {b?.name ?? id.slice(0, 6)}
              </ModalText>
              {detail && (
                <ModalText
                  theme={theme}
                  size="caption"
                  muted
                  color={bad || removing?.includes(id) ? theme.colors.statusDanger : undefined}
                >
                  {detail}
                </ModalText>
              )}
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
}
function TeamMemory({ theme, id, hostId }: { theme: Theme; id: string; hostId: string }) {
  const data = useAssistantData();
  const details = useQuery({
    queryKey: ["assistants", id, "details", hostId],
    queryFn: () => data.call({ op: "memory", id, hostId, change: { action: "list", includeArchived: true } }),
    retry: false,
  });
  return <Collection {...{ theme, id, hostId, data, details }} tab="memory" locale={data.locale} />;
}

export function TeamEditor({ theme, bots, hostId, team, draft, close, open, addBot, starterTab }: Props & {
  starterTab?: StarterTab; team?: Team; draft?: Draft; close(): void; open(id: string): void; addBot(): void;
}) {
  const { t } = useTranslation(messages);
  const { inset } = useUiMetrics();
  const { sessions, run, error, setError, label, pending, teams } = useTeams(hostId);
  const data = useAssistantData();
  const [tab, setTab] = useState<"starterTeam" | "starters" | "memory">(starterTab ? "starters" : "starterTeam");
  const [visited, visit] = useState(!!starterTab);
  const initial = draft ?? team;
  const [editingVersion] = useState(initial?.version);
  const [profile, set] = useState<TeamProfile>(() => ({
    name: initial?.name ?? "", instructions: initial?.instructions ?? "",
    members: initial?.members ?? [], agentConfig: initial?.agentConfig,
  }));
  function update(fields: Partial<TeamProfile>) {
    setError("");
    set({ ...profile, ...fields });
  }
  const { members, name, instructions } = profile;
  const [selection, pick] = useState<string[]>();
  const [query, search] = useState("");
  const [confirm, ask] = useState<"archive" | "remove" | "restore" | undefined>(team?.archivedAt ? "restore" : undefined);
  const nameRef = useRef<TextInput>(null),
    rulesRef = useRef<TextInput>(null);
  const available = bots.filter((b) => !b.archivedAt);
  const searchTerm = query.trim().toLowerCase();
  const filtered = selection && searchTerm ? available.filter(b => b.name.toLowerCase().includes(searchTerm)) : available;
  const removed = team?.members.filter((id) => !members.includes(id)) ?? [];
  const duplicate = teams?.find((x) => x.name === name.trim() && x.id !== team?.id);
  const start = () => {
    search("");
    pick(members.filter((id) => available.some((b) => b.id === id)));
    setError("");
  };
  const back = () => {
    if (selection) pick(undefined);
    else if (confirm && confirm !== "restore") ask(undefined);
    else close();
    setError("");
  };
  const title = selection ? t("teamPick")
    : confirm === "remove" ? t("teamRemove", { names: roster(removed, bots).map(b => b.name).join("、") })
    : confirm === "archive" ? t("teamArchive")
    : confirm === "restore" ? t("teamRestore")
    : team?.name ?? t(draft ? "teamEdit" : "teamNew");
  const faces = roster(members, bots);
  async function save() {
    if (confirm !== "archive" && confirm !== "restore") {
      try {
        validateTeam(profile, bots);
      } catch (e) {
        if (!name.trim()) nameRef.current?.focus();
        else if (members.length < MIN_TEAM_MEMBERS || members.some((id) => !available.some((b) => b.id === id))) start();
        else rulesRef.current?.focus();
        setError(label(e));
        return;
      }
      if (removed.length && !confirm) {
        ask("remove");
        return;
      }
    }
    const r = await run({
      op: confirm === "archive" || confirm === "restore" ? confirm : draft ? "update" : "save",
      main: draft?.agentId,
      id: initial?.id,
      version: editingVersion,
      profile,
      confirmed: confirm === "remove",
    });
    if (!r) return;
    close();
    if (!team && r.team) open(r.team.id);
  }
  const tasks = confirm === "archive" ? sessions?.filter(s => s.team === team?.id)
    .flatMap(s => s.tasks.filter(task => task.state === "working")) ?? [] : [];
  const cancel = <Button theme={theme} label={t("cancel")} onPress={back} />;
  return (
    <Modal
      open
      title={title}
      icon={!selection && faces.length ? <TeamAvatar faces={faces} size={team ? 24 : 30} /> : undefined}
      onOpenChange={(v) => {
        if (!v) back();
      }}
    >
      <Modal.Content contentContainerStyle={{ paddingHorizontal: inset, paddingVertical: 20, gap: 12 }}>
        {team && !selection && !confirm && <SettingsTabs theme={theme} tabs={["starterTeam", "starters", "memory"] as const}
          selected={tab} label={t} onSelect={value => { if (value === "starters") visit(true); setTab(value); setError(""); }} />}
        {team && visited && <View style={{ display: tab === "starters" ? "flex" : "none" }}>
          <StarterSettings {...{ theme, hostId, close }} owner={"team:" + team.id} initial={starterTab} />
        </View>}
        {tab === "starters" ? null : tab === "memory" && team ? (
          <TeamMemory theme={theme} id={"team:" + team.id} hostId={hostId} />
        ) : selection ? (
          <>
            {available.length > 0 && (
              <Field theme={theme} hideLabel label={t("teamSearch")} placeholder={t("teamSearch")} value={query}
                onChangeText={text => { setError(""); search(text); }} />
            )}
            {filtered.length ? (
              <Grid
                theme={theme}
                bots={bots}
                ids={filtered.map((b) => b.id)}
                selected={selection}
                toggle={(id) => {
                  setError("");
                  pick(selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id]);
                }}
              />
            ) : (
              <View style={{ alignItems: "center", gap: 8, paddingVertical: 36 }}>
                <Icon name={available.length ? "Search" : "Bot"} size={30} color={theme.colors.foregroundMuted} />
                <ModalText theme={theme} strong>
                  {t(available.length ? "teamNoMatch" : "teamEmpty")}
                </ModalText>
                <ModalText theme={theme} muted>
                  {available.length ? query : t("teamEmptyHint")}
                </ModalText>
                <Button
                  theme={theme}
                  primary={!available.length}
                  label={t(available.length ? "teamClear" : "teamNewBot")}
                  onPress={available.length ? () => search("") : addBot}
                />
              </View>
            )}
            {available.length > 0 && available.length < MIN_TEAM_MEMBERS && (
              <View style={{ ...wrapRow, justifyContent: "space-between" }}>
                <ModalText theme={theme} muted>{t("teamMembersRequired")}</ModalText>
                <TextAction theme={theme} label={t("teamNewBot")} onPress={addBot} />
              </View>
            )}
            {available.length > 0 && (
              <ActionBar>
                {cancel}
                <Button
                  theme={theme}
                  primary
                  disabled={available.length < MIN_TEAM_MEMBERS}
                  label={t("teamDone")}
                  onPress={() => {
                    if (selection.length < MIN_TEAM_MEMBERS) return setError(t("teamMembersRequired"));
                    set({ ...profile, members: selection });
                    back();
                  }}
                />
              </ActionBar>
            )}
          </>
        ) : confirm ? (
          <>
            {confirm === "remove" ? (
              <Grid theme={theme} bots={bots} ids={team!.members} removing={removed} />
            ) : (
              <ModalText theme={theme} strong>
                {team?.name}
              </ModalText>
            )}
            {tasks.map(task => (
              <ModalText key={task.id} theme={theme}>{bots.find(b => b.id === task.owner)?.name} · {task.task}</ModalText>
            ))}
            <ModalText theme={theme}>
              {t(confirm === "archive" ? "teamArchiveHint" : confirm === "restore" ? "teamRestoreHint" : "teamRemoveHint")}
            </ModalText>
            <ActionBar>
              {cancel}
              <Button
                theme={theme}
                danger={confirm !== "restore"}
                busy={pending}
                label={t(
                  confirm === "archive" ? "teamArchiveConfirm" : confirm === "restore" ? "teamRestore" : "teamRemoveConfirm",
                )}
                onPress={save}
              />
            </ActionBar>
          </>
        ) : (
          <>
            <Field theme={theme} inputRef={nameRef} label={t("teamName")} value={name} maxLength={120}
              placeholder={t("teamExample")} onChangeText={name => update({ name })} />
            <View style={{ ...row, justifyContent: "space-between" }}>
              <ModalText theme={theme} strong>
                {t("teamMembers")}
              </ModalText>
              <TextAction theme={theme} label={t("teamPick")} onPress={start} />
            </View>
            {members.length ? (
              <Grid theme={theme} bots={bots} ids={members} toggle={start} />
            ) : (
              <View style={{ alignSelf: "flex-start" }}>
                <Button theme={theme} outline icon="Plus" label={t("teamAdd")} onPress={start} />
              </View>
            )}
            <Field theme={theme} inputRef={rulesRef} label={t("teamInstructions")} value={instructions}
              multiline maxLength={16000} placeholder={t("teamHint")} onChangeText={instructions => update({ instructions })} />
            <BotAgentSettings {...{ theme, data, hostId, pending }} title={t("teamModel")} defaultsHint={t("teamModelHint")}
              config={profile.agentConfig} onChange={agentConfig => update({ agentConfig })} />
            <ActionBar
              leading={team && <Button theme={theme} danger quiet label={t("teamArchive")} onPress={() => ask("archive")} />}
            >
              {cancel}
              <Button
                theme={theme}
                primary
                busy={pending}
                label={t(team ? "teamSave" : draft ? "teamUpdate" : "teamCreate")}
                onPress={save}
              />
            </ActionBar>
          </>
        )}
        {error && !(selection && available.length < MIN_TEAM_MEMBERS) && (
          <ModalText theme={theme} color={theme.colors.statusDanger}>
            {error}
          </ModalText>
        )}
        {error && duplicate && !duplicate.archivedAt && (
          <Button
            theme={theme}
            label={t("teamOpen")}
            onPress={() => {
              close();
              open(duplicate.id);
            }}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}

type RowProps = PluginTimelineItemProps<z.infer<typeof teamRow>> & { navigate: (id: string) => void };
function Review({ theme, title, status, children, actions }: {
  theme: Theme; title: string; status: string; children: ReactNode; actions?: ReactNode;
}) {
  return (
    <FormCard theme={theme} title={title} icon="Users"
      headingAction={<View style={{ marginLeft: "auto" }}><Muted theme={theme}>{status}</Muted></View>}>
      {children}
      {actions && <ActionBar>{actions}</ActionBar>}
    </FormCard>
  );
}
function Profile({ theme, profile, bots }: { theme: Theme; profile: TeamProfile; bots: Bot[] }) {
  const { t } = useTranslation(messages);
  return (
    <View style={row}>
      <TeamAvatar size={47} faces={roster(profile.members, bots)} />
      <View style={{ flex: 1 }}>
        <ModalText theme={theme} strong>
          {profile.name}
        </ModalText>
        <Muted theme={theme}>
          {t("teamLocal", { count: profile.members.length })}
        </Muted>
      </View>
    </View>
  );
}
function DraftCard({ theme, host, agentId, item, navigate, bots }: RowProps & { bots: Bot[] }) {
  const { t } = useTranslation(messages),
    invoke = useRpc(teamRpc),
    hosts = useHosts();
  const { run, error, pending, teams } = useTeams(host.id);
  const [candidate, choose] = useState<string>();
  const [editing, edit] = useState(false),
    [adding, add] = useState(false),
    [discard, ask] = useState(false);
  const id = item.data.id;
  const query = useQuery({
    queryKey: ["teams", host.id, "draft", agentId, id],
    queryFn: () => invoke({ op: "draft", id, main: agentId }),
    refetchInterval: (q) => (["pending", "later"].includes(q.state.data?.draft?.status ?? "") ? 3000 : false),
  });
  const draft = query.data?.draft;
  if (!draft) return query.isLoading ? null : <ModalText theme={theme}>{t("teamUnavailable")}</ModalText>;
  const { name, members, instructions, status, version, missing } = draft;
  const tooFew = members.length < MIN_TEAM_MEMBERS;
  const invalid = members.some((id) => !bots.find((b) => b.id === id && !b.archivedAt));
  const duplicate = teams?.find((x) => x.name === name.trim());
  async function act(op: Input["op"]) {
    const r = await run({ op, main: agentId, id, version });
    if (r) ask(false);
  }
  async function open(id: string) {
    const r = await run({ op: "open", id });
    if (r?.main) navigate(r.main);
  }
  const more = (
    <TeamMenu
      theme={theme}
      more
      items={[
        [t("teamEdit"), "Pencil", () => edit(true)],
        [t("teamLater"), "Clock", () => act("later")],
        [t("teamDiscard"), "Trash2", () => ask(true)],
      ]}
    />
  );
  const created = status === "created";
  const label = created ? "teamCreated" : status === "later" ? "teamDeferred" : status === "discarded" ? "teamDiscarded"
    : invalid || tooFew || missing.length ? "teamMatch" : version > 1 ? "teamRevised" : "teamReview";
  return (
    <>
      <Review
        theme={theme}
        title={created ? name : t("teamCreate")}
        status={t(label)}
        actions={
          created ? (
            <Button theme={theme} primary label={t("teamOpen")} onPress={() => open(draft.teamId!)} />
          ) : status === "discarded" || status === "later" ? (
            <Button theme={theme} primary={status === "later"} label={t(status === "later" ? "teamContinue" : "teamRestart")}
              onPress={() => edit(true)} />
          ) : missing.length ? (
            <>
              {more}
              <Button theme={theme} label={t("teamPick")} onPress={() => edit(true)} />
              <Button theme={theme} primary label={t("teamNewBot")} onPress={() => add(true)} />
            </>
          ) : (
            <>
              {more}
              <Button
                theme={theme}
                primary
                busy={pending}
                label={t(invalid ? "teamReplace" : tooFew ? "teamPick" : "teamConfirm")}
                onPress={() => (invalid || tooFew ? edit(true) : act("confirm"))}
              />
            </>
          )
        }
      >
        {status === "pending" && version > 1 && draft.changes.length > 0 && (
          <Muted theme={theme}>
            {t("teamChanged")} ·{" "}
            {draft.changes.map(key => {
              switch (key) {
                case "name": return t("teamName");
                case "instructions": return t("teamInstructions");
                case "members": return t("teamMembers");
                case "agentConfig": return t("agentModelConfig");
              }
            }).filter(Boolean).join(" / ")}
          </Muted>
        )}
        {status === "pending" && (invalid || tooFew) && (
          <ModalText theme={theme} color={theme.colors.statusWarning}>
            {t(invalid ? "teamInvalid" : "teamMembersRequired")}
          </ModalText>
        )}
        {status === "pending" || created ? (
          <>
            <Profile theme={theme} profile={draft} bots={bots} />
            <Grid theme={theme} bots={bots} ids={members} toggle={invalid ? () => edit(true) : undefined} />
            {missing.length > 0 && (
              <>
                <ModalText theme={theme} color={theme.colors.statusWarning}>
                  {missing.join("、")} · {t("teamMissing")}
                </ModalText>
                <Grid
                  theme={theme}
                  bots={bots}
                  ids={bots.filter((b) => !b.archivedAt && missing.includes(b.name)).map((b) => b.id)}
                  status={(id) => [bots.find((b) => b.id === id)?.delegationNote, host.label].filter(Boolean).join(" · ")}
                  toggle={(id) => {
                    edit(true);
                    choose(id);
                  }}
                />
              </>
            )}
            {!created && (
              <>
                <Muted theme={theme}>
                  {t("teamInstructions")}
                </Muted>
                <ModalText theme={theme}>{instructions}</ModalText>
                {draft.agentConfig && <ModalText theme={theme}>
                  {t("agentModelConfig")} · {agentConfigSummary(draft.agentConfig, t("hostDefault"))}
                </ModalText>}
              </>
            )}
          </>
        ) : (
          <ModalText theme={theme}>{name}</ModalText>
        )}
        {error && (
          <ModalText theme={theme} color={theme.colors.statusDanger}>
            {error}
          </ModalText>
        )}
        {error && duplicate && <TextAction theme={theme} label={t("teamOpen")} onPress={() => open(duplicate.id)} />}
      </Review>
      {editing && (
        <TeamEditor
          theme={theme}
          bots={bots}
          draft={
            status === "discarded"
              ? undefined
              : candidate
                ? { ...draft, members: [...new Set([...members, candidate])] }
                : draft
          }
          hostId={host.id}
          addBot={() => add(true)}
          close={() => {
            edit(false);
            choose(undefined);
          }}
          open={open}
        />
      )}
      {adding && (
        <Modal open title={t("teamNewBot")} onOpenChange={add}>
          <Modal.Content contentContainerStyle={{ padding: 20 }}>
            <AssistantSettings
              theme={theme}
              hosts={hosts}
              currentHostId={host.id}
              currentHostLabel={host.label}
              hostId={host.id}
              live={false}
              onClose={() => add(false)}
            />
          </Modal.Content>
        </Modal>
      )}
      {discard && (
        <Modal open title={t("teamDiscard")} onOpenChange={ask}>
          <Modal.Content contentContainerStyle={{ padding: 20, gap: 12 }}>
            <Profile theme={theme} profile={draft} bots={bots} />
            <ModalText theme={theme}>{t("teamDiscardHint")}</ModalText>
            <ActionBar>
              <Button theme={theme} label={t("cancel")} onPress={() => ask(false)} />
              <Button theme={theme} danger label={t("teamDiscard")} onPress={() => act("discard")} />
            </ActionBar>
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
const expandedTeamPosts = new Set<string>();

function TeamMessageBody({ previewId, body, theme, background }: {
  previewId: string; body: string; theme: Theme; background: string;
}) {
  const { t } = useTranslation(messages);
  const { target, fontFamily, fontSize } = useUiMetrics();
  const [expanded, setExpanded] = useState(() => expandedTeamPosts.has(previewId));
  const [height, setHeight] = useState<number>();
  const content = useRef<View>(null);
  const web = Platform.OS === "web";
  useLayoutEffect(() => {
    if (!web) return;
    const measured = (content.current as unknown as HTMLElement | null)?.getBoundingClientRect().height;
    if (measured) setHeight(measured);
  }, [web, body, fontFamily, fontSize]);
  const { maxHeight, showToggle, showFade } = teamMessagePreview(height, expanded);
  const gradient = `linear-gradient(180deg, transparent, ${background})`;
  const toggleColor = readableMuted(theme.colors.accent, theme.colors.foreground, background);
  return (
    <>
      <View style={maxHeight === undefined ? undefined : { maxHeight, overflow: web ? "hidden" : "scroll" }}>
        <View ref={content} style={{ flexShrink: 0 }} onLayout={({ nativeEvent }) => {
          if (nativeEvent.layout.height > 0) setHeight(nativeEvent.layout.height);
        }}>
          <Markdown>{body}</Markdown>
        </View>
        {showFade && <View pointerEvents="none" style={{
          position: "absolute", bottom: 0, left: 0, right: 0, height: 48,
          ...(web ? { backgroundImage: gradient } : { experimental_backgroundImage: gradient }),
        }} />}
      </View>
      {showToggle && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => {
            if (expanded) expandedTeamPosts.delete(previewId);
            else expandedTeamPosts.add(previewId);
            setExpanded(!expanded);
          }}
          style={{ alignSelf: "flex-start", minHeight: target, justifyContent: "center" }}
        >
          <ModalText theme={theme} size="caption" color={toggleColor}>
            {t(expanded ? "teamShowLess" : "teamShowMore")}
          </ModalText>
        </Pressable>
      )}
    </>
  );
}

function TeamMessage({ post, quote, theme, bots, open, previewId }: TeamView & {
  post: Post | (Pick<Post, "id" | "at" | "author"> & { status: "teamWorking" | "teamStopped" | "teamComplete" | "teamReview" });
  quote?: Post;
  previewId?: string;
  open?: () => void;
}) {
  const { t, locale } = useTranslation(messages);
  const { target, inset, fontFamily, fontSize } = useUiMetrics();
  const narrow = inset === 16;
  const [expanded, expand] = useState(false);
  const [hovered, hover] = useState(false);
  const [focused, focus] = useState(false);
  const [tipReady, setTipReady] = useState(false);
  const anchor = useRef<View>(null);
  const tipId = useId();
  useEffect(() => {
    if (!hovered || narrow) return;
    const timer = setTimeout(() => setTipReady(true), 320);
    return () => clearTimeout(timer);
  }, [hovered, narrow]);
  const showTip = !narrow && (focused || (hovered && tipReady));
  const name = (f: Face) => f.name + (bots.filter((b) => b.name === f.name).length > 1 ? " · " + f.id.slice(0, 5) : "");
  const author = name(post.author);
  const { surface0, foreground, accent } = theme.colors;
  const background = chatSurface(theme.colors);
  const dark = luminance(surface0) < 0.18;
  const quoteSize = Math.max(10, fontSize - (narrow ? 1 : 2));
  let body = "text" in post ? post.text : "";
  if ("target" in post && post.target && !quote && !body.startsWith("@" + post.target.name)) {
    const mention = name(post.target).replace(/([\\`*_\[\]<>~|])/g, "\\$1");
    body = "**@" + mention + "**" + (body.includes("\n") ? "\n\n" : "　") + body;
  }
  return (
    <View style={{ marginBottom: narrow ? 8 : 14 }}>
      <View style={{ ...row, gap: 9 }}>
        <Pressable
          ref={anchor}
          disabled={!open}
          accessibilityRole={open ? "button" : undefined}
          accessibilityLabel={open ? author + " · " + t("teamDetails") : author}
          onPress={open}
          onHoverIn={() => hover(true)}
          onHoverOut={() => {
            hover(false);
            setTipReady(false);
          }}
          onFocus={() => focus(true)}
          onBlur={() => focus(false)}
          style={{ ...row, gap: narrow ? 6 : 9, flexShrink: 1, minHeight: target }}
        >
          <Portrait bot={bots.find((bot) => bot.id === post.author.id) ?? post.author} size={30} />
          <View style={{ flexShrink: 1 }}>
            <ModalText
              theme={theme}
              compact={!narrow}
              strong
              numberOfLines={1}
              color={hovered || focused ? readableMuted(accent, foreground, surface0) : foreground}
            >
              {author}
            </ModalText>
          </View>
        </Pressable>
        {open && showTip && (
          <Tooltip anchor={anchor} id={tipId} theme={theme} compact>
            <ModalText theme={theme} size="caption">{t("teamDetails")}</ModalText>
          </Tooltip>
        )}
        <Muted theme={theme}>
          {new Date(post.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}
        </Muted>
      </View>
      <View style={{ width: narrow ? "100%" : quote ? "88%" : "82%", paddingLeft: narrow ? 36 : 39, paddingRight: narrow ? 6 : 0 }}>
        <View
          nativeID={"team-" + post.id}
          style={{
            alignSelf: "flex-start",
            maxWidth: "100%",
            minWidth: 0,
            marginTop: narrow ? 0 : 2,
            paddingHorizontal: narrow ? 13 : 16,
            paddingVertical: narrow ? 10 : 12,
            borderRadius: 16,
            borderTopLeftRadius: 2,
            backgroundColor: background,
          }}
        >
          {quote && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={name(quote.author) + " · " + t("teamQuote") + " · " + quote.text}
              style={{
                ...row,
                gap: 5,
                maxWidth: "100%",
                minHeight: target,
                marginTop: expanded ? 0 : narrow ? -10 : -6,
                marginBottom: expanded ? 7 : narrow ? -2 : 1,
                borderRadius: 4,
              }}
              onPress={() => {
                const node = Platform.OS === "web" ? globalThis.document?.getElementById("team-" + quote.id) : null;
                if (!node) return expand(!expanded);
                const reduced = node.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches;
                node.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
                const ring = `0 0 0 2px ${accent}`;
                node.animate?.({ boxShadow: [ring, ring] }, 1300);
              }}
            >
              {({ hovered, focused, pressed }: PressableStateCallbackType & { hovered?: boolean; focused?: boolean }) => {
                const color = hovered || focused || pressed ? accent : dark ? "#c6cbc9" : "#585c62";
                const caption = { color, fontFamily, fontSize: quoteSize, lineHeight: Math.ceil(quoteSize * 1.5) };
                return (
                  <>
                    <Icon name="Reply" size={14} color={color} />
                    <Text numberOfLines={1} style={{
                      ...caption, maxWidth: "40%", fontWeight: "500",
                      textDecorationLine: hovered || focused ? "underline" : "none",
                    }}>
                      {name(quote.author)}
                    </Text>
                    <Text numberOfLines={expanded ? undefined : 1} style={{ ...caption, minWidth: 0, flexShrink: 1, marginLeft: 3 }}>
                      {expanded ? quote.text : quote.text.replace(/\s+/g, " ").trim()}
                    </Text>
                  </>
                );
              }}
            </Pressable>
          )}
          {"status" in post ? (
            <View style={row}>
              {post.status === "teamWorking" && <ActivityIndicator size="small" color={foreground} />}
              <ModalText theme={theme}>{t(post.status)}</ModalText>
            </View>
          ) : previewId ? <TeamMessageBody key={previewId} {...{ previewId, body, theme, background }} /> : <Markdown>{body}</Markdown>}
        </View>
      </View>
    </View>
  );
}
export function TeamStop({ client, main, team, theme, hostId, bots }: Props & {
  client: PluginClientContext; main: string; team: Team;
}) {
  const { t } = useTranslation(messages);
  const { run, error, pending } = useTeams(hostId);
  const [stopping, stop] = useState(false);
  useEffect(() => {
    if (!team.workspace || typeof client.addComposerPill !== "function") return;
    const pill = client.addComposerPill({
      id: "team-stop-" + main, workspaceId: team.workspace, agentId: main,
      button: { icon: "Square", title: messages.message("teamStop"),
        behavior: { kind: "action", onPress: () => stop(true) } },
    });
    return () => pill.remove();
  }, [client, main, team.workspace]);
  if (!stopping) return null;
  return (
    <Modal open title={t("teamStop")} onOpenChange={stop}>
      <Modal.Content contentContainerStyle={{ padding: 20, gap: 12 }}>
        <Profile theme={theme} profile={team} bots={bots} />
        <ModalText theme={theme}>{t("teamStopHint")}</ModalText>
        {error && <ModalText theme={theme} color={theme.colors.statusDanger}>{error}</ModalText>}
        <ActionBar>
          <Button theme={theme} label={t("cancel")} onPress={() => stop(false)} />
          <Button
            theme={theme}
            danger
            busy={pending}
            label={t("teamStop")}
            onPress={async () => {
              if (await run({ op: "stop", main })) stop(false);
            }}
          />
        </ActionBar>
      </Modal.Content>
    </Modal>
  );
}

function TeamActions({ theme, session, team, bots, open, hostId, latest }: Props & {
  latest: boolean; session: Progress; team: Team; open: (id: string) => void;
}) {
  const { t } = useTranslation(messages),
    { run, error, pending, offline } = useTeams(hostId);
  const { tasks: work, main, children, approvals } = session;
  const issues = work.filter((x) => !["working", "complete", "stopped"].includes(x.state));
  const available = issues.length ? team.members.filter(id => bots.some(b => b.id === id && !b.archivedAt)) : [];
  return (
    <View style={{ gap: 10 }}>
      {!team.archivedAt && work.filter(task => task.state === "stopped").map(task => (
        <View key={task.id} style={row}>
          <View style={{ flex: 1 }}><ModalText theme={theme} muted numberOfLines={1}>
            {bots.find(b => b.id === task.owner)?.name} · {task.task}
          </ModalText></View>
          <Button theme={theme} label={t("teamResume")} disabled={offline || pending}
            onPress={() => run({ op: "retry", id: task.id, main, version: task.revision })} />
        </View>
      ))}
      {latest && Object.entries(approvals)
        .filter(([id]) => id !== main)
        .flatMap(([id, requests]) =>
          Object.entries(requests).map(([requestId, title]) => (
            <Review
              key={requestId}
              theme={theme}
              title={t("teamNeeds")}
              status={bots.find((b) => children[b.id] === id)?.name ?? ""}
              actions={<Button theme={theme} primary label={t("teamApproval")} onPress={() => open(id)} />}
            >
              <ModalText theme={theme}>{title}</ModalText>
            </Review>
          )),
        )}
      {latest && offline && (
        <Review
          theme={theme}
          title={t("offline")}
          status=""
          actions={<Button theme={theme} label={t("retry")} onPress={() => run({ op: "list" })} />}
        >
          <ModalText theme={theme}>{t("teamOffline")}</ModalText>
        </Review>
      )}
      {latest && session.uncertain && (
        <Review
          theme={theme}
          title={t("teamReview")}
          status=""
          actions={<Button theme={theme} label={t("teamRecheck")} onPress={() => run({ op: "recheck", main })} />}
        >
          <ModalText theme={theme}>{t("teamSend")}</ModalText>
        </Review>
      )}
      {issues.map((task) => {
        const lost = task.state === "lost";
        const canRetry = available.includes(task.owner);
        const alternatives = task.state === "uncertain" ? [] : available.filter(id => id !== task.owner);
        const retry = (target?: string) =>
          run({ op: lost ? "rebuild" : "retry", id: task.id, main, target, version: task.revision });
        const transferLabel = (id: string) => t("teamTransfer", { name: bots.find((b) => b.id === id)!.name });
        const transfer = canRetry ? undefined : alternatives[0];
        const options = transfer === undefined ? alternatives : alternatives.filter(id => id !== transfer);
        return (
          <Review
            key={task.id}
            theme={theme}
            title={t(lost ? "teamLost" : task.state === "decision" ? "teamDecision"
              : task.state === "limit" ? "teamLimit" : task.state === "uncertain" ? "teamUnknown" : "teamFailed")}
            status={t("teamReview")}
            actions={
              <>
                {options.length && !offline ? (
                  <TeamMenu
                    theme={theme}
                    more
                    items={options.map((id) => [transferLabel(id), "ArrowRight", () => retry(id)])}
                  />
                ) : null}
                <Button
                  theme={theme}
                  busy={pending}
                  disabled={offline}
                  label={
                    transfer
                      ? transferLabel(transfer)
                      : t(task.state === "uncertain" ? "teamRecheck" : lost ? "teamRebuild" : "retry")
                  }
                  primary
                  onPress={() => (task.state === "uncertain" ? run({ op: "recheck", main }) : retry(transfer))}
                />
              </>
            }
          >
            <ModalText theme={theme}>
              {bots.find((b) => b.id === task.owner)?.name} · {task.task}
            </ModalText>
            <ModalText theme={theme} muted>
              {lost ? t("teamRebuildHint") : task.reason === "teamUnfinished" || task.reason === "teamInvalid"
                ? t(task.reason) : task.reason}
            </ModalText>
          </Review>
        );
      })}
      {error && (
        <ModalText theme={theme} color={theme.colors.statusDanger}>
          {error}
        </ModalText>
      )}
    </View>
  );
}
export function TeamRow(props: RowProps & { intro(team: Team): ReactNode }) {
  const { agentId: main, theme, host, item: { data }, navigate } = props;
  const invoke = useRpc(teamRpc),
    { t } = useTranslation(messages);
  const assistant = useAssistantData(),
    hosts = useHosts();
  const list = useAssistantList(assistant, host.id, hosts);
  const bots = (list.data?.bots ?? []).filter((b) => (b.hostId ?? host.id) === host.id);
  const { sessions, teams, run, error } = useTeams(host.id);
  const d = sessions?.find((s) => s.main === main),
    team = teams?.find((t) => t.id === d?.team);
  const { kind, id } = data;
  const bubble = kind === "member" ? d?.bubbles?.find(b => b.id === id) : undefined;
  const postId = kind === "post" ? id : bubble?.postId;
  const [composer] = useComposers({ agentId: main }),
    [focused] = useComposers({ focused: true });
  const result = useQuery({
    queryKey: ["team-row", host.id, main, postId],
    enabled: !!postId,
    queryFn: () => invoke({ op: "row", main, id: postId }),
    staleTime: Infinity,
  });
  const post = result.data?.post;
  useEffect(() => {
    if (kind === "intro" && composer && team?.firstTask && team.agentId === main) {
      if (!composer.prompt.trim()) composer.setPrompt(team.firstTask);
      void invoke({ op: "prefill", main, id: team.id });
    }
  }, [kind, composer, team?.firstTask, main]);
  useEffect(() => {
    if (composer && composer === focused && post && post.id === d?.unread) void invoke({ op: "read", main, id: post.id });
  }, [composer, focused, post, d?.unread, main]);
  async function open(target: string) {
    const r = await run({ op: "child", main, id: postId ?? id, target });
    if (r?.main) navigate(r.main);
  }
  if (kind === "draft") return <DraftCard {...props} bots={bots} />;
  if (kind === "intro") return team ? props.intro(team) : null;
  const task = d?.tasks.find(t => t.id === (bubble?.taskId ?? id));
  const author = bots.find(b => b.id === bubble?.member);
  const child = author && d?.children[author.id];
  const last = d?.bubbles?.at(-1);
  const latest = last ? last.id === id : kind === "progress" && d?.tasks.at(-1)?.id === id;
  const own = bubble && d?.bubbles?.findLast(b => b.taskId === bubble.taskId)?.id === id;
  const tasks = kind === "progress"
    ? d?.tasks.filter(t => t.batch === task?.batch && !d.bubbles?.some(b => b.taskId === t.id))
    : own && task ? [task] : [];
  const status = task?.state === "stopped" || (bubble?.inactive && !own) ? "teamStopped"
    : task?.state === "complete" ? "teamComplete"
    : task?.state === "working" && !bubble?.inactive ? "teamWorking" : "teamReview";
  return (
    <>
      {post ? (
        <TeamMessage {...{ theme, post, bots }} quote={result.data?.quote}
          previewId={JSON.stringify([host.id, main, post.id])} open={() => open(post.agentId)} />
      ) : postId && !result.isLoading ? (
        <ModalText theme={theme}>{t("teamUnavailable")}</ModalText>
      ) : bubble && author && task ? (
        <TeamMessage theme={theme} bots={bots} post={{ id, author, at: bubble.at, status }}
          open={child && task.state !== "lost" ? () => open(child) : undefined} />
      ) : null}
      {team && d && tasks && (latest || tasks.some(t => !["working", "complete"].includes(t.state))) && (
        <TeamActions {...{ theme, team, bots, open, latest }} hostId={host.id} session={{ ...d, tasks }} />
      )}
      {error && <ModalText theme={theme}>{error}</ModalText>}
    </>
  );
}
