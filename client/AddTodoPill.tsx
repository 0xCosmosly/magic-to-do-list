import {
  useComposers,
  useRpc,
  useSettings,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { todoSettings } from "../shared/settings";
import { addTodoFromLatestRpc } from "../shared/todos";
import { TodoDockBridge } from "./TodoDock";
import { addTodoErrorMessage } from "./errors";
import { ManualTodoModal } from "./ManualTodoModal";
import { detectStagedProviderSwitch } from "./web";

export function AddTodoPill({
  agentId,
  workspaceId,
  host,
  layout,
  theme,
}: PluginComposerPillItemProps) {
  const [busy, setBusy] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const addLatest = useRpc(addTodoFromLatestRpc);
  const toast = useToast();
  const settings = useSettings(todoSettings);
  const manual = settings.status === "ready" && settings.values.mode === "manual";
  // Paseo caches one composer object per agent state, so identity tells us whether this
  // composer pill belongs to the chat currently focused on screen.
  const focusedComposer = useComposers({ focused: true })[0] ?? null;
  const ownComposer = useComposers({ agentId })[0] ?? null;
  const chatFocused = focusedComposer !== null && ownComposer !== null && focusedComposer === ownComposer;

  async function add() {
    if (busy) return;
    setBusy(true);
    try {
      const providerSwitch = detectStagedProviderSwitch(agentId);
      await addLatest({
        agentId,
        workspaceId,
        ...(providerSwitch ? { providerSwitch } : {}),
      });
      toast.show("Added to Magic To-Do List", { variant: "success" });
    } catch (error) {
      toast.error(addTodoErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <TodoDockBridge
        hostId={host.id}
        compact={layout.compact}
        foregroundWorkspaceId={workspaceId}
        source="pill"
        focusedChat={chatFocused}
      />
      <ComposerPill
        icon="ListPlus"
        label={busy ? "Adding…" : "Add to-do"}
        title={
          manual
            ? "Type a todo title and summary in Magic To-Do List"
            : "Add the latest chat bookmark to Magic To-Do List"
        }
        disabled={busy}
        onPress={() => {
          if (manual) {
            setManualOpen(true);
            return;
          }
          void add();
        }}
      />
      <ManualTodoModal
        open={manualOpen}
        theme={theme}
        onClose={() => setManualOpen(false)}
        onSubmit={async (title, summary) => {
          await addLatest({ agentId, workspaceId, title, summary, manual: true });
          toast.show("Added to Magic To-Do List", { variant: "success" });
        }}
      />
    </>
  );
}
