import { staticLayers } from "../shared/avatar";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type Ref, type RefObject } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Image, AccessibilityInfo, ActivityIndicator, Animated, Easing, Platform, Pressable, View, useWindowDimensions, type LayoutChangeEvent, type ScrollView as NativeScrollView, type PressableStateCallbackType, type TextInput as NativeTextInput, type TextInputProps } from "react-native";
import type { Bot } from "../shared/bots";
import { luminance, readableMuted } from "./colors";
import { useAvatarPack, type AssistantData } from "./data";
import { Alert } from "./rnr/alert";
import { portraitLayout } from "./portrait-layout";
import { WebPortrait, type PortraitActivity } from "./web-portrait";
import { Avatar } from "./rnr/avatar";
import { Button as RnrButton } from "./rnr/button";
import { Card, CardContent, CardFooter, CardHeader } from "./rnr/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./rnr/collapsible";
import { Input as RnrInput } from "./rnr/input";
import { Text } from "./rnr/text";
import { getUiTypography, subscribeToUiTypography } from "./web";

export type Theme = PluginHostProps["theme"];
export const row = { flexDirection: "row" as const, gap: 8, alignItems: "center" as const };
export const wrapRow = { ...row, flexWrap: "wrap" as const };

const uiMetrics = createContext<ReturnType<typeof getUiTypography> & { target: number; inset: number } | null>(null);
export const ReviewControlReveal = createContext<((control: View, focus: boolean) => void) | undefined>(undefined);
export const ModalDismiss = createContext<RefObject<(() => void) | null> | null>(null);

export function UiMetrics({ compact, children }: { compact: boolean; children: ReactNode }) {
  const typography = useSyncExternalStore(subscribeToUiTypography, getUiTypography, getUiTypography);
  const target = Math.max(compact ? 44 : 32, Math.ceil(typography.fontSize * 1.4) + 12);
  return <uiMetrics.Provider value={{ ...typography, target, inset: compact ? 16 : 24 }}>{children}</uiMetrics.Provider>;
}

export function useUiMetrics() {
  return useContext(uiMetrics) ?? { ...getUiTypography(), target: 44, inset: 16 };
}

export function ModalText({ theme, children, muted, strong, size = "body", numberOfLines, color, wrap, compact }: {
  theme: Theme; children: ReactNode; muted?: boolean; strong?: boolean; size?: "body" | "caption" | "title"; numberOfLines?: number; color?: string; wrap?: boolean; compact?: boolean;
}) {
  const { fontFamily, fontSize } = useUiMetrics();
  const sizePoints = size === "title" ? fontSize + 4 : size === "caption" ? Math.max(10, fontSize - (compact ? 3 : 2)) : fontSize - (compact ? 1 : 0);
  const lineHeight = compact ? sizePoints + (size === "caption" ? 3 : 4) : Math.ceil(sizePoints * 1.5);
  return <Text strong={strong} numberOfLines={numberOfLines} style={{ color: color ?? (muted ? theme.colors.foregroundMuted : theme.colors.foreground),
    ...(wrap && Platform.OS === "web" && { overflowWrap: "anywhere" as const }),
    fontFamily, fontSize: sizePoints, lineHeight }}>{children}</Text>;
}

export function ModalLoading({ theme, label }: { theme: Theme; label: string }) {
  return <View accessibilityRole="progressbar" accessibilityLabel={label}
    style={{ minHeight: 128, alignItems: "center", justifyContent: "center" }} testID="paseo-bots-settings-loading">
    <ActivityIndicator color={theme.colors.foregroundMuted} size="small" />
  </View>;
}

export function ConnectionStatus({ theme, color, children, oneLine }: { theme: Theme; color: string; children: ReactNode; oneLine?: boolean }) {
  return <View style={{ ...row, gap: 5, minWidth: 0, flexShrink: 1 }}>
    <View aria-hidden style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color, flexShrink: 0 }} />
    <View style={{ flexShrink: 1, minWidth: 0 }}>
      <ModalText theme={theme} color={color} size="caption" compact wrap numberOfLines={oneLine ? 1 : undefined}>{children}</ModalText>
    </View>
  </View>;
}

export function ModalState({ theme, text, icon, children, error }: {
  theme: Theme; text: string; icon: string; children?: ReactNode; error?: boolean;
}) {
  return <View style={{ paddingVertical: 32, paddingHorizontal: 16, gap: 12, alignItems: "center", justifyContent: "center" }}>
    <View style={{ alignItems: "center", flexDirection: error ? "row" : "column", gap: error ? 8 : 12, maxWidth: "100%" }}>
      <Icon name={icon} size={18} color={error ? theme.colors.statusDanger : theme.colors.foregroundMuted} />
      {error ? <Status theme={theme} text={text} /> : <ModalText theme={theme} muted>{text}</ModalText>}
    </View>
    {children && <View style={{ ...wrapRow, justifyContent: "center", marginTop: 4 }}>{children}</View>}
  </View>;
}


