import { useRef, useState, type ComponentType, type CSSProperties } from "react";
import { Platform, Pressable, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import * as HostUI from "@getpaseo/plugin/client/ui";
import { luminance } from "./colors";
import { meetingDocument } from "./meeting-document";
import { meetingEnvironment, meetingMode, meetingRpc, type MeetingAction, type MeetingRecap, type MeetingSnapshot } from "../shared/meetings";
import { MinutesLanguageFields } from "./minutes-language";
import { MinutesConnectRow } from "./connect";
import { meetingOutputCopy, messages } from "./strings";
import { Button, FieldGroup, FormCard, ModalLoading, ModalText, Muted, Status, UiMetrics,
  row, wrapRow, useFieldLayout, useUiMetrics, type Theme } from "./ui";

const { Icon, Modal, ScrollView } = HostUI;
const HtmlFrame = (HostUI as typeof HostUI & { HtmlFrame?: ComponentType<{
  html: string; csp: { resourceDomains: string[]; connectDomains: string[] }; onError(): void;
}> }).HtmlFrame;

const environments = { online: "minutesOnline", offline: "minutesOffline" } as const;
const modes = { listen: "minutesListen", called: "minutesCalled", join: "minutesJoin" } as const;
const hints = { listen: "minutesListenHint", called: "minutesCalledHint", join: "minutesJoinHint" } as const;
const issues = {
  busy: "minutesBusy", disconnected: "minutesDisconnected", unsupported: "minutesUnsupported", model: "minutesModel",
  source: "minutesSource", binding: "minutesBinding", stale: "minutesStale",
  interrupted: "minutesInterrupted", stop: "minutesStopFailed",
} as const;
function primaryTheme(theme: Theme): Theme {
  return { ...theme, colors: { ...theme.colors, accent: theme.colors.foreground, accentForeground: theme.colors.surface0 } };
}

const footer = { ...wrapRow, justifyContent: "flex-end", marginTop: 2 } satisfies ViewStyle;

function clock(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

function Choice({ theme, label, detail, checked, onPress, compact }: {
  theme: Theme; label: string; detail?: string; checked: boolean; onPress(): void; compact?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const appearance = (pressed = false, hover = false): ViewStyle => ({
    ...row, gap: detail ? 12 : 8, paddingHorizontal: compact ? 8 : 10, paddingVertical: compact ? 6 : 9,
    minHeight: 44, flex: compact ? 1 : undefined, borderRadius: 8, borderWidth: 1,
    borderColor: focused ? theme.colors.accent : hover || pressed ? theme.colors.border : "transparent",
    backgroundColor: checked ? theme.colors.surface0 : "transparent",
  });
  const content = <>
    <Icon name={checked ? "CircleDot" : "Circle"} size={16} color={checked ? theme.colors.accent : theme.colors.foregroundMuted} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <ModalText theme={theme} strong={Boolean(detail)} wrap>{label}</ModalText>
      {detail && <Muted theme={theme}>{detail}</Muted>}
    </View>
  </>;
  if (Platform.OS === "web") {
    const { paddingVertical, paddingHorizontal, ...frame } = appearance(false, hovered);
    return <button type="button" role="radio" aria-label={label} aria-checked={checked} onClick={onPress}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      onKeyUp={(event) => {
        // The Web chat can consume Space on keydown before it reaches the radio.
        if (event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          onPress();
        }
      }}
      onKeyDown={(event) => {
        const step = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 :
          event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
        if (!step && event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        if (!step) { if (event.key === "Enter") onPress(); return; }
        const buttons = Array.from(event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
        const next = buttons[(buttons.indexOf(event.currentTarget) + step + buttons.length) % buttons.length]!;
        next.focus();
        next.click();
      }}
      style={{ ...frame as CSSProperties, display: "flex", boxSizing: "border-box", width: compact ? undefined : "100%",
        padding: `${paddingVertical}px ${paddingHorizontal}px`, borderStyle: "solid", cursor: "pointer", textAlign: "start" }}>
      {content}
    </button>;
  }
  return <Pressable accessibilityRole="radio" accessibilityState={{ checked }} accessibilityLabel={label} onPress={onPress}
    style={({ pressed }) => appearance(pressed)}>{content}</Pressable>;
}

function gapText(copy: ReturnType<typeof meetingOutputCopy>, gaps: MeetingSnapshot["gaps"]) {
  return copy.gap + " " + (gaps ?? [null]).map(range =>
    range ? clock(range.from) + "–" + clock(range.to) : copy.unknown).join(" · ");
}

function Transcript({ theme, agentId, id, meeting, close }: {
  theme: Theme; agentId: string; id: string; meeting?: MeetingSnapshot | null; close(): void;
}) {
  const { t } = useTranslation(messages);
  const invoke = useRpc(meetingRpc);
  const scroll = useRef<NativeScrollView>(null);
  const follow = useRef(true);
  const [history, setHistory] = useState(false);
  const [cursor, setCursor] = useState<{ beforeSeq?: number; afterSeq: number }>();
  const query = useQuery({
    queryKey: ["minutes-transcript", agentId, id, cursor], gcTime: 0,
    refetchInterval: !cursor && !history ? 1500 : false, refetchOnWindowFocus: false,
    queryFn: () => invoke({ id, agentId, read: {
      ...(cursor ?? { afterSeq: 0, beforeSeq: Number.MAX_SAFE_INTEGER }), limit: 100,
    } }),
  });
  const page = meeting?.connected && !query.isError ? query.data?.transcript : undefined;
  const state = meeting?.state;
  const notice = !meeting ? "minutesExpired" : !meeting.connected ? "minutesDisconnected"
    : state === "done" || state === "paused" ? "minutesStopped"
    : state === "stopping" ? "minutesStopping" : state === "stopFailed" ? "minutesStopFailed"
    : state === "interrupted" ? "minutesInterrupted"
    : query.isError ? "connectUnavailable" : query.isPending ? "loading"
    : !query.data?.meeting ? "minutesExpired" : !query.data.meeting.connected ? "minutesDisconnected"
    : !page ? "connectUnavailable" : meeting.listener === "interrupted" ? "minutesListenerLost"
    : !page.lines.length ? "minutesWaiting" : undefined;
  const navigate = (next?: typeof cursor) => {
    follow.current = !next || !!next.beforeSeq;
    setHistory(false);
    setCursor(next);
  };
  const followLatest = () => { if (follow.current) scroll.current?.scrollToEnd({ animated: false }); };
  return <Modal open title={t("minutesLiveTitle")} onOpenChange={open => { if (!open) close(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 16 }}>
      {notice && <Muted theme={theme}>{t(notice)}</Muted>}
      {page && (page.hasEarlier || cursor) && <View style={wrapRow}>
        {page.hasEarlier && <Button theme={theme} quiet label={t("minutesEarlier")}
          onPress={() => navigate({ afterSeq: 0, beforeSeq: page.lines[0].seq })} />}
        {cursor && page.hasMore && <Button theme={theme} quiet label={t("minutesLater")}
          onPress={() => navigate({ afterSeq: page.nextSeq })} />}
        {cursor && <Button theme={theme} quiet label={t("minutesLatest")} onPress={() => navigate()} />}
      </View>}
      <ScrollView key={JSON.stringify(cursor)} ref={scroll} testID="minutes-transcript" style={{ flex: 1 }} contentContainerStyle={{ gap: 10 }}
        scrollEventThrottle={100} onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
          follow.current = contentSize.height - layoutMeasurement.height - contentOffset.y < 24;
          setHistory(!follow.current);
        }}
        onLayout={followLatest} onContentSizeChange={followLatest}>
        {page?.lines.map(line => <View key={line.seq} style={{ ...row, alignItems: "flex-start" }}>
          <Muted theme={theme}>{clock(line.elapsedMs)}</Muted>
          <View style={{ flex: 1, minWidth: 0 }}><ModalText theme={theme} wrap>{line.text}</ModalText></View>
        </View>)}
      </ScrollView>
    </Modal.Content>
  </Modal>;
}

function RecapContent({ theme, data, listener, reconnect }: {
  theme: Theme; data: MeetingRecap; listener?: MeetingSnapshot["listener"]; reconnect?: () => void;
}) {
  const { t, locale } = useTranslation(messages);
  const { fontSize } = useUiMetrics();
  const [failed, setFailed] = useState(false);
  const { notes } = data;
  const copy = meetingOutputCopy(data.output, locale, notes?.title);
  const times = data.times?.map(clock) ?? [];
  let index = 0;
  return <FormCard theme={theme} icon="CircleCheck" title={notes?.title ?? copy.excerpts} testID="minutes-recap"
    headingAction={<Muted theme={theme}>{copy.done} · {clock(data.elapsedMs)}</Muted>}>
    {data.availableFrom && <Muted theme={theme}>{t("minutesStorage", { seq: data.availableFrom })}</Muted>}
    {data.pauses.map(({ from, to }) => <Muted key={from} theme={theme}>{copy.paused} {clock(from)}–{clock(to)}</Muted>)}
    {data.gap && <Muted theme={theme}>{gapText(copy, data.gaps)}</Muted>}
    {data.originalMissing && <Status theme={theme} text={t("minutesOriginalMissing")} />}
    {notes ? HtmlFrame && !failed ?
      <HtmlFrame html={meetingDocument(notes, times, fontSize, theme.colors)} csp={{ resourceDomains: [], connectDomains: [] }}
        onError={() => setFailed(true)} /> :
      notes.topics.map((topic, i) => <View key={i} style={{ gap: 6 }}>
        <ModalText theme={theme} strong wrap>{topic.heading}</ModalText>
        {topic.items.map((item, j) => <ModalText theme={theme} key={j} wrap>{item.label} · {item.text} {times[index++]}</ModalText>)}
      </View>) :
      data.hasText === false ? <Muted theme={theme}>{copy.empty}</Muted> :
      listener === "interrupted" ? <View style={wrapRow}>
        <Status theme={theme} text={t(reconnect ? "minutesListenerLost" : "minutesExpired")} />
        {reconnect && <Button theme={theme} label={t("minutesResumeNotes")} onPress={reconnect} />}
      </View> :
      listener && <Muted theme={theme}>{t(listener === "finished" ? "minutesTailRead" : "minutesTail")}</Muted>}
  </FormCard>;
}

export function MeetingRecapCard({ theme, item, layout }: PluginTimelineItemProps<MeetingRecap>) {
  return <UiMetrics compact={layout.compact || layout.platform !== "web"}>
    <RecapContent theme={theme} data={item.data} />
  </UiMetrics>;
}

export function MeetingCard(props: PluginTimelineItemProps<{ id: string }>) {
  const { theme, agentId, host, layout, item: { data } } = props;
  const { t, locale } = useTranslation(messages);
  const invoke = useRpc(meetingRpc);
  const cache = useQueryClient();
  const key = ["minutes", agentId, data.id, host.id];
  const target = { id: data.id, agentId };
  const [showTranscript, setShowTranscript] = useState(false);
  const [showingConnection, setShowingConnection] = useState(false);
  const query = useQuery({
    queryKey: key, queryFn: async () => (await invoke(target)).meeting ?? null,
    refetchInterval: ({ state }) => {
      const value = state.data;
      if (!value || value.state === "cancelled" || value.published) return false;
      if (value.state === "done" && ((value.listener === "interrupted" && !value.canReconnect) || !value.recap?.hasText)) return false;
      return 1000;
    },
  });
  const control = useMutation({
    mutationFn: async (control: MeetingAction) => (await invoke({ ...target, control, locale: locale.toLowerCase().startsWith("zh") ? "zh" : "en" })).meeting ?? null,
    onSuccess: (meeting) => { cache.setQueryData(key, meeting); },
    onSettled: () => { void cache.invalidateQueries({ queryKey: key }); },
  });
  const meeting = query.data;
  const viewer = showTranscript && <Transcript theme={theme} agentId={agentId} id={data.id} meeting={meeting} close={() => setShowTranscript(false)} />;
  if (meeting?.state === "done") return meeting.published || !meeting.recap ? (viewer || null) :
    <UiMetrics compact={layout.compact || layout.platform !== "web"}>
      <RecapContent theme={theme} data={meeting.recap} listener={meeting.listener}
        reconnect={meeting.canReconnect ? () => control.mutate({ action: "reconnect", version: meeting.version }) : undefined} />
      {viewer}
    </UiMetrics>;
  return <UiMetrics compact={layout.compact || layout.platform !== "web"}>
    {meeting?.state === "draft" && (!meeting.connected || showingConnection)
      ? <MinutesConnectRow theme={theme} hostId={host.id} connected={meeting.connected} onConnecting={() => setShowingConnection(true)}
        onReturn={() => { setShowingConnection(false); void query.refetch(); }} />
      : meeting ? <MeetingControls theme={theme} onTranscript={() => setShowTranscript(true)} meeting={meeting} busy={control.isPending}
        failed={control.isError || query.isError} send={control.mutate} />
        : <FormCard theme={theme} title={t("minutesStart")} icon="AudioLines" testID="minutes-meeting">
          {query.isPending ? <ModalLoading theme={theme} label={t("loading")} /> : query.isError
            ? <><Status theme={theme} text={t("connectUnavailable")} /><View style={footer}>
              <Button theme={theme} label={t("retry")} onPress={() => void query.refetch()} />
            </View></> : <Muted theme={theme}>{t("minutesExpired")}</Muted>}
        </FormCard>}
    {viewer}
  </UiMetrics>;
}

type Control = MeetingAction extends infer Action ? Action extends MeetingAction ? Omit<Action, "version"> : never : never;

function MeetingControls({ theme, meeting, busy, failed, send, onTranscript }: {
  onTranscript(): void;
  theme: Theme; meeting: MeetingSnapshot; busy: boolean; failed: boolean; send(value: MeetingAction): void;
}) {
  const { t, locale } = useTranslation(messages);
  const { narrow, onLayout } = useFieldLayout();
  const [environment, setEnvironment] = useState(meeting.environment);
  const [mode, setMode] = useState(meeting.mode);
  const [editing, setEditing] = useState(false);
  const [reselect, setReselect] = useState(false);
  const [inspect, setInspect] = useState(false);
  const { state, issue } = meeting;
  const beforeRecording = state === "draft" && Boolean(issue && issue !== "stale") && !reselect;
  const paused = state === "paused";
  const lost = state === "interrupted";
  const recording = state === "active";
  const change = (recording || paused) && editing;
  const blocked = paused && Boolean(issue);
  const audio = t(meeting.environment === "online" ? "minutesMixedAudio" : "minutesMicOnly");
  const status = t(paused ? "minutesStopped" : lost ? "minutesRecordingUnknown" : "minutesRecording");
  const copy = meetingOutputCopy(meeting.language.output, locale);
  const submit = (action: Control) => send({ ...action, version: meeting.version });
  const stop = () => { setEditing(false); submit({ action: "end" }); };
  const { statusDanger, surface0 } = theme.colors;
  const endTheme = { ...theme, colors: { ...theme.colors, border: statusDanger + "55",
    surface1: statusDanger + (luminance(surface0) < 0.5 ? "29" : "1f"), surface2: statusDanger + "40" } };
  const end = <Button theme={endTheme} danger label={t("minutesEnd")} minTouchHeight={44} disabled={busy} onPress={stop}
    icon={<View style={{ width: 11, height: 11, borderRadius: 2, backgroundColor: statusDanger }} />} />;
  const modeOptions = <View accessibilityRole="radiogroup" accessibilityLabel={t("minutesMode")} style={{ gap: 8 }}>
    {meetingMode.options.map((item) => <Choice key={item} theme={theme} label={t(modes[item])}
      detail={item === "called" ? t(hints.called, { name: meeting.name }) : t(hints[item])}
      checked={item === mode} onPress={() => setMode(item)} />)}
  </View>;
  const error = failed && <Status theme={theme} text={t("connectUnavailable")} />;
  const demo = meeting.simulated ? " · " + t("minutesDemo") : "";
  const device = t(meeting.simulated ? "minutesReplayInput" : "minutesUnverifiedDevice");

  if (state === "draft" && !beforeRecording) return <View onLayout={onLayout}>
    <FormCard theme={theme} icon="AudioLines" title={t("minutesStart")} testID="minutes-meeting"
      headingAction={<Muted theme={theme}>Minutes · {t("connectConnected")}</Muted>}>
      <FieldGroup theme={theme} narrow={narrow}>
        <ModalText theme={theme} strong>{t("minutesEnvironment")}</ModalText>
        <View accessibilityRole="radiogroup" accessibilityLabel={t("minutesEnvironment")}
          style={{ flexDirection: narrow ? "column" : "row", gap: narrow ? 4 : 10 }}>
          {meetingEnvironment.options.map((item) => <Choice key={item} theme={theme} compact label={t(environments[item])}
            checked={item === environment} onPress={() => setEnvironment(item)} />)}
        </View>
        <Muted theme={theme}>{t(environment === "online" ? "minutesOnlineHint" : "minutesOfflineHint")}</Muted>
        <MinutesLanguageFields theme={theme} value={meeting.language} disabled={busy}
          onChange={(language) => submit({ action: "language", language })} />
        <ModalText theme={theme} strong>{t("minutesBotMode", { name: meeting.name })}</ModalText>
        {modeOptions}
        <View style={wrapRow}><ModalText theme={theme} strong>{t("minutesDevice")}</ModalText>
          <Muted theme={theme}>{meeting.host} · {device}</Muted></View>
        <Muted theme={theme}>{t("minutesPolicy")}</Muted>
      </FieldGroup>
      {issue === "stale" && <Status theme={theme} text={t(issues.stale)} />}
      {error}
      <View style={footer}>
        <Button theme={theme} quiet label={t("cancel")} disabled={busy} onPress={() => submit({ action: "cancel" })} />
        <Button theme={primaryTheme(theme)} primary label={t("minutesStart")} busy={busy}
          onPress={() => { setReselect(false); submit({ action: "start", environment, mode, language: meeting.language }); }} />
      </View>
    </FormCard>
  </View>;

  if (change) return <FormCard theme={theme} icon="AudioLines" title={t("minutesChangeTitle")} testID="minutes-meeting"
    headingAction={<View style={wrapRow}><Muted theme={theme}>{status}</Muted>{end}</View>}>
    <FieldGroup theme={theme}><Muted theme={theme}>{audio}</Muted>{modeOptions}</FieldGroup>
    {error}
    <View testID="minutes-mode-footer" style={{ flexDirection: "row", gap: 12 }}>
      <View style={{ flex: 1, minWidth: 0 }}><Button theme={theme} outline label={t("cancel")} disabled={busy}
        minTouchHeight={44} fullWidth onPress={() => setEditing(false)} /></View>
      <View style={{ flex: 1, minWidth: 0 }}><Button theme={primaryTheme(theme)} primary label={t("minutesApply")} busy={busy}
        minTouchHeight={44} fullWidth onPress={() => { submit({ action: "mode", mode }); setEditing(false); }} /></View>
    </View>
  </FormCard>;

  const online = meeting.environment === "online";
  const hint = issue === "permission"
    ? t(online ? "minutesPermissionHint" : "minutesMicrophoneHint", { host: meeting.host })
    : issue && t(online && beforeRecording && issue === "source" ? "minutesSourceHint" : issues[issue]);

  if (beforeRecording || state === "cancelled") {
    const permission = issue === "permission";
    const title = state === "cancelled" ? "minutesCancelled"
      : permission ? (online ? "minutesPermissionTitle" : "minutesMicrophoneDenied")
      : issue === "source" ? "minutesSourceTitle" : "minutesUnavailable";
    return <FormCard theme={theme} icon={state === "cancelled" ? "CircleCheck" : "CircleAlert"} title={t(title)} testID="minutes-meeting"
      headingAction={beforeRecording && <Muted theme={theme}>{t("minutesNotRecording")}</Muted>}>
      {state === "cancelled" ? <ModalText theme={theme} wrap>{t("minutesNoRecording")}</ModalText> : <>
        {hint && <ModalText theme={theme} wrap>{hint}</ModalText>}
        <Muted theme={theme}>{meeting.host} · {t(environments[meeting.environment])} · {t("minutesNamedMode", { mode: t(modes[meeting.mode]) })}{demo}</Muted>
      </>}
      {error}
      {state === "cancelled" ? <View style={footer}>
        <Button theme={primaryTheme(theme)} primary label={t("minutesChooseAgain")} onPress={() => submit({ action: "reset" })} />
      </View> : <View style={footer}>
        {online && (permission || issue === "source") && <Button theme={theme} quiet label={t("minutesUseOffline")}
          disabled={busy} onPress={() => { setEnvironment("offline"); setReselect(true); }} />}
        <Button theme={primaryTheme(theme)} primary label={t("minutesRecheck")} busy={busy} onPress={() => submit({ action: "recheck" })} />
      </View>}
    </FormCard>;
  }

  if (state === "stopping" || state === "stopFailed") return <FormCard theme={theme} testID="minutes-meeting"
    icon={state === "stopping" ? "Clock" : "CircleAlert"} title={t(state === "stopping" ? "minutesStopping" : "minutesStopFailed")}>
    <ModalText theme={theme} wrap>{state === "stopping" ? t("minutesStopCheck") : t("minutesStillRecording", { host: meeting.host }) + demo}</ModalText>
    {inspect && <Muted theme={theme}>{t("minutesInspectHint", { host: meeting.host })}</Muted>}
    {state === "stopFailed" && meeting.stopRetries > 0 && <Muted theme={theme}>{t("minutesStopRetryFailed")}</Muted>}
    {error}
    {state === "stopFailed" && <View style={footer}>
      {!inspect && <Button theme={theme} quiet label={t("minutesInspect")} onPress={() => setInspect(true)} />}
      <Button theme={primaryTheme(theme)} primary label={t("minutesRetryStop")} busy={busy}
        onPress={() => submit({ action: "retryStop" })} />
    </View>}
  </FormCard>;

  if (state === "checking" || blocked) return <FormCard theme={theme} icon="AudioLines" testID="minutes-meeting"
    title={t(blocked ? "minutesCannotContinue" : "minutesChecking")}
    headingAction={<Muted theme={theme}>{t(blocked || meeting.resuming ? "minutesStopped" : "minutesNotRecording")}</Muted>}>
    <Muted theme={theme}>{meeting.host}{!blocked && " · " + device}{demo}</Muted>
    <ModalText theme={theme} wrap>{blocked && hint ? hint : t("minutesCheckHint")}</ModalText>
    {error}
    <View style={footer}>
      {blocked && <Button theme={primaryTheme(theme)} primary label={t("minutesRecheck")} busy={busy} onPress={() => submit({ action: "resume" })} />}
      {end}
    </View>
  </FormCard>;

  return <View testID="minutes-live" style={{ gap: 12 }}>
    <FormCard theme={theme} icon={paused ? "Pause" : lost ? "CircleAlert" : "CircleDot"} testID="minutes-meeting"
      title={t(paused ? "minutesPaused" : lost ? "minutesInterrupted" : "minutesActive")}
      headingAction={<Muted theme={theme}>{status} · {clock(meeting.elapsedMs)}</Muted>}>
      <View style={{ ...wrapRow, justifyContent: "space-between" }}>
        <View style={wrapRow}><ModalText theme={theme} strong>{meeting.name}</ModalText>
          <Muted theme={theme}>{t("minutesNamedMode", { mode: t(modes[meeting.mode]) })}</Muted></View>
        {!lost && <Button theme={theme} quiet label={t("minutesChange")} disabled={busy}
          onPress={() => { setMode(meeting.mode); setEditing(true); }} />}
      </View>
      <Muted theme={theme}>{meeting.host} · {audio}{meeting.device && " · " + t("minutesNamedMicrophone", { device: meeting.device })}{recording ? " · " + t(meeting.recovered ? "minutesRestored" : "minutesTranscriptNormal") : ""}{demo}</Muted>
      <View style={wrapRow}>
        <Pressable accessibilityRole="link" onPress={onTranscript} hitSlop={4}>
          <ModalText theme={theme} color={theme.colors.accent}>{t("minutesViewLive")}</ModalText>
        </Pressable>
        {meeting.listener === "starting" && <Muted theme={theme}>{t("minutesListenerStarting")}</Muted>}
        {meeting.listener === "interrupted" && <Status theme={theme} text={t(recording ? "minutesListenerRecording" : "minutesListenerLost")} />}
        {meeting.canReconnect && <Button theme={theme} quiet label={t("minutesReconnect")} disabled={busy}
          onPress={() => submit({ action: "reconnect" })} />}
      </View>
      {paused && <ModalText theme={theme} wrap>{t("minutesPauseHint")}</ModalText>}
      {lost && <ModalText theme={theme} wrap>{t("minutesLostHint")}</ModalText>}
      {meeting.originalMissing && <Status theme={theme} text={t("minutesOriginalMissing")} />}
      {meeting.availableFrom && <Muted theme={theme}>{t("minutesStorage", { seq: meeting.availableFrom })}</Muted>}
      {recording && meeting.remoteMissing && <ModalText theme={theme} wrap>{t("minutesSilent")}</ModalText>}
      {meeting.gap && <ModalText theme={theme} wrap>{gapText(copy, meeting.gaps)}</ModalText>}
      {error}
      <View style={footer}>
        <Button theme={theme} quiet minTouchHeight={44} label={t(lost ? "minutesRecover" : paused ? "minutesResume" : "minutesPause")} busy={busy}
          onPress={() => submit({ action: lost ? "recover" : paused ? "resume" : "pause" })} />
        {end}
      </View>
    </FormCard>
  </View>;
}
