import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, AppState, Image, Linking, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { openExternalUrl, useRpc, useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import type { z } from "zod";
import { connectApps, connectSettingsApps, currentConnectApp, connectRpc, type connectCard, type ConnectApp, type ConnectLocale, type ConnectState } from "../shared/connect";
import { composioIcons } from "../shared/composio-icons";
import { connectIcons } from "../shared/connect-icons";
import { defaultMinutesLanguage, type MinutesLanguage } from "../shared/minutes-language";
import { MinutesLanguageFields } from "./minutes-language";
import { useAssistantData } from "./data";
import { MailManagement, useMail } from "./mail-settings";
import { messages } from "./strings";
import { ActionBar, Button, ConfirmDelete, ConnectionStatus, FieldGroup, ReadField, ModalLoading, ModalText, SettingsCard, SettingsCardGrid, Status, Tooltip, UiMetrics, useUiMetrics, useFieldLayout, row, wrapRow, type Theme } from "./ui";

type Input = z.input<typeof connectRpc.input>;
type Card = z.output<typeof connectCard>;
type Translate = ReturnType<typeof useAssistantData>["t"];
type IconId = keyof typeof connectIcons | "minutes";
const installUrl = connectApps["feishu-docs"].installUrl;

export function ConnectIcon({ icon, size }: { icon: IconId; size: number }) {
  if (icon === "minutes" || icon === "composio") {
    const mark = Math.round(size * (icon === "minutes" ? 0.65 : 0.78));
    return <View style={{ width: size, height: size, flexShrink: 0, borderRadius: size / 4,
      backgroundColor: "#fff", alignItems: "center", justifyContent: "center" }}>
      {icon === "minutes" ? <Icon name="AudioLines" size={mark} color="#111" /> :
        <Image accessibilityIgnoresInvertColors accessible={false} source={{ uri: connectIcons.composio }}
          resizeMode="contain" style={{ width: mark, height: mark }} />}
    </View>;
  }
  return <Image accessibilityIgnoresInvertColors accessible={false} source={{ uri: connectIcons[icon] }}
    resizeMode="contain" style={{ width: size, height: size, flexShrink: 0 }} />;
}

function appName(app: ConnectApp, t: Translate) {
  if (app === "apple-apps") return t("connectAppleName");
  return app === "feishu-docs" ? t("connectFeishuName") : connectApps[app].name;
}

function AuthorizationLink({ theme, label, url, open }: { theme: Theme; label: string; url: string; open(url: string): void }) {
  const { fontFamily, fontSize } = useUiMetrics();
  return <View testID="connect-authorization-link" style={{ minWidth: 0, padding: 12, gap: 4, borderWidth: 1,
    borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
    <ModalText theme={theme} strong size="caption">{label}</ModalText>
    {Platform.OS === "web" ? <a href={url} target="_blank" rel="noopener noreferrer"
      style={{ fontFamily, fontSize: Math.max(10, fontSize - 2), color: theme.colors.accent, overflowWrap: "anywhere", textDecoration: "underline" }}
      onClick={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        open(url);
      }}>{url}</a> :
      <Pressable accessibilityRole="link" onPress={() => open(url)}>
        <ModalText theme={theme} color={theme.colors.accent} size="caption" wrap>{url}</ModalText>
      </Pressable>}
  </View>;
}

export function useConnect(hostId: string) {
  const invoke = useRpc(connectRpc);
  const queryClient = useQueryClient();
  const { locale, t } = useTranslation(messages);
  const language: ConnectLocale = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
  const key = ["connect-apps", hostId];
  async function run(input: Input) {
    const result = await invoke(input);
    if (result.error) throw new Error(result.error);
    return result;
  }
  const query = useQuery({
    queryKey: key, queryFn: async () => (await run({ action: "list" })).states ?? {}, retry: false,
    refetchInterval: (query) => Object.values(query.state.data ?? {}).some((item) => {
      const kind = item?.kind;
      return kind === "waiting" || kind === "starting";
    })
      ? 1_000 : 5_000,
  });
  const mutation = useMutation({
    mutationFn: run,
    onSuccess(result, input) {
      if (result.state && "app" in input) queryClient.setQueryData<typeof query.data>(key, (old) => ({ ...old, [input.app]: result.state }));
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const [openError, setOpenError] = useState(false);
  async function updateObsidian(input: Extract<Input, { action: "connect-obsidian" | "disconnect-obsidian" }>) {
    const result = await run(input);
    if (result.state) {
      queryClient.setQueryData<typeof query.data>(key, (old) => ({ ...old, obsidian: result.state }));
      void queryClient.invalidateQueries({ queryKey: key });
    }
    return result;
  }
  function link(url: string) {
    setOpenError(false);
    if (typeof openExternalUrl === "function") void Promise.resolve(openExternalUrl(url)).catch(() => setOpenError(true));
    else if (Platform.OS === "web") window.open(url, "_blank", "noopener,noreferrer");
    else void Linking.openURL(url).catch(() => setOpenError(true));
  }
  return { t, query, run, language, act: mutation.mutate, busy: mutation.isPending, action: mutation.variables,
    resumed: mutation.data?.resumed, error: mutation.error?.message, failed: openError || mutation.isError, link, updateObsidian };
}
type ConnectUI = ReturnType<typeof useConnect>;
const obsidianErrors = {
  missing: "connectObsidianMissing", disabled: "connectObsidianDisabled", timeout: "connectObsidianTimeout",
  changed: "connectObsidianChanged", failed: "connectObsidianFailed",
} as const;

function ObsidianConnect({ theme, ui, card, connected }: {
  theme: Theme; ui: ConnectUI; card?: Pick<Card, "app" | "id"> & { agentId: string };
  connected?: Extract<ConnectState, { kind: "connected" }>;
}) {
  const revision = connected?.revision;
  const { t } = ui;
  const { target } = useUiMetrics();
  const [selected, setSelected] = useState<string[]>([]);
  const { mutate, data, isPending, isError, reset } = useMutation({
    mutationFn: (vaults?: string[]) => ui.updateObsidian({ action: "connect-obsidian", card, vaults, revision }), retry: false,
  });
  const issue = isError ? "failed" : data?.obsidianIssue;
  const choices = data?.vaults;
  const actions = choices
    ? <Button theme={theme} quiet compact label={t("cancel")} onPress={reset} />
    : <Button theme={theme} primary={!revision} quiet={!!revision} icon={revision ? "Plus" : undefined}
        compact={!card} busy={isPending} label={t(issue ? "retry" : revision ? "connectObsidianAdd" : "connectAction")}
        onPress={() => { setSelected([]); mutate(undefined); }} />;
  const detail = choices ? t(choices.length ? "connectObsidianChoose" : "connectObsidianAll") : issue ? t(obsidianErrors[issue]) : undefined;
  const extra = choices?.length ? <View style={{ gap: 8 }}>
    <ScrollView nestedScrollEnabled style={{ maxHeight: target * 6 }}>
      {choices.map(({ name, id }) => {
        const checked = selected.includes(id);
        return <Pressable key={id} accessibilityRole="checkbox" accessibilityLabel={name} accessibilityState={{ checked }}
          style={({ pressed }) => ({ ...row, gap: 10, minHeight: target, paddingHorizontal: 6, borderRadius: 6,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent" })}
          onPress={() => setSelected(old => old.includes(id) ? old.filter(v => v !== id) : [...old, id])}>
          <Icon name={checked ? "SquareCheck" : "Square"} size={17} color={checked ? theme.colors.accent : theme.colors.foregroundMuted} />
          <View style={{ flex: 1 }}><ModalText theme={theme} wrap>{name}</ModalText></View>
        </Pressable>;
      })}
    </ScrollView>
    <ActionBar><Button theme={theme} primary disabled={!selected.length}
      label={t("connectObsidianSelected", { count: selected.length })} onPress={() => mutate(selected)} /></ActionBar>
  </View> : issue === "missing" || issue === "failed" ? <View style={wrapRow}>
    <Button theme={theme} quiet compact icon="ExternalLink"
      label={t(issue === "missing" ? "connectObsidianDownload" : "connectObsidianHelp")}
      onPress={() => ui.link(issue === "missing" ? "https://obsidian.md/download" : "https://obsidian.md/help/cli")} />
  </View> : null;
  if (connected) return <View style={{ gap: 8 }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <ConnectionStatus theme={theme} color={theme.colors.statusSuccess}>
        {t("connectObsidianCount", { count: connected.vaults?.length ?? 0 })}
      </ConnectionStatus>
      {actions}
    </View>
    {detail && <ModalText theme={theme} muted wrap>{detail}</ModalText>}
    {extra}
  </View>;
  if (card) return <ConnectionNotice theme={theme} testID="connect-chat-card" icon="obsidian"
    title={t("connectNamed", { app: "Obsidian" })} actions={actions}>
    {detail && <ModalText theme={theme} wrap>{detail}</ModalText>}
    {extra}
  </ConnectionNotice>;
  return <ApplicationCard theme={theme} name="Obsidian" icon="obsidian" detail={detail ?? t("connectObsidianDescription")}
    controls={actions} extra={extra} />;
}

function ObsidianDetails({ theme, ui, state, close }: {
  theme: Theme; ui: ConnectUI; state: Extract<ConnectState, { kind: "connected" }>; close(): void;
}) {
  const { t } = ui;
  const [remove, setRemove] = useState<string>();
  const vaults = state.vaults ?? [];
  const disconnect = useMutation({
    mutationFn: (vault: string) => ui.updateObsidian({ action: "disconnect-obsidian", revision: state.revision, vault }),
    onSuccess: result => { if (result.state?.kind === "connect") close(); },
    retry: false,
  });
  if (remove) return <ConfirmDelete theme={theme}
    data={{ t, error: disconnect.isError ? t("connectUnavailable") : "", pending: disconnect.isPending }}
    title={t("connectDisconnectTitle", { app: remove })} description={t("connectObsidianImpact")}
    confirmLabel={t("connectDisconnect")} onCancel={() => setRemove(undefined)} onDelete={() => disconnect.mutate(remove)} />;
  return <View testID="obsidian-details" style={{ gap: 12 }}>
    <ObsidianConnect theme={theme} ui={ui} connected={state} />
    <FieldGroup theme={theme}>
      {vaults.map(name => <View key={name} style={{ ...row, gap: 10 }}>
        <Icon name="BookOpen" size={16} color={theme.colors.foregroundMuted} />
        <View style={{ flex: 1 }}><ModalText theme={theme} strong wrap>{name}</ModalText></View>
        <Button theme={theme} quiet compact label={t("connectDisconnect")} accessibleLabel={t("connectObsidianRemove", { name })}
          onPress={() => setRemove(name)} />
      </View>)}
    </FieldGroup>
    <ModalText theme={theme} muted wrap>{t("connectObsidianScope")}</ModalText>
  </View>;
}

function ApplicationCard({ theme, name, detail, icon, status, controls, extra, singleLine }: {
  theme: Theme; name: string; detail: string; icon: IconId; status?: ReactNode; controls?: ReactNode; extra?: ReactNode; singleLine?: boolean;
}) {
  return <SettingsCard theme={theme} testID={"connect-app-" + icon}>
    <View style={singleLine ? row : wrapRow}>
      <View style={{ ...row, flex: 1, minWidth: singleLine ? 0 : 104 }}>
        <View style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
          <ConnectIcon icon={icon} size={icon === "mail" ? 38 : 32} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          {singleLine ? <>
            <View style={wrapRow}><ModalText theme={theme} strong wrap compact>{name}</ModalText>{status}</View>
            <ModalText theme={theme} muted wrap compact>{detail}</ModalText>
          </> : <><ModalText theme={theme} strong wrap compact>{name}</ModalText>{status}</>}
        </View>
      </View>
      {controls && <View style={{ ...wrapRow, maxWidth: "100%", justifyContent: "flex-end", marginLeft: "auto" }}>{controls}</View>}
    </View>
    {!singleLine && <ModalText theme={theme} muted wrap compact>{detail}</ModalText>}
    {extra}
  </SettingsCard>;
}

type Presentation = { title: string; detail?: string; secondary?: string; status?: string; controls?: ReactNode };
function present(theme: Theme, ui: ConnectUI, app: ConnectApp, state: ConnectState, card?: Card & { agentId: string }): Presentation {
  const { t, language, act, link, busy } = ui;
  const name = appName(app, t);
  const labels = { app: name };
  function button(label: string, onPress: () => void, quiet = false, icon?: string) {
    return <Button theme={theme} label={label} primary={!quiet} quiet={quiet} compact={!card} disabled={busy} onPress={onPress} icon={icon} />;
  }
  const begin = () => act({ action: "begin", app, locale: language });
  const recheck = () => act({ action: "recheck", app });
  const cancel = button(t("cancel"), () => act({ action: "cancel", app }), true);
  switch (state.kind) {
    case "waiting": return {
      title: t(card ? "connectWaitingTitle" : "connectWaitingLead", labels), status: t("connectWaiting"),
      detail: t(card ? "connectWaitingChat" : "connectWaitingHint", labels),
      secondary: card && t("connectReturnToChat"),
      controls: <>{cancel}{button(t(card ? "connectOpenAuth" : "connectOpenNamedAuth", labels), () => link(state.url))}</>,
    };
    case "starting": return { title: t("connectWaitingTitle", labels), status: t("connectConnecting"), controls: cancel };
    case "install_required": return app === "minutes" ? {
      title: t("connectInstall"), detail: t("minutesInstall"), controls: button(t("connectRecheck"), recheck),
    } : {
      title: t("connectInstall"), detail: t("connectInstallHint"),
      controls: <>{button(t("connectRecheck"), recheck, true)}{button(t("connectInstallLink"), () => link(installUrl))}</>,
    };
    case "platform_unsupported": return { title: t("connectAppleMacRequired"), detail: t("connectAppleMacRequiredHint") };
    case "connected": {
      if (!card) return { title: t("connectConnectedTitle", labels), status: t("connectConnected"),
        ...(state.providerMessage && { title: t("connectPermission", labels), detail: t("connectFeishuPolicyHint"),
          secondary: t("connectProviderMessage", { message: state.providerMessage }) }) };
      return { title: t("connectConnectedTitle", labels),
        detail: t(ui.resumed ? "connectResumed" : "connectReadyHint", labels),
        secondary: state.vaults?.join(language === "zh" ? "、" : ", ") ?? state.account, controls: !ui.resumed && button(t(app === "obsidian" ? "connectRequestContinue" : "connectContinue"),
          () => act({ action: "continue", card, revision: state.revision, locale: language })) };
    }
    case "reauthorize": return app === "feishu-docs" ? {
      title: t("connectFeishuLoginTitle"), detail: t("connectFeishuLoginHint", {
        setup: "lark-cli config init --new --brand feishu",
      }),
      controls: button(t("connectRecheck"), recheck),
    } : {
      title: t("connectExpired", labels), status: t("connectReauthorizeStatus"),
      detail: t("connectExpiredHint", labels), controls: button(t("connectReauthorize"), begin),
    };
    case "permission": return { title: t("connectPermission", labels),
      status: state.providerMessage ? undefined : t("connectReauthorizeStatus"),
      detail: t(app === "apple-apps" ? "connectApplePermissionHint" : state.providerMessage ? "connectFeishuPolicyHint" : "connectPermissionHint"),
      secondary: state.providerMessage && t("connectProviderMessage", { message: state.providerMessage }),
      controls: button(t("connectRecheck"), recheck) };
    case "timed_out":
    case "cancelled":
    case "failed":
    case "proxy_failed": return {
      title: t(state.kind === "timed_out" ? "connectComposioTimeout" : state.kind === "cancelled" ? "connectCancelled" : "connectFailed", labels), status: t("connectIncomplete"),
      detail: t(state.kind === "proxy_failed" ? "connectProxyFailed" : "connectRetryHint"),
      controls: button(t("retry"), begin),
    };
    case "connect": return { title: t("connectNamed", labels), detail: card && t("connectChatNeeded", labels),
      secondary: card && app !== "composio" ? t("connectChatScope") : undefined, controls: button(t(card ? "connectNamed" : "connectAction", labels), begin) };
  }
}

function ComposioAppName({ theme, name }: { theme: Theme; name: string }) {
  const { fontSize } = useUiMetrics();
  const anchor = useRef<View>(null);
  const id = useId();
  const [truncated, setTruncated] = useState(false);
  const [open, setOpen] = useState(false);
  function reveal() {
    if (Platform.OS === "web") {
      const label = (anchor.current as unknown as HTMLElement | null)?.firstElementChild;
      setOpen(!!label && label.scrollWidth > label.clientWidth);
    } else if (truncated) setOpen(true);
  }
  return <View style={{ minWidth: 0, flex: 1, zIndex: open ? 2 : undefined }}>
    <Pressable ref={anchor} accessible accessibilityLabel={name} aria-describedby={open ? id : undefined}
      onHoverIn={reveal} onHoverOut={() => setOpen(false)} onFocus={reveal} onBlur={() => setOpen(false)}
      onLongPress={reveal} onPressOut={() => { if (Platform.OS !== "web") setOpen(false); }}>
      <ModalText theme={theme} numberOfLines={1}>{name}</ModalText>
    </Pressable>
    {Platform.OS !== "web" && <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: 0, right: 0, opacity: 0 }}>
      <Text style={{ fontSize }} onTextLayout={({ nativeEvent }) => setTruncated(nativeEvent.lines.length > 1)}>{name}</Text>
    </View>}
    {open && <Tooltip {...{ anchor, id, theme }} compact>
      <ModalText theme={theme} size="caption" wrap>{name}</ModalText>
    </Tooltip>}
  </View>;
}

function ComposioApps({ theme, ui, hostId, revision }: { theme: Theme; ui: ConnectUI; hostId: string; revision: string }) {
  const { t } = ui;
  const { fontSize } = useUiMetrics();
  const { width: screenWidth, fontScale = 1 } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const [atEnd, setAtEnd] = useState(false);
  const available = width || screenWidth - 80;
  const scale = Math.max(1, fontSize * fontScale / 14);
  const wide = screenWidth > 520 * scale && available >= 430 * scale;
  const narrow = screenWidth <= 335 * scale || available < 254 * scale;
  const columns = wide ? 3 : narrow ? 1 : 2;
  const height = Math.max(26, Math.ceil((fontSize + 4) * fontScale) + 4);
  const gap = 6;
  const { data: apps, isPending, isError, error, refetch } = useQuery({
    queryKey: ["composio-apps", hostId, revision],
    queryFn: async () => (await ui.run({ action: "composio-apps", revision })).apps ?? [],
    retry: false, refetchOnMount: "always", refetchOnWindowFocus: "always",
  });
  const overflow = (apps?.length ?? 0) > columns * 4;
  useEffect(() => { setAtEnd(false); }, [apps?.length, columns]);
  useEffect(() => {
    if (Platform.OS === "web") return;
    const subscription = AppState.addEventListener("change", (status) => {
      if (status === "active") void refetch();
    });
    return () => subscription.remove();
  }, [refetch]);
  return <View style={{ gap: 8 }} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
    <View style={{ ...wrapRow, justifyContent: "space-between" }}>
      <ModalText theme={theme} strong>{t("connectComposioApps")}</ModalText>
      {!isError && apps && <ModalText theme={theme} muted>{apps.length}</ModalText>}
    </View>
    {isPending ? <View accessibilityRole="progressbar" accessibilityLabel={t("loading")} style={{ alignItems: "flex-start" }}>
      <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
    </View> : isError ? <View style={wrapRow}>
      <Status theme={theme} text={t(error.message === "CONNECT_PROXY_FAILED" ? "connectProxyFailed" : "connectComposioAppsFailed")} />
      <Button theme={theme} compact outline label={t("retry")} onPress={() => void refetch()} />
    </View> : !apps?.length ? <ModalText theme={theme} muted wrap>{t("connectComposioEmpty")}</ModalText> :
      <>
      <ScrollView testID="connect-composio-apps" nestedScrollEnabled style={{ maxHeight: 4 * height + 3 * gap }}
        contentContainerStyle={{ gap }} scrollEventThrottle={32}
        onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) =>
          setAtEnd(contentOffset.y + layoutMeasurement.height >= contentSize.height - 2)}>

        {Array.from({ length: Math.ceil(apps.length / columns) }, (_, index) =>
          <View key={index} style={{ ...row, columnGap: 12, height }}>
            {Array.from({ length: columns }, (_, column) => {
              const app = apps[index * columns + column];
              const icon = app && Object.hasOwn(composioIcons, app.slug) ? composioIcons[app.slug] : undefined;
              return <View key={column} style={{ ...row, gap: 6, flex: 1, minWidth: 0 }}>
                {app && <>
                  {icon ? <Image accessible={false} source={{ uri: icon }} resizeMode="contain"
                    style={{ width: 16, height: 16, flexShrink: 0, tintColor: app.slug === "github" ? theme.colors.foreground : undefined }} /> :
                    <Icon name="AppWindow" size={16} color={theme.colors.foregroundMuted} />}
                  <ComposioAppName theme={theme} name={app.name} />
                </>}
              </View>;
            })}
          </View>)}
      </ScrollView>
      {overflow && <View style={{ opacity: atEnd ? 0 : 1 }} accessibilityElementsHidden={atEnd} aria-hidden={atEnd}>
        <ModalText theme={theme} muted size="caption">{t("connectComposioScroll")}</ModalText>
      </View>}
      </>}
  </View>;
}

export function ConnectSettings({ theme, hostId, mailInitially }: { theme: Theme; hostId: string; mailInitially: boolean }) {
  const ui = useConnect(hostId);
  const { t, query } = ui;
  const data = useAssistantData();
  const mail = useMail({ data, id: "", hostId }, true, true);
  const [mailView, setMailView] = useState<"accounts" | "new" | null>(mailInitially ? "accounts" : null);
  const [activeApp, setActiveApp] = useState<ConnectApp>();
  const [disconnecting, setDisconnecting] = useState<ConnectState>();
  const { inset } = useUiMetrics();
  const count = mail.connections.filter(({ status }) => status === "ready").length;
  const state = activeApp && query.data?.[activeApp];
  const connected = state?.kind === "connected";
  const disconnect = state && (connected || state.saved) && <Button theme={theme} danger quiet label={t("connectDisconnect")}
            disabled={ui.busy} onPress={() => setDisconnecting(state)} />;
  const manageUrl = connected ? state.manageUrl : undefined;
  const panel = activeApp && state && present(theme, ui, activeApp, state);
  const startingApp = ui.busy && ui.action?.action === "begin" ? ui.action.app : undefined;
  const preparing = state?.kind === "starting" || (state?.kind === "connect" && startingApp === activeApp);
  function closeApp() {
    setActiveApp(undefined);
    setDisconnecting(undefined);
  }
  function dismissApp() {
    if (activeApp === "composio" && (state?.kind === "waiting" || state?.kind === "starting" || preparing)) {
      ui.act({ action: "cancel", app: activeApp }, { onSuccess: closeApp });
    } else closeApp();
  }
  function openApp(app: ConnectApp, current: ConnectState) {
    setActiveApp(app);
    if (current.kind === "connect") ui.act({ action: "begin", app, locale: ui.language });
  }
  if (mailView === "accounts") return <MailManagement theme={theme} data={data} id="" hostId={hostId}
    onCatalogBack={() => setMailView(null)} />;
  return <View testID="connect-overview">
    <View style={{ marginBottom: 8 }}><ModalText theme={theme} muted size="caption">{t("connectIntro")}</ModalText></View>
    {(query.isPending || mail.query.isPending) && <ModalLoading theme={theme} label={t("loading")} />}
    {((ui.failed && !activeApp) || query.isError || mail.query.isError) && <View style={wrapRow}>
      <Status theme={theme} text={t("connectUnavailable")} />
      <Button theme={theme} quiet label={t("retry")} onPress={() => { void query.refetch(); void mail.query.refetch(); }} />
    </View>}
    <SettingsCardGrid>
      {connectSettingsApps.map((app) => {
        const item: ConnectState | undefined = startingApp === app ? { kind: "starting" } : query.data?.[app];
        if (!item) return null;
        const name = appName(app, t);
        if (app === "obsidian") {
          if (item.kind !== "connected") return <ObsidianConnect key={app} theme={theme} ui={ui} />;
          return <ApplicationCard key={app} theme={theme} name={name} icon="obsidian" detail={item.vaults?.join(ui.language === "zh" ? "、" : ", ") ?? item.account}
            status={<ConnectionStatus theme={theme} color={theme.colors.statusSuccess}>{t("connectObsidianCount", { count: item.vaults?.length ?? 0 })}</ConnectionStatus>}
            controls={<Button theme={theme} compact outline label={t("connectDetails")}
              onPress={() => setActiveApp(app)} />} />;
        }
        const { status } = present(theme, ui, app, item);
        const working = item.kind === "starting" || item.kind === "waiting";
        const color = item.kind === "connected" ? theme.colors.statusSuccess : working ? theme.colors.accent : theme.colors.statusWarning;
        return <ApplicationCard key={app} theme={theme} name={name} detail={t(connectApps[app].description)} icon={connectApps[app].icon}
          status={status && <ConnectionStatus theme={theme} color={color}>{status}</ConnectionStatus>}
          controls={<Button theme={theme} compact primary={item.kind === "connect"} outline={item.kind !== "connect"}
            label={t(item.kind === "connect" ? "connectAction" : "connectDetails")}
            accessibleLabel={t(item.kind === "connect" ? "connectNamed" : "connectAppDetails", { app: name })}
            onPress={() => openApp(app, item)} />} />;
      })}
      {mail.query.isSuccess && <ApplicationCard theme={theme} name={t("mailSource")} detail={t("connectMailDescription")} icon="mail"
        status={count > 0 && <ConnectionStatus theme={theme} color={theme.colors.statusSuccess}>{t("connectMailCount", { count })}</ConnectionStatus>}
        controls={<Button theme={theme} compact outline={mail.connections.length > 0} primary={!mail.connections.length}
          label={t(mail.connections.length ? "connectManageMail" : "connectAction")}
          onPress={() => setMailView(mail.connections.length ? "accounts" : "new")} />} />}
    </SettingsCardGrid>
    {mailView === "new" && <MailManagement theme={theme} data={data} id="" hostId={hostId}
      onCatalogBack={() => setMailView(null)} onInitialConnectClose={() => setMailView(null)} startConnecting />}
    {activeApp && state && panel && <Modal open
      title={disconnecting === state && activeApp === "composio" ? t("connectDisconnectTitle", { app: "Composio" }) :
        connected ? activeApp === "minutes" ? t("minutesDefaults") : t("connectAppDetails", { app: appName(activeApp, t) }) : panel.title}
      icon={<ConnectIcon icon={connectApps[activeApp].icon} size={28} />}
      onOpenChange={(open) => { if (!open) dismissApp(); }}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: inset, paddingVertical: 16, gap: 8 }}>
        {activeApp === "obsidian" && state.kind === "connected"
          ? <ObsidianDetails key={state.revision} theme={theme} ui={ui} state={state} close={closeApp} />
          : disconnecting === state ? <ConfirmDelete theme={theme} hideTitle={activeApp === "composio"}
          data={{ t, error: ui.failed ? t("connectUnavailable") : "", pending: ui.busy }}
          title={t("connectDisconnectTitle", { app: appName(activeApp, t) })} description={t(activeApp === "composio" ? "connectComposioDisconnect" : "connectDisconnectImpact")}
          confirmLabel={t("connectDisconnect")} onCancel={() => setDisconnecting(undefined)}
          onDelete={() => ui.act({ action: "disconnect", app: activeApp }, { onSuccess: closeApp })} />
          : <>
          {state.kind === "connected" && (activeApp === "composio" ? <View style={{ gap: 16 }}>
            <View testID="connect-composio-summary" style={{ gap: 12 }}>
              {[
                [t("connectComposioAccount"), state.account || t("connectAccountUnavailable")],
                [t("connectScopeLabel"), t("connectScope")],
              ].map(([label, value]) => <View key={label} style={{ ...row, gap: 12, minWidth: 0 }}>
                <View style={{ width: 96 }}><ModalText theme={theme} muted numberOfLines={1}>{label}</ModalText></View>
                <View style={{ flex: 1, minWidth: 0 }}><ModalText theme={theme} strong numberOfLines={1}>{value}</ModalText></View>
              </View>)}
            </View>
            <FieldGroup theme={theme} testID="connect-composio-app-group">
              <ComposioApps theme={theme} ui={ui} hostId={hostId} revision={state.revision} />
            </FieldGroup>
          </View> : <FieldGroup theme={theme}>
            <ReadField theme={theme} labelWidth={84}
              label={t(activeApp === "minutes" ? "minutesVersion" : activeApp === "apple-apps" ? "host" : activeApp === "feishu-docs" ? "connectFeishuIdentity" : "connectAccount")}>
              <ModalText theme={theme} strong wrap>{state.account ||
                t(state.identity === "bot" ? "connectFeishuAppIdentity" : state.identity === "user" ? "connectFeishuUserIdentity" : "connectAccountUnavailable")}</ModalText>
            </ReadField>
            <ReadField theme={theme} labelWidth={84} label={t("connectScopeLabel")}>
              <ModalText theme={theme} strong wrap>{t("connectScope")}</ModalText>
            </ReadField>
          </FieldGroup>)}
          {preparing && <ModalLoading theme={theme} label={t("loading")} />}
          {panel.detail && <ModalText theme={theme} muted wrap>{panel.detail}</ModalText>}
          {activeApp === "composio" && !connected && <ModalText theme={theme} muted wrap>{t("connectComposioPrivacy")}</ModalText>}
          {activeApp !== "composio" && state.kind === "waiting" && <AuthorizationLink theme={theme} label={t("connectAuthorizationLink")} url={state.url} open={ui.link} />}
          {panel.secondary && <ModalText theme={theme} muted size="caption" wrap>{panel.secondary}</ModalText>}
          {connected && activeApp === "apple-apps" && <ModalText theme={theme} muted wrap>{t("connectApplePermissionHint")}</ModalText>}
          {ui.failed && <Status theme={theme} text={t("connectUnavailable")} />}
          {connected && activeApp === "minutes" ? <MinutesLanguageForm key={state.revision} theme={theme} ui={ui}
            saved={state.minutesLanguage ?? defaultMinutesLanguage} disconnect={disconnect} /> :
          <ActionBar leading={disconnect}>
            {panel.controls}
            {activeApp === "composio" && manageUrl && <Button theme={theme} outline
              icon="ExternalLink" label={t("connectComposioManage")} onPress={() => ui.link(manageUrl)} />}
            {!connected && !(activeApp === "composio" && (preparing || state.kind === "waiting")) && <Button theme={theme} outline compact label={t("reviewClose")} onPress={closeApp} />}
          </ActionBar>}
        </>}
      </Modal.Content>
    </Modal>}
  </View>;
}

function MinutesLanguageForm({ theme, ui, saved, disconnect }: { disconnect: ReactNode; theme: Theme; ui: ConnectUI; saved: MinutesLanguage }) {
  const { t } = ui;
  const { narrow, onLayout } = useFieldLayout();
  const [language, setLanguage] = useState(saved);
  const [didSave, setDidSave] = useState(false);
  const dirty = language.recognition !== saved.recognition || language.output !== saved.output;
  return <View testID="minutes-language-settings" onLayout={onLayout} style={{ gap: 8 }}>
    <FieldGroup theme={theme} narrow={narrow}>
      <MinutesLanguageFields theme={theme} value={language} onChange={(value) => { setDidSave(false); setLanguage(value); }} disabled={ui.busy} />
      <ModalText theme={theme} muted wrap>{t("minutesLanguageHint")}</ModalText>
    </FieldGroup>
    {didSave && <View accessibilityLiveRegion="polite">
      <ModalText theme={theme} color={theme.colors.statusSuccess}>{t("minutesLanguageSaved")}</ModalText>
    </View>}
    <ActionBar leading={disconnect}><Button theme={theme} primary label={t("save")} disabled={!dirty}
      busy={ui.busy && ui.action?.action === "minutes-language"}
      onPress={() => ui.act({ action: "minutes-language", app: "minutes", language }, { onSuccess: () => setDidSave(true) })} /></ActionBar>
  </View>;
}

export function MinutesConnectRow({ theme, hostId, connected: meetingConnected, onConnecting, onReturn }: {
  theme: Theme; hostId: string; connected?: boolean; onConnecting(): void; onReturn(): void;
}) {
  const ui = useConnect(hostId);
  const { t, query } = ui;
  const state = query.data?.minutes;
  const connected = meetingConnected || state?.kind === "connected";
  const panel = state && present(theme, ui, "minutes", state);
  let control = panel?.controls;
  if (state?.kind === "connect") control = <Button theme={theme} primary label={t("connectAction")} disabled={ui.busy}
    onPress={() => { onConnecting(); ui.act({ action: "begin", app: "minutes", locale: ui.language }); }} />;
  if (connected) control = <Button theme={theme} quiet label={t("minutesBackToSetup")} onPress={onReturn} />;
  return <View style={{ gap: 8 }}>
    <ApplicationCard theme={theme} name="Minutes" icon="minutes" singleLine detail={t("connectMinutesDescription")}
      status={connected && <ConnectionStatus theme={theme} color={theme.colors.statusSuccess}>{t("connectConnected")}</ConnectionStatus>}
      controls={connected ? control : query.isPending ? <ModalLoading theme={theme} label={t("loading")} /> : query.isError
        ? <Button theme={theme} quiet label={t("retry")} onPress={() => void query.refetch()} /> : control} />
    {panel?.detail && !connected && <Status theme={theme} text={panel.detail} />}
    {ui.failed && !connected && <Status theme={theme} text={t("connectUnavailable")} />}
  </View>;
}

export function ConnectionNotice({ theme, title, icon, actions, testID, children }: {
  theme: Theme; title: string; icon: IconId; actions?: ReactNode; testID: string; children: ReactNode;
}) {
  const { fontSize } = useUiMetrics();
  const { narrow, onLayout } = useFieldLayout();
  return <View testID={testID} onLayout={onLayout} style={{ backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border, borderWidth: 1, borderRadius: 12, padding: narrow ? 12 : 16, gap: children ? 12 : 0 }}>
    <View style={{ ...wrapRow, columnGap: 12, rowGap: 4 }}>
      <View style={{ ...row, flexGrow: 1, flexShrink: 1, flexBasis: fontSize * 9, minWidth: 0 }}>
        <ConnectIcon icon={icon} size={16} />
        <View style={{ flexShrink: 1, minWidth: 0 }}><ModalText theme={theme} strong wrap>{title}</ModalText></View>
      </View>
      {actions && <View style={{ ...wrapRow, maxWidth: "100%", marginLeft: "auto", justifyContent: "flex-end" }}>{actions}</View>}
    </View>
    {children && <View accessibilityLiveRegion="polite" style={{ gap: 4 }}>{children}</View>}
  </View>;
}

export function ConnectCard(props: PluginTimelineItemProps<Card>) {
  return <UiMetrics compact={props.layout.compact || props.layout.platform !== "web"}><ConnectCardContent {...props} /></UiMetrics>;
}

function ConnectCardContent({ theme, host, item, agentId }: PluginTimelineItemProps<Card>) {
  const data = { ...item.data, app: currentConnectApp(item.data.app) };
  const ui = useConnect(host.id);
  const { t, query } = ui;
  const state = query.data?.[data.app];
  const needsVault = data.app === "obsidian" && state && state.kind !== "connected" && !ui.resumed;
  const [permissionChecked, setPermissionChecked] = useState(false);
  if (needsVault) return <ObsidianConnect theme={theme} ui={ui} card={{ id: data.id, app: data.app, agentId }} />;
  const needsCheck = data.permission && state?.kind === "connected" && !permissionChecked;
  const panel = needsCheck ? {
    title: t("connectPermission", { app: appName(data.app, t) }),
    detail: t(data.app === "apple-apps" ? "connectApplePermissionHint" : state.providerMessage ? "connectFeishuPolicyHint" : "connectPermissionHint"),
    controls: <Button theme={theme} primary label={t("connectRecheck")} disabled={query.isFetching} onPress={() => {
      void query.refetch().then((result) => { if (!result.isError) setPermissionChecked(true); });
    }} />,
    secondary: state.providerMessage && t("connectProviderMessage", { message: state.providerMessage }),
  } : state && present(theme, ui, data.app, state, { ...data, agentId });
  const manageUrl = data.app === "composio" && state?.kind === "connected" ? state.manageUrl : undefined;
  const actions = (panel?.controls || query.isError || manageUrl) && <>
    {manageUrl && <Button theme={theme} quiet icon="ExternalLink" label={t("connectComposioManage")} onPress={() => ui.link(manageUrl)} />}
    {query.isError && <Button theme={theme} quiet label={t("retry")} onPress={() => void query.refetch()} />}
    {panel?.controls}
  </>;
  return <ConnectionNotice theme={theme} testID="connect-chat-card" icon={connectApps[data.app].icon}
    title={panel?.title ?? appName(data.app, t)} actions={actions}>
    {query.isPending && <ModalLoading theme={theme} label={t("loading")} />}
    <>
      {panel?.detail && <ModalText theme={theme} wrap>{panel.detail}</ModalText>}
      {!!panel?.secondary && <ModalText theme={theme} size="caption" muted wrap>{panel.secondary}</ModalText>}
      {data.app === "composio" && (state?.kind === "connect" || state?.kind === "waiting" || state?.kind === "reauthorize") &&
        <ModalText theme={theme} size="caption" muted wrap>{t("connectComposioPrivacy")}</ModalText>}
    </>
    {state?.kind === "starting" && <ModalText theme={theme} size="caption" muted>{t("loading")}</ModalText>}
    {(ui.failed || query.isError) && <Status theme={theme} text={t(ui.error === "CONNECT_BUSY" ? "connectBusy" : "connectUnavailable")} />}
  </ConnectionNotice>;
}