type PortraitProps = {
  bot: Pick<Bot, "portrait" | "color" | "avatar" | "hostId"> & { id?: string }; size?: number; reading?: Animated.Value; greeting?: Animated.Value;
  activity?: PortraitActivity; reduceMotion?: boolean;
};

type CustomPack = React.ComponentProps<typeof WebPortrait>["custom"];

function SavedPortrait(props: PortraitProps) {
  const { id, hostId, avatar } = props.bot;
  const result = useAvatarPack(id, hostId, avatar?.revision);
  return <RenderedPortrait {...props} custom={result.data && avatar && { pack: result.data, revision: avatar.revision }} />;
}

export function Portrait(props: PortraitProps & { custom?: CustomPack; onPreview?(success: boolean): void }) {
  return props.bot.avatar && !props.custom ? <SavedPortrait {...props} /> : <RenderedPortrait {...props} />;
}

function NativePortrait({ custom, size, fallback }: { custom: NonNullable<CustomPack>; size: number; fallback: ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (failed) return fallback;
  return <View style={{ width: size, height: size }}>
    {staticLayers(custom.pack.layers).map((uri, index) => <Image key={index} source={{ uri }}
      style={{ position: "absolute", width: size, height: size }} resizeMode="contain" onError={() => setFailed(true)} />)}
  </View>;
}

function RenderedPortrait(props: PortraitProps & { custom?: CustomPack; onPreview?(success: boolean): void }) {
  const { bot, size = 36, activity, greeting, reduceMotion } = props;
  const eyeColor = luminance(bot.color) > 0.18 ? "#15231D" : "#FFFAF3";
  const fallback = <StaticPortrait {...props} eyeColor={eyeColor} />;
  const { custom, onPreview } = props;
  if (Platform.OS !== "web" || typeof document === "undefined") {
    return custom ? <NativePortrait key={custom.revision} {...{ custom, size, fallback }} /> : fallback;
  }
  return <WebPortrait {...{ bot, size, activity, eyeColor, reduceMotion, custom, onPreview }} hovered={Boolean(greeting)}
    key={bot.portrait + bot.color + size + (custom?.revision ?? "")} fallback={fallback} />;
}

function StaticPortrait({ bot, size = 36, reading, greeting, eyeColor }: PortraitProps & { eyeColor: string }) {
  const { color, portrait } = bot;
  const { body, top, left, right, height, gap } = portraitLayout(portrait, size);
  const eyeStyle = { height, borderRadius: 999, backgroundColor: eyeColor };
  const Layer = reading || greeting ? Animated.View : View;
  const gaze = [0, 5, 17, 22, 28, 33, 44, 49, 61, 66, 72, 77, 87, 92, 100];
  const nod = [0, 40, 75, 100];
  return (
    <Layer style={{ transform: reading || greeting ? [
      { translateY: reading?.interpolate({
        inputRange: [0, 6, 19, 25, 31, 44, 50, 56, 69, 75, 81, 94, 100],
        outputRange: [0, -.25, -1.75, -2, -1.75, -.25, 0, -.25, -1.75, -2, -1.75, -.25, 0],
      }) ?? 0 },
      { translateY: greeting?.interpolate({ inputRange: nod, outputRange: [0, 1.5, -.5, 0] }) ?? 0 },
      { scaleX: greeting?.interpolate({ inputRange: nod, outputRange: [1, 1.04, 1, 1] }) ?? 1 },
      { scaleY: greeting?.interpolate({ inputRange: nod, outputRange: [1, .92, 1, 1] }) ?? 1 },
    ] : undefined }}>
      <Avatar accessible={false} size={size}>
        <View style={{ position: "absolute", top: size * body.top, left: size * (1 - body.width) / 2,
          width: size * body.width, height: size * body.height, borderRadius: size * body.radius,
          borderBottomLeftRadius: size * (body.bottomRadius ?? body.radius),
          borderBottomRightRadius: size * (body.bottomRadius ?? body.radius),
          backgroundColor: color, transform: body.rotation ? [{ rotate: body.rotation }] : undefined }} />
        <Layer style={{ position: "absolute", top, left: left.x,
          flexDirection: "row", gap, transform: reading || greeting ? [
            { translateX: reading?.interpolate({ inputRange: gaze, outputRange: [0, -2, -2, 0, 0, 1.5, 1.5, -2, -2, -.5, -.5, 1, 1, 0, 0] }) ?? 0 },
            { translateY: reading?.interpolate({ inputRange: [0, 5, 44, 49, 100], outputRange: [0, -1.75, -1.75, 0, 0] }) ?? 0 },
            { scaleY: greeting?.interpolate({ inputRange: [0, 20, 42, 52, 74, 100], outputRange: [1, 1, .2, .2, 1, 1] }) ?? 1 },
          ] : undefined }}>
          <View style={{ ...eyeStyle, width: left.width }} />
          <View style={{ ...eyeStyle, width: right.width }} />
        </Layer>
      </Avatar>
    </Layer>
  );
}

export function Tooltip({ anchor, id, theme, children, panelRef, testID, compact, pinned, nativeTop }: {
  anchor: RefObject<View | null>; id: string; theme: Theme; children: ReactNode;
  panelRef?: RefObject<View | null>; testID?: string; compact?: boolean; pinned?: boolean; nativeTop?: number;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = popup.current;
    const trigger = anchor.current as unknown as HTMLElement | null;
    if (!panel || !trigger) return;
    const win = panel.ownerDocument.defaultView!;
    // Use the browser's top layer so the sheet never measures the tooltip as scroll content.
    panel.showPopover();
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const left = rect.left + (rect.width - width) / 2;
      const above = rect.top - height - 6;
      panel.style.left = Math.max(8, Math.min(left, win.innerWidth - width - 8)) + "px";
      panel.style.top = Math.max(8, above >= 8 ? above : Math.min(rect.bottom + 6, win.innerHeight - height - 8)) + "px";
    };
    position();
    win.addEventListener("scroll", position, true);
    win.addEventListener("resize", position);
    return () => {
      win.removeEventListener("scroll", position, true);
      win.removeEventListener("resize", position);
      panel.hidePopover();
    };
  }, [anchor]);
  const content = <View ref={panelRef} testID={testID} nativeID={id} role="tooltip"
    style={{ gap: 8, borderRadius: 8, backgroundColor: theme.colors.surface0,
      borderWidth: 1, borderColor: theme.colors.border,
      paddingVertical: compact ? 5 : 10, paddingHorizontal: compact ? 8 : 12 }}>
    {children}
  </View>;
  if (Platform.OS !== "web") return <View style={{ position: "absolute", top: nativeTop ?? "100%",
    left: 0, width: "100%", maxWidth: 360, zIndex: 2 }}>{content}</View>;
  return <div ref={popup} popover="manual" style={{ position: "fixed", inset: "auto", margin: 0, padding: 0,
    border: 0, background: "transparent", width: "max-content", maxWidth: "min(360px, 100vw - 16px)",
    maxHeight: "calc(100vh - 16px)", overflowY: "auto", pointerEvents: pinned ? "auto" : "none" }}>{content}</div>;
}

