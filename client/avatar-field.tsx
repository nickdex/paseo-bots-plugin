import { useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { copyText } from "@getpaseo/plugin/client/ui";
import { Image as Thumbnail, Platform, Pressable, View } from "react-native";
import { avatarDimensions, avatarLimit, parseAvatar, type AvatarChange, type LibraryAvatar } from "../shared/avatar";
import type { Bot, Profile } from "../shared/bots";
import type { AssistantData } from "./data";
import { Button, ModalText, Portrait, Status, row, wrapRow, useUiMetrics, type Theme } from "./ui";
import { avatarPrompt } from "./strings";
import { makePack } from "./web-portrait";

export function useAvatarDraft(data: AssistantData, hostId: string, bot?: Bot) {
  const [saved] = useState(bot?.avatar);
  const original = saved?.source ?? saved?.revision;
  const [custom, select] = useState(Boolean(saved));
  const [source, setSource] = useState(original);
  const [tint, color] = useState(saved?.tint);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState<{ revision: string; success: boolean }>();
  const expected = saved?.revision ?? null;
  let change: AvatarChange | undefined;
  if (custom && source && (source !== original || tint !== saved?.tint)) change = { expected, source, tint };
  if (!custom && saved) change = { expected, file: null };
  const preview = useQuery<{ source: string; pack: ReturnType<typeof parseAvatar>; revision: string }>({
    queryKey: ["avatar-source", hostId, source, tint], enabled: custom && !!source && !!tint,
    retry: false, staleTime: Infinity, gcTime: 0,
    placeholderData: (previous) => tint && previous?.source === source ? previous : undefined,
    queryFn: async ({ signal }) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (signal.aborted) throw signal.reason;
      const { avatarJson } = await data.call({ op: "avatar-source", hostId, source: source!, tint });
      if (!avatarJson) throw new Error("AVATAR_INVALID");
      return { source: source!, pack: parseAvatar(avatarJson), revision: source + "-" + tint!.slice(1) };
    },
  });
  function choose(id?: string) {
    if (id === source) return;
    setSource(id);
    color(id === original ? saved?.tint : undefined);
  }
  const pack = tint ? preview.data : undefined;
  const rendered = loaded?.revision === pack?.revision ? loaded?.success : undefined;
  const ready = !tint || (preview.isSuccess && !preview.isPlaceholderData && (Platform.OS !== "web" || rendered));
  return { saved, custom, select, source, choose, tint, color, busy, setBusy, change, pack, setLoaded,
    unavailable: preview.isError || rendered === false,
    blocked: busy || (custom && (!source || (!!change && !ready))) };
}

