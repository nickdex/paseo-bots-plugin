import { TeamAvatar, TeamEditor, TeamMenu, TeamStop, teamTiles, useTeams } from "./teams";
import { TEAM, type Team } from "../shared/teams";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { useAgent, useAgents, useComposers, useHosts, type AgentRef, type PluginComposer, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { AccessibilityInfo, ActivityIndicator, Animated, Easing, Platform, Pressable, Text, View, useWindowDimensions, type GestureResponderEvent, type ViewStyle } from "react-native";
import { BOT_HOST_METADATA_KEY, BOT_METADATA_KEY, type Bot, type ReviewScope } from "../shared/bots";
import { DELEGATION_BOT_KEY } from "../shared/delegation";
import { readTeamSnapshot, readSidebarValue, writeSidebarValue, sidebarOrder, useAssistantChanges, useAssistantData, useAssistantList, useSidebarOrder, type AssistantData } from "./data";
import { botOrderKey, sortSidebarBots } from "./sidebar-order";
import { clearSuspendedMailEvent, subscribeMailEventResume } from "./event-tasks";
import { AssistantSettings } from "./settings";
import { ArchivedBots, ArchivedBotsButton } from "./archived-bots";
import { useBotGridDrag } from "./bot-grid-drag";
import { BotShortcutHandlers, readFocusedAgentKey, subscribeToAgentFocus, type ShortcutTarget } from "./bot-shortcuts";
import { Button, ModalDismiss, ModalText, Muted, Portrait, Status, row, useUiMetrics, type Theme } from "./ui";

const lastChats = new Map<string, string>();
const chatKey = (hostId: string, workspaceId: string) => "personal-assistants:last-chat:" + JSON.stringify([hostId, workspaceId]);

const BOT_COLUMN_GAP = 6;
const BOT_DRAG_HOLD_MS = 250;

type BotTile = { key: string; bot: Bot; entering: boolean; leaving: boolean };

function useBotTiles(bots: Bot[] | undefined, hostId: string) {
  const visibleTiles = () => bots?.map((bot) => ({
    key: botOrderKey(bot, hostId), bot, entering: false, leaving: false,
  })) ?? [];
  const [state, setState] = useState(() => ({ bots, tiles: visibleTiles() }));
  if (bots !== state.bots) {
    const tiles = visibleTiles();
    if (state.bots && bots) {
      const nextKeys = new Set(tiles.map(({ key }) => key));
      const previousKeys = new Set(state.tiles.map(({ key }) => key));
      for (const tile of tiles) tile.entering = !previousKeys.has(tile.key);
      state.tiles.forEach((tile, index) => {
        if (!nextKeys.has(tile.key)) tiles.splice(index, 0, { ...tile, leaving: true });
      });
    }
    setState({ bots, tiles });
  }
  const removeTile = useCallback((key: string) => {
    setState((previous) => ({ ...previous, tiles: previous.tiles.filter((tile) => tile.key !== key || !tile.leaving) }));
  }, []);
  return { tiles: state.tiles, removeTile };
}

function AnimatedBotTile({ tile, width, reduceMotion, onExited, tileRef, offset, previewing, shiftX, shiftY, children }: {
  tile: BotTile; width: number | "100%"; reduceMotion: boolean; onExited(key: string): void;
  tileRef: Ref<View>; offset?: Animated.ValueXY; previewing: boolean; shiftX: number; shiftY: number; children: ReactNode;
}) {
  const { key, entering, leaving } = tile;
  const [progress] = useState(() => new Animated.Value(entering && !reduceMotion ? 0 : 1));
  const [shift] = useState(() => new Animated.ValueXY());
  useLayoutEffect(() => {
    const toValue = { x: shiftX, y: shiftY };
    if (!previewing || reduceMotion) {
      shift.setValue(toValue);
      return;
    }
    const transition = Animated.timing(shift, { toValue, duration: 150, easing: Easing.out(Easing.quad),
      useNativeDriver: Platform.OS !== "web", isInteraction: false });
    transition.start();
    return () => transition.stop();
  }, [shift, shiftX, shiftY, previewing, reduceMotion]);
  useEffect(() => {
    const toValue = leaving ? 0 : 1;
    if (reduceMotion) {
      progress.setValue(toValue);
      if (leaving) onExited(key);
      return;
    }
    const transition = Animated.timing(progress, { toValue, duration: 160, easing: Easing.out(Easing.quad),
      useNativeDriver: Platform.OS !== "web", isInteraction: false });
    transition.start(({ finished }) => { if (finished && leaving) onExited(key); });
    return () => transition.stop();
  }, [progress, leaving, key, onExited, reduceMotion]);
  const translation = offset ?? (previewing ? shift : undefined);
  return <Animated.View ref={tileRef} pointerEvents={leaving ? "none" : "auto"} accessibilityElementsHidden={leaving}
    importantForAccessibility={leaving ? "no-hide-descendants" : "auto"} aria-hidden={leaving}
    style={{ width, opacity: progress, zIndex: offset ? 1 : undefined,
      transform: [...(translation?.getTranslateTransform() ?? []),
        { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }] }}>
    {children}
  </Animated.View>;
}

function SidebarAction({ theme, label, icon, onPress, visible = true }: {
  theme: Theme; label: string; icon: string; onPress(): void; visible?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const shown = visible || focused;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      pointerEvents={shown ? "auto" : "none"} hitSlop={8} style={({ pressed }) => ({
        width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 8,
        opacity: shown ? 1 : 0,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      })}>
      <Icon name={icon} size={14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

function RunningRing({ color, reduceMotion }: { color: string; reduceMotion: boolean }) {
  const [rotation] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (reduceMotion) return;
    const spin = Animated.loop(Animated.timing(rotation, {
      toValue: 1, duration: 900, easing: Easing.linear, useNativeDriver: Platform.OS !== "web", isInteraction: false,
    }));
    spin.start();
    return () => spin.stop();
  }, [rotation, reduceMotion]);
  const circle = { position: "absolute" as const, width: 12, height: 12, borderRadius: 6, borderWidth: 1.5 };
  return <>
    <View testID="paseo-bot-status-running-ring" style={{ ...circle, borderColor: color, opacity: 0.3 }} />
    <Animated.View style={{ ...circle, borderColor: "transparent", borderTopColor: color, opacity: 0.9,
      transform: [{ rotate: rotation.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }} />
  </>;
}

function usePortraitProgress(enabled: boolean, duration: number, loop: boolean) {
  const progress = useMemo(() => enabled ? new Animated.Value(0) : undefined, [enabled]);
  useEffect(() => {
    if (!progress) return;
    const step = Animated.timing(progress, {
      toValue: 100, duration, easing: Easing.linear, useNativeDriver: Platform.OS !== "web", isInteraction: false,
    });
    const animation = loop ? Animated.loop(step) : step;
    animation.start();
    return () => animation.stop();
  }, [progress, duration, loop]);
  return progress;
}

function BotPortrait({ faces, bot, hostId, theme, t, backdrop, pendingReview, hovered, reduceMotion }: {
  faces?: Bot[]; bot: Bot; hostId: string; theme: Theme; t: AssistantData["t"]; backdrop: string; pendingReview: boolean;
  hovered: boolean; reduceMotion: boolean;
}) {
  const agentId = bot.agentId ?? "";
  const state = useAgent({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }, (agent) => ({
    status: agent.status, nativeAttention: !agent.background && agent.requiresAttention,
    attentionReason: agent.attentionReason, backgroundWork: agent.backgroundWork?.count ?? 0,
  }));
  const waiting = !bot.offline && (pendingReview || Boolean(bot.waiting) || state?.attentionReason === "permission");
  const running = !bot.offline && (bot.running || state?.status === "running" || state?.status === "initializing" || Boolean(state?.backgroundWork));
  const failed = bot.unread?.failed || (state?.nativeAttention && state.attentionReason === "error");
  const finished = bot.unread || (state?.nativeAttention && state.attentionReason === "finished");
  const badge = waiting ? "pending" : bot.unread?.permission ? "permission" : failed ? "failed" : running ? "running" : finished ? "finished" : null;
  const color = { pending: theme.colors.statusWarning, permission: theme.colors.statusWarning, failed: theme.colors.statusDanger,
    running: theme.colors.accent, finished: theme.colors.statusSuccess };
  const labels = { pending: "botPendingReview", permission: "botPermissionUnread",
    failed: "botFailed", running: "botRunning", finished: "botFinished" } as const;
  const size = badge === "pending" || badge === "running" ? 14 : 8;
  const reading = usePortraitProgress(!reduceMotion && badge === "running", 3600, true);
  const greeting = usePortraitProgress(!reduceMotion && hovered, 400, false);
  return <View>
    {faces ? <TeamAvatar faces={faces} /> : <Portrait bot={bot} size={30} reading={reading} greeting={greeting}
      activity={badge === "permission" ? "pending" : badge} reduceMotion={reduceMotion} />}
    {badge && <View testID={"paseo-bot-status-" + badge} accessible
      accessibilityLabel={t(labels[badge])}
      accessibilityRole={badge === "running" ? "progressbar" : undefined}
      pointerEvents="none" style={{
        position: "absolute", right: 5 - size / 2, bottom: 6 - size / 2, width: size, height: size, borderRadius: size / 2,
        alignItems: "center", justifyContent: "center",
        backgroundColor: backdrop,
      }}>
      {badge === "running" && <RunningRing color={color.running} reduceMotion={reduceMotion} />}
      {badge === "pending"
        ? <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: color.pending,
          alignItems: "center", justifyContent: "center", gap: 1 }}>
          <View style={{ width: 1.5, height: 4, borderRadius: 1, backgroundColor: backdrop }} />
          <View style={{ width: 1.5, height: 1.5, borderRadius: 1, backgroundColor: backdrop }} />
        </View>
        : <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color[badge] }} />}
    </View>}
  </View>;
}