export function InfoLabel({ theme, label, help, compact }: {
  theme: Theme; label: string; help: { label: string; text: string }; compact?: boolean;
}) {
  const anchor = useRef<View>(null);
  const id = useId();
  const { target } = useUiMetrics();
  const [open, setOpen] = useState<"hover" | "pinned">();
  const [focused, setFocused] = useState(false);
  return <View style={{ ...row, gap: 4, zIndex: open ? 2 : undefined }}>
    <ModalText theme={theme} strong size="caption">{label}</ModalText>
    <Pressable ref={anchor} accessibilityRole="button" accessibilityLabel={help.label}
      accessibilityState={{ expanded: !!open }} aria-controls={open ? id : undefined}
      onHoverIn={() => setOpen((value) => value ?? "hover")}
      onHoverOut={() => setOpen((value) => value === "hover" ? undefined : value)}
      onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setOpen(undefined); }}
      onPress={() => setOpen((value) => value === "pinned" ? undefined : "pinned")}
      style={{ width: target, height: compact ? 24 : target, alignItems: "center", justifyContent: "center",
        borderRadius: 8, borderWidth: 1, borderColor: focused ? theme.colors.accent : "transparent" }}>
      <Icon name="Info" size={compact ? 14 : 16} color={theme.colors.foregroundMuted} />
    </Pressable>
    {open && <Tooltip {...{ anchor, id, theme }} pinned={open === "pinned"}>
      <ModalText theme={theme} size="caption" wrap>{help.text}</ModalText>
    </Tooltip>}
  </View>;
}