export function AvatarField({ theme, data, profile, draft, children, pending, hostId }: {
  theme: Theme; data: AssistantData; profile: Profile; draft: ReturnType<typeof useAvatarDraft>;
  children: ReactNode; pending: boolean; hostId?: string;
}) {
  const { target, fontSize, fontFamily } = useUiMetrics();
  const { t } = data;
  const { custom, select, source, choose, busy, setBusy, pack, setLoaded, unavailable } = draft;
  const cache = useQueryClient();
  const queryKey = ["avatar-library", hostId];
  const library = useQuery({
    queryKey, enabled: custom, retry: false, gcTime: 0,
    queryFn: async () => (await data.call({ op: "avatar-library", hostId })).avatars ?? [],
  });
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [copied, setCopied] = useState(false);
  const [guide, setGuide] = useState(false);
  const layers = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const web = Platform.OS === "web" && typeof document !== "undefined";
  const tileSize = Math.max(target, 48);
  const [hovered, setHovered] = useState<string | null>(null);
  const disabled = pending || busy;
  async function read(file: File) {
    setBusy(true);
    setError("");
    try {
      if (file.size > avatarLimit) throw new Error("avatarLarge");
      const json = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      parseAvatar(json);
      const { avatars } = await data.call({ op: "avatar-library", hostId, file: { name: file.name, json } });
      const entry = avatars?.[0];
      if (!entry) throw new Error("AVATAR_INVALID");
      await cache.cancelQueries({ queryKey });
      cache.setQueryData<LibraryAvatar[]>(queryKey, (previous) => [entry, ...(previous ?? [])]);
      choose(entry.id);
      setPrompt("");
    } catch (err) {
      const reason = err instanceof Error ? err.message : "";
      const key = reason === "avatarLarge" || reason === "avatarVersion" || reason === "avatarExternal" ? reason : "avatarInvalid";
      setError(reason.startsWith("avatar") || err instanceof SyntaxError ? t(key) : data.label(err));
    } finally {
      setBusy(false);
    }
  }
  function example() {
    return makePack("square", "#83CBAC", "#15231D", 72);
  }
  async function copy() {
    const { format, version, rig } = example();
    const text = avatarPrompt + "\n" + JSON.stringify({ format, version, rig, layers: { face: "...", eyes: "...", flat: "..." } });
    setPrompt(text);
    try { await copyText(text); setCopied(true); } catch { setCopied(false); }
  }
  async function convert(files: File[]) {
    setBusy(true);
    setError("");
    try {
      if (files.length !== 2) throw new Error();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 256;
      const context = canvas.getContext("2d")!;
      const result = example();
      for (const key of ["face", "eyes"] as const) {
        const file = files.find((item) => item.name.toLowerCase() === key + ".png");
        if (!file || file.size > avatarLimit) throw new Error();
        const url = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        if (!url.startsWith("data:image/png;") || String(avatarDimensions(url)) !== "256,256") throw new Error();
        const image = new Image();
        image.src = url;
        await image.decode();
        context.drawImage(image, 0, 0);
        result.layers[key] = url;
      }
      result.layers.flat = canvas.toDataURL();
      download(parseAvatar(JSON.stringify(result)));
    } catch {
      setError(t("avatarConvertHelp"));
    } finally {
      setBusy(false);
    }
  }
  function download(pack: ReturnType<typeof parseAvatar>) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(pack)], { type: "application/json" }));
    link.download = "avatar.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return <>
    <View style={{ gap: 8 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <ModalText theme={theme} strong size="caption">{t("avatar")}</ModalText>
        {custom && web && <Button theme={theme} quiet compact label={t("avatarCopy")} icon="Copy"
          disabled={disabled} onPress={() => void copy()} />}
      </View>
      <View style={{ ...row, padding: 3, borderRadius: 7, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
        {[false, true].map((value) => <Pressable key={String(value)} accessibilityRole="button" aria-pressed={custom === value}
          accessibilityState={{ selected: custom === value }} disabled={disabled} onPress={() => select(value)}
          style={{ flex: 1, minHeight: target, borderRadius: 5, justifyContent: "center", alignItems: "center",
            backgroundColor: custom === value ? theme.colors.surface2 : "transparent" }}>
          <ModalText theme={theme} strong={custom === value} muted={custom !== value}>{t(value ? "avatarCustom" : "avatarPreset")}</ModalText>
        </Pressable>)}
      </View>
    </View>
    {!custom ? children : <View style={{ gap: 12 }}>
      {library.isLoading && <ModalText theme={theme} muted>{t("loading")}</ModalText>}
      {library.isError && <View style={row}>
        <Status theme={theme} text={data.label(library.error)} />
        <Button theme={theme} quiet label={t("retry")} onPress={() => void library.refetch()} />
      </View>}
      {(web || !!library.data?.length) && <View style={{ ...wrapRow, gap: 4 }}>
        {library.data?.map(({ id, name, thumbnail }) => <Pressable key={id} accessibilityRole="button"
          accessibilityLabel={name} accessibilityState={{ selected: id === source }} disabled={disabled}
          onPress={() => { setError(""); choose(id); }}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
            width: tileSize, height: tileSize, alignItems: "center", justifyContent: "center",
            borderRadius: 8, borderWidth: 2, borderColor: id === source ? theme.colors.accent : "transparent",
            backgroundColor: hovered || pressed ? theme.colors.surface1 : "transparent",
          })}>
          {id === source && pack
            ? <Portrait bot={profile} size={32} custom={pack} onPreview={(success) => setLoaded({ revision: pack.revision, success })} />
            : <Thumbnail source={{ uri: thumbnail }} style={{ width: 32, height: 32 }} />}
        </Pressable>)}
        {web && <View style={{ borderRadius: 8, backgroundColor: theme.colors.surface1 }}>
          <Button theme={theme} iconOnly icon="Upload" label={t("avatarChoose")} tooltip={{ hovered, setHovered }}
            minTouchHeight={tileSize} busy={busy} disabled={disabled || library.isFetching} onPress={() => input.current?.click()} />
        </View>}
      </View>}
      <Status theme={theme} text={error || (unavailable ? t("avatarUnavailable") : "")} />
      {web && <input hidden type="file" accept=".json,application/json" ref={input} onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void read(file);
      }} />}
      {!web && library.data?.length === 0 && <ModalText theme={theme} muted>{t("avatarNative")}</ModalText>}
      {prompt && <>
        <ModalText theme={theme} size="caption">{t(copied ? "avatarCopied" : "avatarManual")}</ModalText>
        <textarea readOnly aria-label={t("avatarCopy")} value={prompt} onFocus={(e) => e.target.select()}
          style={{ fontSize, fontFamily, color: theme.colors.foreground, background: theme.colors.surface1,
            border: "1px solid " + theme.colors.border, borderRadius: 6, padding: 8, height: 104, resize: "vertical" }} />
        <Button theme={theme} quiet label={t("avatarGuide")} onPress={() => setGuide(!guide)} />
        {guide && <>
          <ModalText theme={theme} muted size="caption">{t("avatarLayers")}</ModalText>
          <Button theme={theme} outline label={t("avatarExample")} onPress={() => download(example())} />
          <ModalText theme={theme} muted size="caption">{t("avatarConvertHelp")}</ModalText>
          <input hidden type="file" multiple accept="image/png" ref={layers} onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length) void convert(files);
          }} />
          <Button theme={theme} outline disabled={disabled} label={t("avatarConvert")} onPress={() => layers.current?.click()} />
        </>}
      </>}
    </View>}
  </>;
}