function AndroidBotPortraitPress({ children, onPress, onLongPress, onRelease, setPressed }: {
  children: ReactNode; onPress(): void; onLongPress(event: GestureResponderEvent): void;
  onRelease(): void; setPressed(pressed: boolean): void;
}) {
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout>; tap: boolean; release(): void } | null>(null);
  const clearPress = useCallback(() => {
    const current = press.current;
    if (!current) return;
    press.current = null;
    clearTimeout(current.timer);
    setPressed(false);
    current.release();
    return current;
  }, [setPressed]);
  useEffect(() => () => { clearPress(); }, [clearPress]);

  return <View collapsable={false}
    onStartShouldSetResponder={() => true}
    onResponderGrant={(event) => {
      event.persist();
      const { pageX: x, pageY: y } = event.nativeEvent;
      const timer = setTimeout(() => {
        if (!press.current) return;
        press.current.tap = false;
        onLongPress(event);
      }, BOT_DRAG_HOLD_MS);
      press.current = { x, y, timer, tap: true, release: onRelease };
      setPressed(true);
      // Android's native sidebar gesture can claim the first move before a JS responder sees it.
      return true;
    }}
    onResponderMove={({ nativeEvent }) => {
      const current = press.current;
      if (!current?.tap || Math.hypot(nativeEvent.pageX - current.x, nativeEvent.pageY - current.y) <= 10) return;
      clearTimeout(current.timer);
      current.tap = false;
      setPressed(false);
    }}
    onResponderRelease={() => { if (clearPress()?.tap) onPress(); }}
    onResponderTerminate={clearPress}>
    {children}
  </View>;
}

