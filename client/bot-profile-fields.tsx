import { AvatarField, type useAvatarDraft } from "./avatar-field";
import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Pressable, View, type TextInput } from "react-native";
import { defaultBotColor, portraitChoices, type Profile } from "../shared/bots";
import { BotAgentSettings } from "./bot-agent-settings";
import { ColorPicker, type ColorValidation } from "./color-picker";
import { swatchOutline } from "./colors";
import type { AssistantData } from "./data";
import { Button, Field, FieldGroup, ModalText, Portrait, wrapRow, useFieldLayout, useUiMetrics, type Theme } from "./ui";

const colors = [
  ["powderGreen", defaultBotColor],
  ["hyacinthPurple", "#C8ADC4"],
  ["lightTangerine", "#FBA414"],
  ["autumnWaveBlue", "#8ABCD1"],
  ["hydrangeaPink", "#EC9BAD"],
  ["ivoryYellow", "#F0D695"],
  ["peridotGreen", "#B2CF87"],
  ["greenVitriol", "#2C9678"],
  ["swallowBlue", "#144A74"],
  ["lightGray", "#DAD4CB"],
] as const;

export function BotProfileFields({ theme, data, avatarDraft, profile, onChange, id, hostId, hostField, roleExtra, pending = data.pending,
  nameError, nameFocusRequest, colorValidation, agentFocusRequest, agentIssue }: {
  theme: Theme; data: AssistantData; profile: Profile; onChange(fields: Partial<Profile>): void;
  id?: string; hostId?: string; hostField?: ReactNode; roleExtra?: ReactNode; pending?: boolean; nameError?: string; nameFocusRequest?: number;
  avatarDraft?: ReturnType<typeof useAvatarDraft>;
  colorValidation?: Ref<ColorValidation>;
  agentFocusRequest?: number;
  agentIssue?: React.ComponentProps<typeof BotAgentSettings>["issue"];
}) {
  const { t } = data;
  const { target } = useUiMetrics();
  const { narrow, onLayout } = useFieldLayout();
  const { name, role, portrait, color, delegationNote, agentConfig } = profile;
  const [customizing, setCustomizing] = useState(false);
  const nameInput = useRef<TextInput>(null);
  useLayoutEffect(() => {
    if (nameFocusRequest) nameInput.current?.focus();
  }, [nameFocusRequest]);
  const column = { flexBasis: narrow ? "100%" as const : 140, flexGrow: 1, flexShrink: 1, minWidth: 0 };
  const custom = avatarDraft?.custom ? avatarDraft : undefined;
  const selectedColor = custom ? custom.tint : color;
  const setColor = (color: string) => custom ? custom.color(color) : onChange({ color });
  const agentSettings = <BotAgentSettings key={hostId} {...{ theme, data, id, hostId, pending }}
    title={roleExtra ? t("mailRunSettings") : undefined} focusRequest={agentFocusRequest} issue={agentIssue} config={agentConfig} onChange={(agentConfig) => onChange({ agentConfig })} />;

  const presets = (
      <View style={{ gap: 8 }}>
        {!avatarDraft && <ModalText theme={theme} strong size="caption">{t("avatar")}</ModalText>}
        <View style={{ ...wrapRow, gap: 4 }}>
          {portraitChoices.map((value) => <Pressable key={value} accessibilityRole="button"
            accessibilityLabel={t(value)} aria-selected={value === portrait} disabled={pending} onPress={() => onChange({ portrait: value })}
            style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
              width: Math.max(target, 48), height: Math.max(target, 48), alignItems: "center", justifyContent: "center", borderRadius: 8, borderWidth: 2,
              borderColor: value === portrait ? theme.colors.accent : "transparent",
              backgroundColor: hovered || pressed ? theme.colors.surface1 : "transparent",
            })}>
            <Portrait bot={{ portrait: value, color }} size={32} />
          </Pressable>)}
        </View>
      </View>
  );
  const palette = (
      <View style={{ gap: 8 }}>
        <ModalText theme={theme} strong size="caption">{t("colors")}</ModalText>
        <View style={{ ...wrapRow, gap: 4 }}>
          {custom && <Pressable accessibilityRole="button" accessibilityLabel={t("avatarOriginal")}
            accessibilityState={{ selected: !selectedColor }} disabled={pending || custom.busy}
            onPress={() => { custom.color(undefined); setCustomizing(false); }}
            style={{ minHeight: target, justifyContent: "center", paddingHorizontal: 8, borderRadius: 8,
              borderColor: selectedColor ? theme.colors.border : theme.colors.accent, borderWidth: selectedColor ? 1 : 2 }}>
            <ModalText theme={theme}>{t("avatarOriginal")}</ModalText>
          </Pressable>}
          {colors.map(([label, value]) => {
            const selected = selectedColor?.toUpperCase() === value;
            const outline = swatchOutline(value, theme.colors.surface2);
            return <Pressable key={value} accessibilityRole="button" accessibilityLabel={t(label)}
              accessibilityState={{ selected }} aria-pressed={selected} disabled={pending || custom?.busy} onPress={() => { setColor(value); setCustomizing(false); }}
              style={{ width: target, height: target, alignItems: "center", justifyContent: "center",
                borderRadius: target / 2, borderWidth: 2, borderColor: selected ? theme.colors.accent : "transparent" }}>
              <View style={{ width: 22, height: 22, backgroundColor: value, borderRadius: 11,
                borderWidth: selected ? 2 : outline ? 1 : 0, borderColor: selected ? theme.colors.accent : outline }} />
            </Pressable>;
          })}
          <Button {...{ theme }} label={t("customColor")} icon="Palette" iconOnly disabled={pending || custom?.busy} onPress={() => setCustomizing(!customizing)} />
          {custom?.tint && !colors.some(([, value]) => value === selectedColor) &&
            <ModalText theme={theme} size="caption">{custom.tint}</ModalText>}
        </View>
        {customizing && !pending && <ColorPicker key={custom?.source} theme={theme} color={selectedColor ?? color} onChange={setColor} validationRef={colorValidation}
          labels={{ field: t("colorField"), hue: t("colorHue"), hex: t("colorHex"), invalidHex: t("invalidColorHex") }} />}
      </View>
  );

  return <View style={{ gap: 16 }} onLayout={onLayout}>
    <FieldGroup {...{ theme, narrow }}>
      <View style={{ ...wrapRow, alignItems: "flex-start", columnGap: 10, rowGap: 12 }}>
        <View style={column}>
          <Field theme={theme} label={t("name")} placeholder={t("namePlaceholder")} value={name}
            onChangeText={(name) => onChange({ name })} inputRef={nameInput} error={nameError}
            errorMessage={agentFocusRequest !== undefined} editable={!pending} maxLength={80} />
        </View>
        {hostField && <View style={[column, { gap: 8 }]}>
          <ModalText theme={theme} strong size="caption">{t("host")}</ModalText>
          {hostField}
        </View>}
      </View>
      {agentFocusRequest !== undefined && agentSettings}
      {avatarDraft ? <AvatarField key={hostId} {...{ theme, data, profile, pending, hostId }} draft={avatarDraft}>
        {presets}
      </AvatarField> : presets}
      {(!custom || custom.source) && palette}
    </FieldGroup>
    <FieldGroup {...{ theme, narrow }}>
      <Field {...{ theme }} label={t("instructions")} placeholder={t("instructionsPlaceholder")} value={role} onChangeText={(role) => onChange({ role })} editable={!pending} multiline maxLength={16_000} />
      {roleExtra}
      <Field {...{ theme }} label={t("delegationNote")} placeholder={t("delegationNotePlaceholder")}
        value={delegationNote ?? ""} onChangeText={(delegationNote) => onChange({ delegationNote })} editable={!pending} maxLength={120} />
    </FieldGroup>
    {agentFocusRequest === undefined && agentSettings}
  </View>;
}
