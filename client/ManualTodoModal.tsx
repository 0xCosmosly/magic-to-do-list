import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { addTodoErrorMessage } from "./errors";

/**
 * Manual-mode add form: the user types the todo title and summary themselves.
 * No AI copy generation or provider call is involved.
 */
export function ManualTodoModal({
  open,
  theme,
  onClose,
  onSubmit,
}: {
  open: boolean;
  theme: PluginTheme;
  onClose(): void;
  onSubmit(title: string, summary: string): Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) return;
    setTitle("");
    setSummary("");
    setSaving(false);
    setError(null);
  }, [open]);

  const styles = useMemo(
    () => ({
      description: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        lineHeight: 17,
      },
      field: {
        gap: 5,
      },
      label: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        fontSize: theme.fontSize?.base ?? 14,
        lineHeight: 19,
      },
      summaryInput: {
        minHeight: 72,
        textAlignVertical: "top" as const,
      },
      error: {
        color: theme.colors.statusDanger,
        fontSize: theme.fontSize?.sm ?? 12,
        lineHeight: 17,
      },
      footer: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      cancelButton: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
      },
      cancelText: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      saveButton: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      saveButtonDisabled: {
        opacity: 0.5,
      },
      saveText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      pressed: {
        opacity: 0.75,
      },
    }),
    [theme],
  );

  if (!open) return null;

  async function save() {
    const trimmedTitle = title.trim();
    const trimmedSummary = summary.trim();
    if (saving || !trimmedTitle) return;
    setSaving(true);
    setError(null);
    try {
      await onSubmit(trimmedTitle, trimmedSummary);
      setTitle("");
      setSummary("");
      onClose();
    } catch (caught) {
      setError(addTodoErrorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title="Add to-do"
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <Modal.Content>
        <Text style={styles.description}>
          Manual mode: type the todo title and summary yourself. Nothing is generated
          automatically.
        </Text>
        <View style={styles.field}>
          <Text style={styles.label}>Title</Text>
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder="Todo title"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoFocus
            editable={!saving}
            returnKeyType="next"
            accessibilityLabel="Todo title"
            style={styles.input}
          />
        </View>
        <View style={styles.field}>
          <Text style={styles.label}>Summary</Text>
          <TextInput
            value={summary}
            onChangeText={setSummary}
            placeholder="What to come back to"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!saving}
            multiline
            accessibilityLabel="Todo summary"
            style={[styles.input, styles.summaryInput]}
          />
        </View>
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <View style={styles.footer}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel adding todo"
            disabled={saving}
            onPress={onClose}
            style={({ pressed }) => [styles.cancelButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.cancelText}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save todo"
            accessibilityState={{ disabled: saving || !title.trim(), busy: saving }}
            disabled={saving || !title.trim()}
            onPress={() => void save()}
            style={({ pressed }) => [
              styles.saveButton,
              saving || !title.trim() ? styles.saveButtonDisabled : null,
              pressed ? styles.pressed : null,
            ]}
          >
            <Text style={styles.saveText}>{saving ? "Saving…" : "Save"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