function NavigationTile({ theme, label, active, icon, onPress, settingsLabel, onSettings, touchLayout, unavailable, leaving, accessibilityLabel,
  onLongPress, onPressOut, dragging, reduceMotion }: {
  theme: Theme; label: string; active: boolean; icon(backdrop: string, hovered: boolean): ReactNode; onPress(): void;
  settingsLabel: string; onSettings(): void; touchLayout: boolean; unavailable: boolean; leaving: boolean; accessibilityLabel?: string;
  onLongPress?: (event: GestureResponderEvent) => void; onPressOut(): void; dragging: boolean; reduceMotion: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const [portraitPressed, setPortraitPressed] = useState(false);
  const { fontFamily, fontSize, target } = useUiMetrics();
  const [selection] = useState(() => new Animated.Value(active ? 1 : 0));
  useLayoutEffect(() => {
    const toValue = active ? 1 : 0;
    if (reduceMotion) return selection.setValue(toValue);
    const transition = Animated.timing(selection, { toValue, duration: 150, easing: Easing.out(Easing.quad),
      useNativeDriver: Platform.OS !== "web", isInteraction: false });
    transition.start();
    return () => transition.stop();
  }, [active, reduceMotion, selection]);
  const highlighted = hovered || dragging;
  const disabled = unavailable || leaving;
  const portrait = icon(active || highlighted ? theme.colors.surface1 : theme.colors.surface0, hovered);
  const androidDrag = Platform.OS === "android" && onLongPress;
  return <View onPointerEnter={({ nativeEvent }) => setHovered(nativeEvent.pointerType !== "touch")} onPointerLeave={() => setHovered(false)}
    style={{ borderRadius: 8, backgroundColor: highlighted ? theme.colors.surface1 : "transparent", opacity: unavailable ? 0.45 : 1 }}>
    <Animated.View pointerEvents="none" aria-hidden style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
      opacity: selection, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }} />
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} aria-selected={active}
      disabled={disabled} onPress={onPress} delayLongPress={BOT_DRAG_HOLD_MS}
      onLongPress={androidDrag ? undefined : onLongPress} onPressOut={onPressOut} style={({ pressed }) => ({
        minHeight: Math.max(target, 50), borderRadius: 8, borderWidth: 1,
        borderColor: "transparent", paddingHorizontal: 4, paddingVertical: 2,
        alignItems: "center", justifyContent: "center",
        backgroundColor: pressed || portraitPressed ? theme.colors.surface2 : "transparent",
      })}>
      {androidDrag
        ? <AndroidBotPortraitPress onPress={onPress} onLongPress={androidDrag} onRelease={onPressOut}
          setPressed={setPortraitPressed}>{portrait}</AndroidBotPortraitPress>
        : portrait}
      <Text numberOfLines={1} style={{ alignSelf: "stretch", textAlign: "center", color: theme.colors.foreground, fontFamily,
        fontSize: Math.round(fontSize * 12 / 14),
        fontWeight: active ? "600" : "400" }}>{label}</Text>
    </Pressable>
    {!disabled && <View pointerEvents="box-none" style={{ position: "absolute", top: 0, right: 0 }}>
      <SidebarAction {...{ theme }} label={settingsLabel} icon="Settings2" onPress={onSettings}
        visible={touchLayout || hovered} />
    </View>}
  </View>;
}