export function Button({ theme, label, onPress, icon, primary, danger, disabled, iconOnly, tooltip, busy, quiet, outline, accessibleLabel, compact, matchField, fullWidth, minTouchHeight }: {
  theme: Theme; label: string; onPress(): void; icon?: string | ReactElement; primary?: boolean; danger?: boolean;
  disabled?: boolean; iconOnly?: boolean; busy?: boolean; quiet?: boolean; outline?: boolean; accessibleLabel?: string; compact?: boolean; matchField?: boolean; fullWidth?: boolean; minTouchHeight?: number;
  tooltip?: { hovered: string | null; setHovered(value: string | null): void };
}) {
  const { colors } = theme;
  const { fontFamily, fontSize, target } = useUiMetrics();
  const size = matchField ? fieldMinHeight(target, fontSize) : compact ? Math.max(28, Math.ceil(fontSize * 1.4)) : target;
  const buttonSize = Math.max(tooltip && iconOnly ? 44 : 0, minTouchHeight ?? 0, size);
  const insetHover = iconOnly && buttonSize > size;
  const anchor = useRef<View>(null);
  const tipId = useId();
  const [focused, setFocused] = useState(false);
  const showTip = tooltip && Platform.OS === "web" && !busy && !disabled
    && (tooltip.hovered === null ? focused : tooltip.hovered === tipId);
  const filled = primary && !danger;
  const tint = filled ? colors.accentForeground : danger ? colors.statusDanger
    : quiet || iconOnly ? colors.foregroundMuted : colors.foreground;
  const glyph = busy ? <ActivityIndicator size={14} color={tint} />
    : typeof icon === "string" ? <Icon name={icon} size={16} color={tint} /> : icon;
  return <>
    <RnrButton accessibilityLabel={accessibleLabel ?? label} accessibilityState={{ disabled: disabled || busy, busy }}
      ref={anchor} onHoverIn={tooltip ? () => tooltip.setHovered(tipId) : undefined}
      onHoverOut={tooltip ? () => tooltip.setHovered(null) : undefined}
      disabled={disabled || busy} hitSlop={compact ? 8 : undefined} onPress={onPress} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
        ...(fullWidth && { alignSelf: "stretch" as const, width: "100%" as const }),
        maxWidth: "100%", minHeight: buttonSize, minWidth: buttonSize, paddingHorizontal: iconOnly ? 0 : compact ? 8 : 12,
        backgroundColor: filled ? colors.accent : (pressed || hovered) && !insetHover ? colors.surface2 : iconOnly || quiet || outline ? "transparent" : colors.surface1,
        borderWidth: 1, borderRadius: 8,
        borderColor: focused && !primary ? colors.accent : danger && primary ? colors.statusDanger : iconOnly || quiet || filled ? "transparent" : outline ? colors.foregroundMuted : colors.border,
        opacity: disabled && !busy ? .5 : filled && (pressed || hovered) ? .86 : 1,
      })}>
      {insetHover ? ({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => (
        <View pointerEvents="none" style={{ width: size, height: size, borderRadius: 8, alignItems: "center", justifyContent: "center",
          backgroundColor: hovered || pressed ? colors.surface2 : "transparent" }}>
          {glyph}
        </View>
      ) : <>
        {primary && focused && <View pointerEvents="none" aria-hidden style={{
          position: "absolute", top: -4, bottom: -4, left: -4, right: -4,
          borderWidth: 2, borderRadius: 11, borderColor: colors.foreground,
        }} />}
        {glyph}
        {!iconOnly && <Text style={{ flexShrink: 1, textAlign: "center", ...(Platform.OS === "web" && { overflowWrap: "anywhere" as const }),
          color: tint, fontWeight: primary ? "600" : "500", fontFamily,
          fontSize: compact ? Math.max(10, fontSize - 2) : fontSize }}>{label}</Text>}
      </>}
    </RnrButton>
    {showTip && <Tooltip anchor={anchor} id={tipId} theme={theme} compact>
      <ModalText theme={theme} size="caption">{label}</ModalText>
    </Tooltip>}
  </>;
}

export function TextAction({ theme, label, onPress, accessibleLabel, underline, disabled, busy }: {
  theme: Theme; label: string; onPress(): void; accessibleLabel?: string; underline?: boolean; disabled?: boolean; busy?: boolean;
}) {
  const { colors } = theme;
  const { target, fontFamily, fontSize } = useUiMetrics();
  const [focused, setFocused] = useState(false);
  return <RnrButton accessibilityLabel={accessibleLabel ?? label} onPress={onPress}
    disabled={disabled || busy} accessibilityState={{ disabled: disabled || busy, busy }}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    style={({ pressed }: PressableStateCallbackType) => ({
      minHeight: target, flexDirection: busy ? "row" : "column", alignItems: busy ? "center" : "stretch",
      justifyContent: "center", borderRadius: 2, flexShrink: 0,
      opacity: disabled && !busy ? .5 : pressed ? .7 : 1, ...(Platform.OS === "web" && { outlineColor: colors.accent }),
    })}>
    {busy && <ActivityIndicator size={14} color={colors.accent} />}
    <Text style={{ color: busy ? colors.foregroundMuted : colors.accent, fontFamily, fontSize, textDecorationLine: underline || focused ? "underline" : "none" }}>{label}</Text>
  </RnrButton>;
}

export function CardTitle({ theme, icon, tone, children }: {
  theme: Theme; icon?: string; tone?: string; children: ReactNode;
}) {
  return <View style={row}>
    {icon && <View aria-hidden style={{ flexShrink: 0 }}><Icon name={icon} size={16} color={tone ?? theme.colors.foregroundMuted} /></View>}
    <View style={{ flexShrink: 1, minWidth: 0 }}><ModalText theme={theme} strong wrap>{children}</ModalText></View>
  </View>;
}

export function NoticeCard({ theme, testID, title, icon = "Zap", tone, action, subtitle, children }: {
  theme: Theme; testID: string; title: string; icon?: string; tone?: string; action?: ReactNode; subtitle?: string; children?: ReactNode;
}) {
  const { inset } = useUiMetrics();
  const [narrow, setNarrow] = useState(inset === 16);
  return <Card testID={testID} accessibilityLiveRegion="polite" onLayout={({ nativeEvent }) => setNarrow(nativeEvent.layout.width < 440)} style={{
    gap: 8, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, padding: narrow ? 12 : 16,
  }}>
    <View testID={testID + "-title"} style={{ gap: 4 }}>
      <CardTitle {...{ theme, icon, tone }}>{title}</CardTitle>
      {subtitle && <ModalText theme={theme} muted numberOfLines={1}>{subtitle}</ModalText>}
    </View>
    {children && <View testID={testID + "-body"} style={{ gap: 4 }}>{children}</View>}
    {action && <ActionBar testID={testID + "-action"}>{action}</ActionBar>}
  </Card>;
}

export function SettingsTabs<T extends string>({ theme, tabs, label, selected, onSelect, accessibilityLabel }: {
  theme: Theme; tabs: readonly T[]; label(tab: T): string; selected: T; onSelect(tab: T): void; accessibilityLabel?: string;
}) {
  const { target } = useUiMetrics();
  const scroll = useRef<NativeScrollView>(null);
  const [width, setWidth] = useState(0);
  const positions = useRef(new Map<T, { x: number; width: number }>());
  function reveal(tab: T) {
    const item = positions.current.get(tab);
    if (width && item) scroll.current?.scrollTo({ x: Math.max(0, item.x + (item.width - width) / 2), animated: false });
  }
  useLayoutEffect(() => reveal(selected), [selected, width]);
  return <ScrollView ref={scroll} horizontal showsHorizontalScrollIndicator={false} accessibilityRole="tablist"
    accessibilityLabel={accessibilityLabel} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
    style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}
    contentContainerStyle={{ flexGrow: 1, gap: 4 }}>
    {tabs.map((tab) => <Pressable key={tab} accessibilityRole="tab" accessibilityState={{ selected: selected === tab }}
      onLayout={({ nativeEvent }) => {
        positions.current.set(tab, nativeEvent.layout);
        if (tab === selected) reveal(tab);
      }}
      onPress={() => onSelect(tab)} onFocus={() => reveal(tab)}
      style={({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => ({
        minHeight: target, flexGrow: 1, alignItems: "center", justifyContent: "center",
        padding: 4, borderBottomWidth: 2, borderBottomColor: selected === tab ? theme.colors.foreground : "transparent",
        backgroundColor: hovered || pressed ? theme.colors.surface1 : "transparent",
      })}>
      <ModalText theme={theme} numberOfLines={1} muted={selected !== tab} strong={selected === tab}>{label(tab)}</ModalText>
    </Pressable>)}
  </ScrollView>;
}

export function useFieldLayout() {
  const { inset, fontSize } = useUiMetrics();
  const { fontScale = 1 } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const narrow = width ? width < 396 * Math.max(1, fontSize * fontScale / 14) : inset === 16;
  const onLayout = ({ nativeEvent }: LayoutChangeEvent) => setWidth(nativeEvent.layout.width);
  return { narrow, onLayout };
}

export function FieldRow({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  return <View style={{ flexDirection: narrow ? "column" : "row", columnGap: 10, rowGap: 12 }}>{children}</View>;
}

export function FieldGroup({ theme, narrow, title, testID, children }: {
  theme: Theme; narrow?: boolean; title?: string; testID?: string; children: ReactNode;
}) {
  const { inset } = useUiMetrics();
  return <Card testID={testID} style={{ backgroundColor: theme.colors.surface2, borderRadius: 8, padding: (narrow ?? inset === 16) ? 12 : 16, gap: 12 }}>
    {title && <ModalText theme={theme} strong>{title}</ModalText>}
    {children}
  </Card>;
}

export function ReadField({ theme, label, children, column, labelWidth }: {
  theme: Theme; label: string; children: ReactNode; column?: boolean; labelWidth?: number;
}) {
  const { foregroundMuted, foreground, surface2 } = theme.colors;
  return <View style={{
    flexDirection: "row", alignItems: "baseline", ...(column && { flex: 1 }), gap: labelWidth ? 12 : 8, minWidth: 0, maxWidth: "100%",
  }}>
    <View style={{ flexShrink: 0, width: labelWidth, maxWidth: "60%" }}>
      <ModalText theme={theme} wrap color={readableMuted(foregroundMuted, foreground, surface2)}>{label}</ModalText>
    </View>
    <View style={{ flexShrink: 1, minWidth: 0 }}>{children}</View>
  </View>;
}

export function FormCard({ theme, title, icon, headingAction, testID, children }: {
  theme: Theme; title: string; icon?: string; headingAction?: ReactNode; testID?: string; children: ReactNode;
}) {
  const { narrow, onLayout } = useFieldLayout();
  return <Card testID={testID} onLayout={onLayout} style={{ borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0, minWidth: 0, padding: narrow ? 12 : 16, gap: 12 }}>
    <CardHeader style={{ ...wrapRow, justifyContent: "space-between", paddingHorizontal: 0, paddingVertical: 0 }}>
      <View style={{ flexShrink: 1, minWidth: 0 }}><CardTitle {...{ theme, icon }}>{title}</CardTitle></View>
      {headingAction}
    </CardHeader>
    <CardContent style={{ paddingHorizontal: 0, paddingVertical: 0, gap: 12, minWidth: 0 }}>{children}</CardContent>
  </Card>;
}

const settingsCardWidth = createContext<number | "100%">("100%");
const settingsCardGap = 12;
const settingsCardMinWidth = 264;

export function SettingsCardGrid({ children }: { children: ReactNode }) {
  const [width, setWidth] = useState(0);
  const columns = Math.max(1, Math.floor((width + settingsCardGap) / (settingsCardMinWidth + settingsCardGap)));
  const cardWidth = columns === 1 ? "100%" : Math.floor((width - (columns - 1) * settingsCardGap) / columns);
  return <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
    style={{ flexDirection: "row", flexWrap: "wrap", gap: settingsCardGap }}>
    <settingsCardWidth.Provider value={cardWidth}>{children}</settingsCardWidth.Provider>
  </View>;
}

export function SettingsCard({ theme, testID, children }: { theme: Theme; testID?: string; children: ReactNode }) {
  const width = useContext(settingsCardWidth);
  const [hovered, setHovered] = useState(false);
  const { border, foregroundMuted, surface2 } = theme.colors;
  return <Card testID={testID}
    onPointerEnter={({ nativeEvent }) => { if (nativeEvent.pointerType !== "touch") setHovered(true); }}
    onPointerLeave={() => setHovered(false)}
    style={{ width, flexShrink: 0, paddingHorizontal: 12, paddingVertical: 11, gap: 6,
      borderRadius: 10, borderWidth: 1, borderColor: hovered ? foregroundMuted : border, backgroundColor: surface2 }}>
    {children}
  </Card>;
}

export function ActionBar({ testID, leading, children }: { testID?: string; leading?: ReactNode; children: ReactNode }) {
  return <CardFooter style={{ ...wrapRow,
    justifyContent: leading ? "space-between" : "flex-end", paddingTop: 8 }}>
    {leading && <View style={{ ...wrapRow, maxWidth: "100%" }}>{leading}</View>}
    {children && <View testID={testID} style={{ ...wrapRow, justifyContent: "flex-end", maxWidth: "100%", marginStart: "auto" }}>{children}</View>}
  </CardFooter>;
}

export function ConfirmDelete({ theme, data, title, description, onCancel, onDelete, hideTitle, confirmLabel }: {
  theme: Theme; data: Pick<AssistantData, "t" | "error" | "pending">;
  title?: string; description?: string; hideTitle?: boolean; confirmLabel?: string; onCancel(): void; onDelete(): void;
}) {
  const { t, error, pending } = data;
  return <View style={{ gap: 16 }}>
    {!hideTitle && <ModalText theme={theme} strong>{title ?? t("removeItem")}</ModalText>}
    {description && <Muted theme={theme}>{description}</Muted>}
    <Status theme={theme} text={error} />
    <ActionBar>
      <Button theme={theme} quiet label={t("cancel")} disabled={pending} onPress={onCancel} />
      <Button theme={theme} label={confirmLabel ?? t("remove")} primary danger busy={pending} onPress={onDelete} />
    </ActionBar>
  </View>;
}

export const fieldPadding = 12;
const fieldMinHeight = (target: number, fontSize: number) => Math.max(target, Math.ceil(fontSize * 1.5) + 18, 36);

export function useFieldStyle(theme: Theme, focused = false, invalid = false) {
  const { fontFamily, fontSize, target } = useUiMetrics();
  const { colors } = theme;
  return {
    frame: {
      minHeight: fieldMinHeight(target, fontSize),
      paddingHorizontal: fieldPadding, paddingVertical: 8, borderWidth: 1, borderRadius: 8,
      backgroundColor: colors.surface0, borderColor: invalid ? focused && Platform.OS === "web"
        ? `color-mix(in srgb, ${colors.statusDanger} 72%, ${colors.foreground})` : colors.statusDanger
        : focused ? colors.accent : colors.foregroundMuted,
      ...(Platform.OS === "web" && { outlineWidth: 0, boxShadow: "none" }),
    },
    text: { color: colors.foreground, fontFamily, fontSize, lineHeight: Math.ceil(fontSize * 1.5) },
  };
}

export function Input({ theme, invalid, ref, style, onFocus, onBlur, ...props }: TextInputProps & {
  theme: Theme; invalid?: boolean; ref?: Ref<NativeTextInput>;
}) {
  const [focused, setFocused] = useState(false);
  const { frame, text } = useFieldStyle(theme, focused, invalid);
  return <RnrInput {...props} ref={ref} style={[frame, text, style]}
    aria-invalid={invalid || undefined}
    onFocus={(event) => { setFocused(true); onFocus?.(event); }}
    onBlur={(event) => { setFocused(false); onBlur?.(event); }} />;
}

export function Field({ theme, label, placeholder, value, onChangeText, multiline, code, maxLength,
  autoFocus, editable, keyboardType, onSubmitEditing, onBlur, invalid, icon, describedBy, hideLabel, inputRef, error, errorMessage, secure }: {
  theme: Theme; label: string; value: string; onChangeText(value: string): void;
  placeholder?: string; multiline?: boolean; code?: boolean; maxLength?: number;
  autoFocus?: boolean; editable?: boolean; keyboardType?: "url"; onSubmitEditing?(): void;
  onBlur?: TextInputProps["onBlur"];
  invalid?: boolean; icon?: string; describedBy?: string; hideLabel?: boolean;
  inputRef?: Ref<NativeTextInput>; error?: string; errorMessage?: boolean; secure?: boolean;
}) {
  const { fontSize, monoFontFamily } = useUiMetrics();
  const errorId = useId();
  return (
    <View style={{ gap: 8 }}>
      {!hideLabel && <ModalText theme={theme} strong size="caption">{label}</ModalText>}
      <View>
        <Input theme={theme} invalid={invalid || !!error} ref={inputRef} accessibilityLabel={label} value={value} onChangeText={onChangeText} multiline={multiline}
          autoFocus={autoFocus} editable={editable} keyboardType={keyboardType} inputMode={keyboardType}
          secureTextEntry={secure} autoComplete={secure ? "new-password" : keyboardType === "url" ? "off" : undefined} spellCheck={keyboardType === "url" ? false : undefined}
          onSubmitEditing={onSubmitEditing} onBlur={onBlur}
          aria-describedby={error ? errorId : describedBy} returnKeyType={onSubmitEditing ? "go" : undefined}
          placeholder={placeholder} placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize={code ? "none" : "sentences"} autoCorrect={!code} textAlignVertical={multiline ? "top" : "center"}
          maxLength={maxLength} style={{
            ...(code && !secure && { fontFamily: monoFontFamily }),
            ...(multiline && { minHeight: Math.max(96, Math.ceil(fontSize * 6)) }),
            ...(icon && { paddingStart: 36 }),
          }} />
        {icon && <View pointerEvents="none" aria-hidden style={{ position: "absolute", start: 12, top: 0, bottom: 0, justifyContent: "center" }}>
          <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
      </View>}
      </View>
      {error && <View nativeID={errorId}>
        {errorMessage ? <Message theme={theme} text={error} /> : <Status theme={theme} text={error} />}
      </View>}
    </View>
  );
}

const DisclosureParent = createContext(false);

export function Disclosure({ theme, title, icon, summary, summaryError, compactSummary, children, narrow = false, testID,
  expanded: controlled, onToggle, buttonRef }: {
  theme: Theme; title: string; icon: string; summary?: string; summaryError?: string; compactSummary?: boolean;
  children: ReactNode; narrow?: boolean; testID?: string;
  expanded?: boolean; onToggle?(): void; buttonRef?: Ref<View>;
}) {
  const trigger = useRef<View>(null);
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || !trigger.current) return;
    const button = trigger.current as unknown as HTMLElement;
    function activate(event: KeyboardEvent) {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "keyup") button.click();
    }
    button.addEventListener("keydown", activate);
    button.addEventListener("keyup", activate);
    return () => {
      button.removeEventListener("keydown", activate);
      button.removeEventListener("keyup", activate);
    };
  }, []);
  const [open, setOpen] = useState(false);
  const expanded = controlled ?? open;
  const singleLineSummary = compactSummary && !summaryError;
  const bodyId = useId();
  const { target } = useUiMetrics();
  const nested = useContext(DisclosureParent);
  const padding = nested ? 0 : narrow ? 12 : 16;
  const [mounted, setMounted] = useState(expanded);
  const [height, setHeight] = useState(0);
  const progress = useRef<Animated.Value | null>(null);
  if (!progress.current) progress.current = new Animated.Value(expanded ? 1 : 0);
  const size = progress.current;
  const [natural, setNatural] = useState(expanded);
  const reduceMotion = useRef(false);
  useEffect(() => {
    if (Platform.OS === "web") return;
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => { if (active) reduceMotion.current = value; });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => { reduceMotion.current = value; });
    return () => { active = false; subscription.remove(); };
  }, []);
  useLayoutEffect(() => {
    if ((!expanded && !mounted) || (expanded && natural)) return;
    if (expanded && !height) { setMounted(true); return; }
    const reduce = Platform.OS === "web" ? globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches : reduceMotion.current;
    const finish = () => {
      setNatural(expanded);
      if (!expanded) { setMounted(false); setHeight(0); }
    };
    if (reduce || !height) { size.setValue(expanded ? 1 : 0); finish(); return; }
    setNatural(false);
    const animation = Animated.timing(size, { toValue: expanded ? 1 : 0, duration: 180,
      easing: Easing.out(Easing.cubic), useNativeDriver: false });
    animation.start(({ finished }) => { if (finished) finish(); });
    return () => animation.stop();
  }, [expanded, height, mounted, size]);

  return <Collapsible testID={testID} style={nested ? undefined : { backgroundColor: theme.colors.surface2, borderRadius: 8 }}>
    <CollapsibleTrigger ref={(node) => {
      trigger.current = node;
      if (typeof buttonRef === "function") return buttonRef(node);
      if (buttonRef) buttonRef.current = node;
    }} expanded={expanded} aria-expanded={expanded} accessibilityLabel={summaryError ? title + " · " + summaryError : title} aria-controls={bodyId}
      onPress={onToggle ?? (() => setOpen(!expanded))}
      style={{ ...row, minHeight: target + 8, paddingHorizontal: padding, paddingVertical: 4 }}>
      <View aria-hidden style={{ flexShrink: 0 }}><Icon name={icon} size={16} color={theme.colors.foregroundMuted} /></View>
      <View style={{ flex: 1, minWidth: 0 }}><ModalText theme={theme} strong>{title}</ModalText></View>
      {(summaryError || summary) && <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "52%" }}>
        <ModalText theme={theme} muted color={summaryError ? theme.colors.statusDanger : undefined}
          size={singleLineSummary ? "caption" : "body"} numberOfLines={singleLineSummary ? 1 : undefined}
          wrap={!singleLineSummary}>{summaryError || summary}</ModalText>
      </View>}
      <Animated.View aria-hidden style={{ transform: [{ rotate: size.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] }) }] }}>
        <Icon name="ChevronDown" size={15} color={theme.colors.foregroundMuted} />
      </Animated.View>
    </CollapsibleTrigger>
    <CollapsibleContent nativeID={bodyId} expanded={expanded}
      style={natural && expanded ? undefined : { height: size.interpolate({ inputRange: [0, 1], outputRange: [0, height] }), overflow: "hidden" }}>
      {(expanded || mounted) && <View onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
        style={{ flexShrink: 0, gap: 12, paddingTop: 4, paddingHorizontal: padding, paddingBottom: nested ? 12 : padding }}>
        <DisclosureParent.Provider value>{children}</DisclosureParent.Provider>
      </View>}
    </CollapsibleContent>
  </Collapsible>;
}

