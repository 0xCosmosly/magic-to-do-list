import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { todoSettings } from "../shared/settings";
import { errorMessage } from "./errors";
import { ModeSlider, todoModeDescription } from "./ModeSlider";

export function TodoSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(todoSettings);
  const [saveFailed, setSaveFailed] = useState(false);
  const [descriptionVisible, setDescriptionVisible] = useState(true);
  const currentMode = settings.status === "ready" ? settings.values.mode : null;

  useEffect(() => {
    setDescriptionVisible(true);
  }, [currentMode]);

  if (settings.status === "loading") {
    return (
      <SettingsSection title="Magic To-Do List">
        <SettingsCard>
          <SettingsRow label="Loading settings…" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid" || settings.status === "error") {
    return (
      <SettingsSection title="Magic To-Do List">
        <SettingsCard>
          <SettingsRow label="Couldn't load settings" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const saveError = saveFailed
    ? settings.saveError
      ? errorMessage(settings.saveError)
      : "Couldn't save Mode."
    : null;

  return (
    <SettingsSection title="Magic To-Do List">
      <SettingsCard>
        <View
          style={{
            paddingHorizontal: 16,
            paddingVertical: 14,
            gap: 8,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.base ?? 14,
              fontWeight: "600",
            }}
          >
            Mode
          </Text>
          <ModeSlider
            value={settings.values.mode}
            disabled={settings.saving}
            theme={theme}
            onChange={(mode) => {
              setSaveFailed(false);
              void settings
                .save({ ...settings.values, mode }, settings.revision)
                .then((ok) => {
                  if (!ok) setSaveFailed(true);
                });
            }}
          />
          {descriptionVisible ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 4,
              }}
            >
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: theme.colors.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 12,
                  lineHeight: 17,
                }}
              >
                {todoModeDescription(settings.values.mode)}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dismiss mode description"
                onPress={() => setDescriptionVisible(false)}
                style={({ pressed }) => ({
                  padding: 2,
                  borderRadius: 5,
                  opacity: pressed ? 0.75 : 1,
                })}
              >
                <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          ) : null}
          {saveError ? (
            <Text
              style={{
                color: theme.colors.statusDanger,
                fontSize: theme.fontSize?.sm ?? 12,
                lineHeight: 17,
              }}
            >
              {saveError}
            </Text>
          ) : null}
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}