function AcknowledgeBotResult({ botId, agentId, resultId, hostId, focused, call }: {
  botId: string; agentId: string; resultId: string; hostId?: string; focused: PluginComposer; call: AssistantData["call"];
}) {
  const [composer] = useComposers({ agentId });
  const viewed = composer === focused;
  useEffect(() => {
    if (viewed) void call({ op: "viewed", id: botId, agentId, resultId, hostId }).catch(() => {});
  }, [viewed, call, botId, agentId, resultId, hostId]);
  return null;
}

export function AssistantSidebar({ theme, composerClient, host, layout, openScreen, reviewScopes, shortcutsEnabled, onOpenPluginSettings }: PluginSidebarItemProps & {
  reviewScopes?: ReadonlyMap<string, Pick<ReviewScope, "draftIds"> & Partial<Pick<ReviewScope, "botId">>>;
  shortcutsEnabled?: boolean;
  composerClient?: import("@getpaseo/plugin/client").PluginClientContext;
  onOpenPluginSettings?: () => void;
}) {
  const data = useAssistantData();
  const live = useAssistantChanges();
  const hosts = useHosts();
  const { t } = data;
  const { fontFamily, fontSize, target, inset } = useUiMetrics();
  const [focusedComposer] = useComposers({ focused: true });
  const focusedAgentKey = useSyncExternalStore(subscribeToAgentFocus, () => readFocusedAgentKey(composerClient, host.id), () => undefined);
  const activeBotId = focusedComposer?.agent.metadata[TEAM] ?? focusedComposer?.agent.metadata[BOT_METADATA_KEY] ?? focusedComposer?.agent.metadata[DELEGATION_BOT_KEY];
  const activeHostId = focusedComposer?.agent.metadata[BOT_HOST_METADATA_KEY] ?? host.id;
  const latestOpen = useRef(0);
  const childDismiss = useRef<(() => void) | null>(null);
  const [settings, setSettings] = useState<{ id?: string; hostId?: string; title: string } | null>(null);
  useEffect(() => subscribeMailEventResume((draft) => {
    if (draft.hostId !== host.id) return false;
    setSettings({ id: draft.id, hostId: draft.hostId, title: t("settings") });
    return true;
  }), [host.id, t]);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [gridWidth, setGridWidth] = useState(0);
  const browser = globalThis as { matchMedia?: (query: string) => { matches: boolean } };
  const [reduceMotion, setReduceMotion] = useState(() => browser.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  useEffect(() => {
    let mounted = true;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => { if (mounted) setReduceMotion(enabled); });
    return () => { mounted = false; subscription.remove(); };
  }, []);
  const botList = useAssistantList(data, host.id, hosts);
  const hostStatuses = JSON.stringify(hosts.map(({ serverId, status }) => [serverId, status]));
  const lastHostStatuses = useRef(hostStatuses);
  const { refetch } = botList;
  useEffect(() => {
    if (hostStatuses === lastHostStatuses.current) return;
    lastHostStatuses.current = hostStatuses;
    void refetch();
  }, [hostStatuses, refetch]);
  const order = useSidebarOrder();
  const teams = useTeams(host.id);
  const [editor, editTeam] = useState<Team | "new">();
  const addBot = () => setSettings({ title: t("add") });
  const sidebarTeams = useMemo(() => teams.teams ?? readTeamSnapshot(host.id) ?? [], [teams.teams, host.id]);
  async function editExistingTeam(id: string) {
    const current = teams.teams ?? (await teams.refetch()).data?.teams;
    const team = current?.find(item => item.id === id);
    if (team) editTeam(team);
    else teams.setError(t("teamUnavailable"));
  }
  const teamFor = (bot: Bot) => sidebarTeams.find(x => x.id === bot.id && bot.hostId === host.id);
  const localBots = (botList.data?.bots ?? []).filter(bot => (bot.hostId ?? host.id) === host.id);
  const listedBots = useMemo(() => botList.data?.bots && [...botList.data.bots,
    ...teamTiles(sidebarTeams, teams.sessions ?? [], host.id, teams.offline)],
    [botList.data?.bots, sidebarTeams, teams.sessions, teams.offline, host.id]);
  function openTeam(id: string) {
    const request = ++latestOpen.current;
    void teams.run({ op: "open", id }).then(result => {
      if (result?.main && request === latestOpen.current) openScreen({ screenId: "open-chat", params: { agentId: result.main, serverId: host.id } });
    });
  }
  const sortedBots = useMemo(() => listedBots && sortSidebarBots(listedBots, host.id, order.keys),
    [listedBots, host.id, order.keys]);
  const orderedBots = useMemo(() => sortedBots?.filter(({ archivedAt }) => !archivedAt), [sortedBots]);
  const archivedBots = sortedBots?.filter(({ archivedAt }) => archivedAt) ?? [];
  useEffect(() => {
    if (order.ready && sortedBots?.length) {
      // Include archived Bots so restoring returns them to their slot.
      void sidebarOrder.remember(sortedBots.map((bot) => botOrderKey(bot, host.id))).catch(() => {});
    }
  }, [host.id, order.ready, sortedBots]);
  const bots = orderedBots ?? [];
  const allBots = sortedBots ?? [];
  const { tiles, removeTile } = useBotTiles(orderedBots, host.id);
  const reachable = new Set(botList.data?.reachableHostIds ?? [host.id]);
  const registered = new Set(botList.data?.registeredHostIds ?? [host.id]);
  const settingsBot = settings?.id ? allBots.find((bot) => bot.id === settings.id && bot.hostId === settings.hostId) : undefined;
  const settingsHostLabel = settingsBot && (hosts.find(({ serverId }) => serverId === settingsBot.hostId)?.label || settingsBot.hostLabel);
  const { width } = useWindowDimensions();
  const sidebarMargin = layout.compact ? 0 : 8;
  const touchLayout = layout.compact || width < 500 || layout.platform !== "web" ||
    browser.matchMedia?.("(hover: none) and (pointer: coarse)").matches === true;
  const minTileWidth = layout.compact ? 80 : 70;
  const columns = Math.max(1, Math.floor((gridWidth + BOT_COLUMN_GAP) / (minTileWidth + BOT_COLUMN_GAP)));
  const availableWidth = Math.floor(gridWidth) - (columns - 1) * BOT_COLUMN_GAP;
  const tileWidth = Math.floor(availableWidth / columns);
  const extraPixels = availableWidth % columns;
  const findBotByAgent = (key: string | undefined) => key ? allBots.find((bot) =>
    bot.agentId && JSON.stringify([bot.hostId ?? host.id, bot.agentId]) === key) : undefined;
  const activeBot = findBotByAgent(focusedAgentKey) ??
    allBots.find((bot) => bot.id === activeBotId && (bot.hostId ?? host.id) === activeHostId);
  const unreadAgentId = activeBot?.unread?.agentId ?? activeBot?.agentId;
  const pendingReviewBots = new Set<string>();
  if (reviewScopes) {
    for (const [agentId, scope] of reviewScopes) {
      if (!scope.draftIds.length) continue;
      if (scope.botId) pendingReviewBots.add(scope.botId);
      const owner = allBots.find((bot) => (bot.hostId ?? host.id) === host.id && bot.agentId === agentId);
      if (owner) pendingReviewBots.add(owner.id);
    }
  }
  const chats = useAgents({
    where: a => !a.background && a.status !== "closed" && !a.parentAgentId && !a.labels["paseo.parent-agent-id"] &&
      typeof a.metadata[BOT_METADATA_KEY] === "string" && !a.metadata[TEAM],
    orderBy: "createdAt",
    groupBy: a => {
      const state = a.attentionReason === "permission" ? "choice" : a.requiresAttention ? "unread"
        : a.status === "running" || a.status === "initializing" || a.backgroundWork?.count ? "running" : "idle";
      return [a.workspaceId, "state:" + state];
    },
  });

  useEffect(() => {
    if (!focusedAgentKey && !focusedComposer) return;
    for (const group of chats) {
      if (group.key.startsWith("state:")) continue;
      const focused = group.items.find(ref => focusedAgentKey
        ? JSON.stringify([ref.hostId, ref.id]) === focusedAgentKey
        : ref.hostId === host.id && composerClient?.composers?.({ agentId: ref.id })[0] === focusedComposer);
      if (!focused) continue;
      const key = chatKey(focused.hostId, group.key);
      if (lastChats.get(key) !== focused.id) {
        lastChats.set(key, focused.id);
        void writeSidebarValue(key, focused.id).catch(() => {});
      }
      break;
    }
  }, [chats, composerClient, focusedAgentKey, focusedComposer, host.id]);

  async function preferredChat(bot: Bot, main: AgentRef, waiting: string[] = []) {
    const workspace = chats.find(group => !group.key.startsWith("state:") &&
      group.items.some(ref => ref.hostId === main.hostId && ref.id === main.id));
    if (!workspace) return main;
    const local = main.hostId === host.id;
    const tabs = local ? composerClient?.workspaceLayout?.(workspace.key).get().tabs.filter(tab => tab.panelId === "paseo/agent") : undefined;
    const agents = workspace.items.filter(ref => ref.hostId === main.hostId);
    const ordered = tabs?.length ? tabs.map(tab => agents.find(ref => ref.id === tab.params.agentId)).filter(ref => !!ref) : agents;
    const key = chatKey(main.hostId, workspace.key);
    const last = lastChats.get(key) ?? await readSidebarValue(key).catch(() => null);
    const inState = (ref: AgentRef, state: string) => chats.find(group => group.key === "state:" + state)?.items.includes(ref);
    const unread = (ref: AgentRef) => bot.unread && (bot.unread.agentId ?? main.id) === ref.id;
    return ordered.find(ref => ref.id === last) ??
      ordered.find(ref => waiting.includes(ref.id) || inState(ref, "choice") || (local && reviewScopes?.get(ref.id)?.draftIds.length) ||
        (unread(ref) && bot.unread?.permission)) ??
      ordered.find(ref => inState(ref, "unread") || unread(ref)) ??
      ordered.find(ref => inState(ref, "running")) ?? ordered[0] ?? main;
  }

  function openAgent(ref: AgentRef) {
    openScreen({ screenId: "open-chat", params: { agentId: ref.id, serverId: ref.hostId } });
  }

  function isUnavailable(bot: Bot) {
    const appHost = hosts.find(({ serverId }) => serverId === bot.hostId);
    return Boolean(bot.offline || (appHost && appHost.status !== "online"));
  }

  function openBot(bot: Bot) {
    if (teamFor(bot)) return openTeam(bot.id);
    const request = ++latestOpen.current;
    data.setError("");
    void data.call({ op: "open", id: bot.id, hostId: bot.hostId }).then(async ({ agent, waitingAgentIds }) => {
      if (!agent || request !== latestOpen.current) return;
      const target = await preferredChat(bot, agent, waitingAgentIds);
      if (request !== latestOpen.current) return;
      openAgent(target);
      if (agent.id !== bot.agentId) void botList.refetch();
    }).catch((error) => {
      if (request === latestOpen.current) data.setError(data.label(error));
    });
  }

  const moving = useRef(false);
  function canDrop(source: string, target: string) {
    if (!order.ready || source === target) return false;
    const from = tiles.find(({ key }) => key === source);
    const to = tiles.find(({ key }) => key === target);
    return Boolean(from && to && !from.leaving && !to.leaving &&
      !isUnavailable(from.bot) && !isUnavailable(to.bot));
  }

  async function moveBot(source: string, target: string) {
    if (moving.current) return false;
    moving.current = true;
    data.setError("");
    try {
      return await sidebarOrder.move(tiles.filter((tile) => !tile.leaving).map(({ key }) => key), source, target);
    } catch (error) {
      data.setError(data.label(error));
      return false;
    } finally {
      moving.current = false;
    }
  }

  const keys = tiles.map(({ key }) => key);
  const drag = useBotGridDrag(keys, JSON.stringify([gridWidth, fontSize, target, keys]), canDrop, moveBot);

  function selectBot(target: ShortcutTarget) {
    if (typeof target === "number") {
      const tile = tiles[target - 1];
      if (tile && !tile.leaving && !isUnavailable(tile.bot)) openBot(tile.bot);
      return;
    }
    const direction = target === "next" ? 1 : -1;
    const current = findBotByAgent(readFocusedAgentKey()) || activeBot;
    const currentIndex = current ? bots.indexOf(current) : -1;
    const activeIndex = currentIndex < 0 && direction === -1 ? 0 : currentIndex;
    for (let offset = 1; offset <= bots.length; offset++) {
      const bot = bots[(activeIndex + offset * direction + bots.length) % bots.length];
      if (!isUnavailable(bot)) {
        if (bot !== current) openBot(bot);
        return;
      }
    }
  }

  return <>
    {composerClient && teams.sessions?.map(session => {
      const team = teams.teams?.find(item => item.id === session.team);
      if (!team?.workspace || team.archivedAt || !session.tasks.some(task => !["complete", "stopped"].includes(task.state))) return null;
      return <TeamStop key={session.main} client={composerClient} main={session.main} team={team}
        bots={localBots} theme={theme} hostId={host.id} />;
    })}
    {shortcutsEnabled && order.ready && layout.platform === "web" && !settings && !editor && !archiveOpen && !drag.source && bots.some((bot) => !isUnavailable(bot)) &&
      <BotShortcutHandlers canCycle={bots.some((bot) => bot !== activeBot && !isUnavailable(bot))} onSelect={selectBot} />}
    {!settings && focusedComposer && activeBot && !teamFor(activeBot) && unreadAgentId && activeBot.unread &&
      <AcknowledgeBotResult botId={activeBot.id} agentId={unreadAgentId} resultId={activeBot.unread.id}
        hostId={activeBot.hostId} focused={focusedComposer} call={data.call} />}
    <View style={{ marginTop: 8, paddingTop: 4, paddingBottom: 8, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
      <View style={{ ...row, justifyContent: "space-between", marginHorizontal: sidebarMargin,
        minHeight: Math.max(36, target), paddingLeft: 8, marginBottom: 4 }}>
        <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontFamily, fontSize: Math.round(fontSize * 12 / 14), fontWeight: "400" }}>{t("assistants")}</Text>
        {archivedBots.length > 0 && <ArchivedBotsButton {...{ theme, t }} bots={archivedBots} onPress={() => setArchiveOpen(true)} />}
        <TeamMenu theme={theme} items={[[t("teamNewBot"), "Bot", addBot], [t("teamNew"), "Users", () => editTeam("new")]]} />
        {onOpenPluginSettings && <Button theme={theme} compact iconOnly label={t("openPluginSettings")} icon="Settings2"
          onPress={onOpenPluginSettings} />}
      </View>
      {data.error && <View style={{ paddingHorizontal: sidebarMargin + 8, paddingBottom: 8 }}>
        <Status {...{ theme }} text={data.error} />
      </View>}
      {!botList.data && <View accessibilityRole="progressbar" accessibilityLabel={t("loading")}
        style={{ ...row, paddingHorizontal: sidebarMargin + 8, minHeight: target }}>
        <ActivityIndicator size={14} color={theme.colors.foregroundMuted} />
        <Muted theme={theme}>{t("loading")}</Muted>
      </View>}
      <View ref={drag.grid} collapsable={false} testID="paseo-bots-grid" {...drag.panHandlers}
        onLayout={({ nativeEvent }) => setGridWidth(nativeEvent.layout.width)}
        style={{ marginHorizontal: sidebarMargin, flexDirection: "row", flexWrap: "wrap", columnGap: BOT_COLUMN_GAP, rowGap: 4 }}>
        {tiles.map((tile, index) => {
          const width = gridWidth ? tileWidth + (index % columns < extraPixels ? 1 : 0) : "100%";
          const { bot } = tile;
          const team = teamFor(bot);
          const unavailable = isUnavailable(bot);
          const shift = drag.shifts.get(tile.key);
          return <AnimatedBotTile key={tile.key} {...{ tile, reduceMotion }} width={width}
            previewing={Boolean(drag.source)} shiftX={shift?.x ?? 0} shiftY={shift?.y ?? 0}
            offset={drag.source === tile.key ? drag.offset : undefined}
            tileRef={(view) => { if (view) drag.tiles.set(tile.key, view); else drag.tiles.delete(tile.key); }}
            onExited={removeTile}>
          <NavigationTile {...{ theme, reduceMotion }} label={bot.name} leaving={tile.leaving} unavailable={unavailable}
            accessibilityLabel={unavailable ? bot.name + " · " + t("offline") : team ? t("teamLabel", { name: bot.name, count: team.members.length }) : undefined}
            icon={(backdrop, hovered) => <BotPortrait faces={team?.members.flatMap(id => localBots.filter(b => b.id === id))} {...{ bot, theme, t, backdrop, hovered }} hostId={bot.hostId ?? host.id}
              reduceMotion={reduceMotion || unavailable || tile.leaving}
              pendingReview={(bot.hostId ?? host.id) === host.id && pendingReviewBots.has(bot.id)} />}
            active={bot === activeBot}
            onPress={() => openBot(bot)}
            settingsLabel={bot.name + " · " + t("settings")}
            onSettings={() => team ? void editExistingTeam(team.id) : setSettings({ id: bot.id, hostId: bot.hostId, title: t("settings") })}
            touchLayout={touchLayout}
            dragging={drag.source === tile.key}
            onLongPress={tiles.some(({ key }) => canDrop(tile.key, key))
              ? (event) => { if (!moving.current) drag.arm(tile.key, event); } : undefined}
            onPressOut={drag.disarm} />
          </AnimatedBotTile>;
        })}
      </View>
    </View>
    {teams.error && <ModalText theme={theme} color={theme.colors.statusDanger}>{teams.error}</ModalText>}
    {editor && <TeamEditor theme={theme} bots={localBots} hostId={host.id} team={editor === "new" ? undefined : editor}
      addBot={addBot} open={openTeam} close={() => editTeam(undefined)} />}
    {archiveOpen && <Modal open title={t("archivedBots")} icon={<Icon name="Archive" size={20} color={theme.colors.foregroundMuted} />}
      onOpenChange={(open) => { if (!open) setArchiveOpen(false); }}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: inset, paddingVertical: 12 }}>
        {archivedBots.filter(teamFor).map(bot => <Pressable key={bot.id} style={{ ...row, padding: 12 }}
          onPress={() => { setArchiveOpen(false); void editExistingTeam(bot.id); }}>
          <TeamAvatar faces={teamFor(bot)!.members.flatMap(id => localBots.filter(b => b.id === id))} />
          <ModalText theme={theme}>{bot.name} · {t("teamRestore")}</ModalText>
        </Pressable>)}
        <ArchivedBots {...{ theme, isUnavailable }} bots={archivedBots.filter(bot => !teamFor(bot))} hostId={host.id} onClose={() => setArchiveOpen(false)}
          onSettings={(bot) => {
            setArchiveOpen(false);
            setSettings({ id: bot.id, hostId: bot.hostId, title: t("settings") });
          }} />
      </Modal.Content>
    </Modal>}
    {settings && <Modal open title={settingsBot ? [settingsBot.name, settingsHostLabel].filter(Boolean).join(" · ") : settings.title}
      icon={settingsBot ? <Portrait bot={settingsBot} size={24} /> : undefined}
      onOpenChange={(open) => {
        if (open) return;
        if (childDismiss.current) childDismiss.current();
        else { clearSuspendedMailEvent(settings.hostId, settings.id); setSettings(null); }
      }}>
      <SettingsContent inset={inset}>
        <ModalDismiss.Provider value={childDismiss}>
          <AssistantSettings key={settings.id ?? "new"} id={settings.id} live={live} theme={theme}
            hostId={settings.hostId} hosts={hosts} reachableHostIds={reachable} registeredHostIds={registered}
            currentHostId={host.id} currentHostLabel={host.label}
            onSuspend={() => setSettings(null)}
            onClose={() => { clearSuspendedMailEvent(settings.hostId, settings.id); setSettings(null); }} />
        </ModalDismiss.Provider>
      </SettingsContent>
    </Modal>}
  </>;
}

function SettingsContent({ inset, children }: { inset: number; children: ReactNode }) {
  const padding = { paddingHorizontal: inset, paddingVertical: 20 };
  if (Platform.OS !== "web") return <Modal.Content contentContainerStyle={padding}>{children}</Modal.Content>;
  // Keep wheel scrolling and layout on the same whole-pixel bottom boundary.
  const maxHeight = "round(down, 100%, 1px)" as unknown as ViewStyle["maxHeight"];
  return <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0 }}>
    <ScrollView style={{ maxHeight }} contentContainerStyle={padding} keyboardShouldPersistTaps="handled">
      {children}
    </ScrollView>
  </Modal.Content>;
}