export function CollectionRow({ theme, index, title, body, meta, pinned, strong, editLabel, onEdit, leading, trailing, tooltip }: {
  theme: Theme; index: number; title: string; body?: string; meta: ReactNode; pinned?: boolean; strong?: boolean;
  editLabel: string; onEdit(): void; leading?: ReactNode; trailing?: ReactNode; tooltip?: boolean;
}) {
  return <View style={{ ...row, borderTopWidth: index > 0 ? 1 : 0, borderTopColor: theme.colors.border }}>
    <RnrButton accessibilityLabel={editLabel} onPress={onEdit}
      ref={tooltip && Platform.OS === "web"
        ? (node) => (node as unknown as HTMLElement | null)?.setAttribute("title", editLabel) : undefined}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        ...row, justifyContent: "flex-start", flex: 1, minWidth: 0, gap: leading ? 10 : 16, paddingVertical: 12, paddingHorizontal: 8,
        backgroundColor: hovered || pressed ? theme.colors.surface1 : "transparent",
      })}>
      {leading}
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ ...row, gap: 6 }}>
          {pinned && <Icon name="Pin" size={13} color={theme.colors.accent} />}
          <View style={{ flex: 1, minWidth: 0 }}><ModalText theme={theme} strong={strong}>{title}</ModalText></View>
        </View>
        {!!body && <ModalText theme={theme} muted numberOfLines={2}>{body}</ModalText>}
        {typeof meta === "string" ? <Muted theme={theme}>{meta}</Muted> : meta}
      </View>
      <Icon name="Pencil" size={14} color={theme.colors.foregroundMuted} />
    </RnrButton>
    {trailing}
  </View>;
}

export function Muted({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <ModalText theme={theme} size="caption" muted>{children}</ModalText>;
}

export function Status({ theme, text }: { theme: Theme; text?: string }) {
  const { fontFamily, fontSize } = useUiMetrics();
  return text ? <Text accessibilityRole="alert" style={{ flexShrink: 1, color: theme.colors.statusDanger, fontFamily, fontSize }}>{text}</Text> : null;
}

export function Message({ theme, text }: { theme: Theme; text: string }) {
  return <Alert accessibilityLiveRegion="polite" icon="CircleAlert" iconColor={theme.colors.statusDanger}
    style={{ backgroundColor: theme.colors.surface0 }}>
    <ModalText theme={theme} size="caption">{text}</ModalText>
  </Alert>;
}

export function useFloatingMessage() {
  const toast = useToast();
  return (text: string) => toast.error(text);
}

export function ErrorDescription({ id, text }: { id: string; text: string }) {
  return Platform.OS === "web" ? <Text nativeID={id} style={{ display: "none" }}>{text}</Text> : null;
}
