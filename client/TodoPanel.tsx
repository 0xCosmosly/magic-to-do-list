import {
  useRpc,
  useSettings,
  useSubscription,
  useWorkspaceLayout,
  type PluginWorkspaceLayoutState,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Platform,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { todoSettings, type TodoMode } from "../shared/settings";
import { splitTodoChatName, titleHasChatName } from "../shared/title";
import { todoPreferencesWatch } from "../shared/sync";
import {
  addTodoFromLatestRpc,
  clearCompletedRpc,
  rankTodosByImportanceRpc,
  removeTodoRpc,
  resolveRevealTargetRpc,
  restoreClearedRpc,
  todosWatch,
  updateTodoRpc,
  type ChatTodo,
  type TodoTag,
} from "../shared/todos";
import { addTodoErrorMessage, errorMessage } from "./errors";
import { ManualTodoModal } from "./ManualTodoModal";
import { ModeSlider, todoModeDescription } from "./ModeSlider";
import { openTodoSettings } from "./settings-opener";
import { suppressNextExplorerHide, TodoDockBridge } from "./TodoDock";
import { TodoSpinner } from "./TodoSpinner";
import { detectStagedProviderSwitch, revealMoment } from "./web";

const TODO_TAG_LABELS: Record<TodoTag, string> = {
  complete: "Complete",
  action_needed: "Action Needed",
  review: "Review",
};

// Distinct colors for each priority tag: Complete green, Action Needed orange,
// Review blue. The Auto Mode sparkle badge stays neutral grey via theme colors.
const TODO_TAG_COLORS: Record<TodoTag, string> = {
  complete: "#16a34a",
  action_needed: "#ea580c",
  review: "#2563eb",
};

const AUTO_TYPING_WINDOW_MS = 4000;
const NATIVE_TOAST_UPDATE_KEY = "chat-todos-bookmark-reveal";

// Paseo's built-in toast accepts richer runtime options than the plugin's
// narrow public toast type: a React node icon and a stable update key so the
// same native toast can move from waiting to done.
type NativeToastOptions = {
  variant?: "default" | "info" | "success" | "warning" | "error";
  durationMs?: number;
  icon?: ReactNode;
  updateKey?: string;
};
type NativeToastApi = {
  show(message: ReactNode, options?: NativeToastOptions): void;
  error(message: string): void;
};
const IMPORTANCE_RANK_CACHE_LIMIT = 24;
const importanceRankCache = new Map<string, Record<string, number>>();
const importanceRankInFlight = new Map<string, Promise<Record<string, number>>>();
/** Failed background rankings stay parked until the user asks again or the open list changes. */
const importanceRankFailures = new Map<string, number>();

// Shared across every mounted workspace panel so a freshly mounted workspace
// (for example after Paseo's workspace deck evicts/recreates one) paints the
// same content immediately instead of flashing Loading and default controls.
let lastTodosSnapshot: ChatTodo[] | null = null;
let lastChatNameInTitleSnapshot = true;
let lastReadyMode: TodoMode | null = null;
let lastSeenPanelMode: TodoMode | null = null;
const startedAutoTypingKeys = new Set<string>();

type PanelUiState = {
  sortMode: "recent" | "importance";
  completedOpen: boolean;
  modeDescriptionVisible: boolean;
};

let panelUiState: PanelUiState = {
  sortMode: "recent",
  completedOpen: true,
  modeDescriptionVisible: true,
};
const panelUiListeners = new Set<() => void>();

function updatePanelUi(patch: Partial<PanelUiState>): void {
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof PanelUiState>) {
    if (panelUiState[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  panelUiState = { ...panelUiState, ...patch };
  for (const listener of panelUiListeners) listener();
}

function subscribePanelUi(listener: () => void): () => void {
  panelUiListeners.add(listener);
  return () => {
    panelUiListeners.delete(listener);
  };
}

function usePanelUi(): PanelUiState {
  return useSyncExternalStore(
    subscribePanelUi,
    () => panelUiState,
    () => panelUiState,
  );
}

function trimImportanceCache<V>(cache: Map<string, V>): void {
  while (cache.size > IMPORTANCE_RANK_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function rememberImportanceRank(signature: string, order: Record<string, number>): void {
  importanceRankFailures.delete(signature);
  importanceRankCache.delete(signature);
  importanceRankCache.set(signature, order);
  trimImportanceCache(importanceRankCache);
}

function rememberImportanceFailure(signature: string): void {
  importanceRankFailures.delete(signature);
  importanceRankFailures.set(signature, Date.now());
  trimImportanceCache(importanceRankFailures);
}

/**
 * Shares one ranking request per open-list signature across every mounted
 * workspace panel (and ignores the focused chat, which does not change the
 * global order). This keeps switching threads from restarting the helper.
 */
function rankImportanceShared(
  signature: string,
  request: () => Promise<{ order?: string[] }>,
): Promise<Record<string, number>> {
  const existing = importanceRankInFlight.get(signature);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(request)
    .then((result) => {
      const order: Record<string, number> = {};
      for (const [index, id] of (result.order ?? []).entries()) order[id] = index;
      rememberImportanceRank(signature, order);
      return order;
    })
    .catch((error: unknown) => {
      rememberImportanceFailure(signature);
      throw error;
    })
    .finally(() => {
      if (importanceRankInFlight.get(signature) === promise) {
        importanceRankInFlight.delete(signature);
      }
    });
  importanceRankInFlight.set(signature, promise);
  return promise;
}

function shouldTypeNewAutoTodo(todo: ChatTodo): boolean {
  if (todo.origin !== "auto" || todo.done || todo.clearedAt) return false;
  const created = Date.parse(todo.createdAt);
  return Number.isFinite(created) && Date.now() - created < AUTO_TYPING_WINDOW_MS;
}

function autoTypingKey(todo: ChatTodo): string {
  const anchor = todo.anchor;
  return `${todo.id}:${anchor.turnId ?? ""}:${anchor.seqStart ?? ""}:${anchor.messageId ?? ""}`;
}

/** Claim the one-time typewriter for this auto todo/anchor across all panels. */
function claimAutoTyping(todo: ChatTodo): boolean {
  const key = autoTypingKey(todo);
  if (startedAutoTypingKeys.has(key)) return false;
  if (startedAutoTypingKeys.size > 500) startedAutoTypingKeys.clear();
  startedAutoTypingKeys.add(key);
  return true;
}

function useReduceMotion(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let mounted = true;
    const update = (value: boolean) => {
      if (mounted) setEnabled(value);
    };
    if (typeof AccessibilityInfo.isReduceMotionEnabled === "function") {
      void AccessibilityInfo.isReduceMotionEnabled()
        .then(update)
        .catch(() => update(false));
    } else {
      update(false);
    }
    const subscription =
      typeof AccessibilityInfo.addEventListener === "function"
        ? AccessibilityInfo.addEventListener("reduceMotionChanged", update)
        : undefined;
    return () => {
      mounted = false;
      subscription?.remove();
    };
  }, []);

  return enabled;
}

function timeLabel(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  const diff = Math.max(0, Date.now() - timestamp);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

function focusedAgentIdForState(state: PluginWorkspaceLayoutState): string | null {
  const focused = state.tabs.find((tab) => tab.id === state.focusedTabId);
  if (focused?.panelId === "paseo/agent" && typeof focused.params.agentId === "string") {
    return focused.params.agentId;
  }
  const pane = state.panes.find((candidate) => candidate.id === state.focusedPaneId);
  const active = state.tabs.find((tab) => tab.id === pane?.activeTabId);
  if (active?.panelId === "paseo/agent" && typeof active.params.agentId === "string") {
    return active.params.agentId;
  }
  return null;
}

export function TodoPanel({
  theme,
  layout,
  workspaceId,
  navigation,
  host,
}: PluginWorkspacePanelProps) {
  const [todos, setTodos] = useState<ChatTodo[] | null>(() => lastTodosSnapshot);
  const [clearing, setClearing] = useState(false);
  const [chatNameInTitle, setChatNameInTitle] = useState(() => lastChatNameInTitleSnapshot);
  const [optimisticTodoStatus, setOptimisticTodoStatus] = useState<Record<string, boolean>>({});
  const { sortMode, completedOpen, modeDescriptionVisible } = usePanelUi();
  const [importanceRank, setImportanceRank] = useState<{
    signature: string;
    order: Record<string, number>;
  } | null>(null);
  const [rankRequest, setRankRequest] = useState<string | null>(null);
  const [rankAttempt, setRankAttempt] = useState(0);
  const [importanceLoadingSignature, setImportanceLoadingSignature] = useState<string | null>(
    null,
  );
  const inFlightRankRef = useRef<string | null>(null);
  const revealRequestRef = useRef(0);
  const focusedAgentIdRef = useRef<string | null>(null);
  const onSelectModeRef = useRef<(nextMode: TodoMode) => Promise<void>>(async () => {});
  const sortModeRef = useRef<"recent" | "importance">("recent");
  sortModeRef.current = sortMode;
  const reduceMotion = useReduceMotion();
  const toast = useToast() as unknown as NativeToastApi;
  const clearCompleted = useRpc(clearCompletedRpc);
  const rankImportance = useRpc(rankTodosByImportanceRpc);
  const resolveRevealTarget = useRpc(resolveRevealTargetRpc);
  const settingsState = useSettings(todoSettings);
  if (settingsState.status === "ready") lastReadyMode = settingsState.values.mode;
  const mode: TodoMode =
    settingsState.status === "ready"
      ? settingsState.values.mode
      : (lastReadyMode ?? "full_auto");
  const modeDisabled =
    settingsState.status === "ready"
      ? settingsState.saving
      : !(settingsState.status === "loading" && lastReadyMode !== null);

  // Re-show the mode description whenever the mode changes, including changes
  // made from the settings screen or another device. Initial load and panel
  // remounts keep a previous dismissal for the same mode.
  useEffect(() => {
    if (lastSeenPanelMode !== null && lastSeenPanelMode !== mode) {
      updatePanelUi({ modeDescriptionVisible: true });
    }
    lastSeenPanelMode = mode;
  }, [mode]);

  const subscription = useSubscription(todosWatch, {}, (event) => {
    lastTodosSnapshot = event.todos;
    setTodos(event.todos);
  });

  useSubscription(todoPreferencesWatch, {}, (event) => {
    lastChatNameInTitleSnapshot = event.preferences.useChatNameInTitle;
    setChatNameInTitle(event.preferences.useChatNameInTitle);
  });

  useEffect(() => {
    if (todos === null) return;
    setOptimisticTodoStatus((previous) => {
      const ids = Object.keys(previous);
      if (ids.length === 0) return previous;
      let changed = false;
      const next = { ...previous };
      for (const id of ids) {
        const serverTodo = todos.find((todo) => todo.id === id);
        if (!serverTodo) {
          delete next[id];
          changed = true;
          continue;
        }
        const serverCompleted = serverTodo.done || Boolean(serverTodo.clearedAt);
        if (serverCompleted === previous[id]) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [todos]);

  function setOptimisticStatus(id: string, completed: boolean | null) {
    setOptimisticTodoStatus((previous) => {
      if (completed === null) {
        if (!(id in previous)) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      }
      if (previous[id] === completed) return previous;
      return { ...previous, [id]: completed };
    });
  }

  // Track the focused chat without re-rendering the whole panel on every chat
  // switch; only the tiny add-control and hint components subscribe to it.
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  useEffect(() => {
    const syncFocusedAgent = () => {
      try {
        focusedAgentIdRef.current = focusedAgentIdForState(workspaceLayout.get());
      } catch {
        focusedAgentIdRef.current = null;
      }
    };
    syncFocusedAgent();
    return workspaceLayout.subscribe(syncFocusedAgent);
  }, [workspaceId, workspaceLayout]);

  useEffect(() => {
    if (subscription.status === "error" && todos === null) {
      // The error state is rendered below; keep the latest list when possible.
    }
  }, [subscription.status, todos]);

  const styles = useMemo(
    () => ({
      panel: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingHorizontal: layout.compact ? 12 : 14,
        paddingTop: layout.compact ? 12 : 14,
        paddingBottom: 8,
      },
      headerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
      },
      heading: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.lg ?? 17,
        fontWeight: "600" as const,
      },
      muted: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.base ?? 14,
        lineHeight: 18,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      pressed: {
        opacity: 0.75,
      },
      settingsButton: {
        padding: 4,
        borderRadius: 6,
      },
      modeBlock: {
        marginHorizontal: layout.compact ? 12 : 14,
        marginBottom: 10,
        gap: 6,
      },
      sortRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginHorizontal: layout.compact ? 12 : 14,
        marginBottom: 8,
      },
      sortLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      sortOptions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
      },
      sortOption: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      sortOptionLoading: {
        width: 12,
        height: 12,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      sortOptionSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      sortOptionText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
        lineHeight: 13,
      },
      sortOptionTextSelected: {
        color: theme.colors.foreground,
      },
      autoLabel: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      hint: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        lineHeight: 17,
        marginHorizontal: layout.compact ? 12 : 14,
        marginBottom: 10,
      },
      modeDescriptionRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 4,
        marginHorizontal: layout.compact ? 12 : 14,
        marginBottom: 10,
      },
      modeDescriptionText: {
        flex: 1,
        minWidth: 0,
        marginHorizontal: 0,
        marginBottom: 0,
      },
      modeDescriptionDismiss: {
        padding: 2,
        borderRadius: 5,
      },
      list: {
        paddingHorizontal: layout.compact ? 12 : 14,
        paddingBottom: 14,
        gap: 6,
      },
      sectionLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
        marginTop: 8,
        marginBottom: 2,
      },
      sectionToggle: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingVertical: 3,
        paddingRight: 6,
      },
      sectionChevron: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      empty: {
        paddingHorizontal: layout.compact ? 12 : 14,
        paddingVertical: 18,
        gap: 6,
      },
      emptyTitle: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.base ?? 14,
        fontWeight: "600" as const,
      },
      loadingRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: 18,
      },
      loadingText: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
      },
      clearButton: {
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 6,
      },
      clearText: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: theme.fontSize?.sm ?? 12,
        marginHorizontal: layout.compact ? 12 : 14,
        marginBottom: 10,
      },
    }),
    [theme, layout.compact],
  );

  async function onSelectMode(nextMode: TodoMode) {
    if (settingsState.status !== "ready") {
      if (settingsState.status === "error" || settingsState.status === "invalid") {
        toast.error(errorMessage(settingsState.error));
      }
      return;
    }
    if (settingsState.saving || nextMode === settingsState.values.mode) return;
    updatePanelUi({ modeDescriptionVisible: true });
    const ok = await settingsState.save(
      { ...settingsState.values, mode: nextMode },
      settingsState.revision,
    );
    if (!ok) {
      toast.error(
        settingsState.saveError
          ? errorMessage(settingsState.saveError)
          : "Couldn't save Mode.",
      );
    }
  }

  onSelectModeRef.current = onSelectMode;
  const handleSelectMode = useCallback((nextMode: TodoMode) => {
    updatePanelUi({ modeDescriptionVisible: true });
    void onSelectModeRef.current(nextMode);
  }, []);

  async function onClearCompleted() {
    if (clearing) return;
    setClearing(true);
    try {
      await clearCompleted({});
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setClearing(false);
    }
  }

  async function revealTodo(todo: ChatTodo) {
    const anchor = todo.anchor;
    let ids = anchor.domIds;
    let role = anchor.role;
    let turnId = anchor.turnId;
    let seq = anchor.seqStart;
    let promptSeq = anchor.promptSeq;
    if (anchor.role === "tool" && anchor.turnId) {
      try {
        const resolved = await Promise.race([
          resolveRevealTarget({
            agentId: anchor.agentId,
            role: anchor.role,
            ...(anchor.turnId ? { turnId: anchor.turnId } : {}),
            ...(anchor.messageId ? { messageId: anchor.messageId } : {}),
            ...(anchor.callId ? { callId: anchor.callId } : {}),
            ...(anchor.epoch ? { epoch: anchor.epoch } : {}),
            ...(anchor.seqStart !== undefined ? { seqStart: anchor.seqStart } : {}),
            ...(anchor.seqEnd !== undefined ? { seqEnd: anchor.seqEnd } : {}),
            ...(anchor.promptSeq !== undefined ? { promptSeq: anchor.promptSeq } : {}),
          }),
          new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), 2500);
          }),
        ]);
        const target = resolved?.target;
        if (target) {
          ids = target.domIds;
          role = target.role;
          turnId = target.turnId ?? turnId;
          seq = target.seq ?? seq;
          promptSeq = target.promptSeq ?? promptSeq;
        }
      } catch {
        // Fall back to the stored anchor row.
      }
    }
    return revealMoment({
      ids,
      agentId: anchor.agentId,
      role,
      turnId,
      seq,
      promptSeq,
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.accent,
    });
  }

  function openTodo(todo: ChatTodo) {
    const focusedAgentId = focusedAgentIdRef.current;
    const anchor = todo.anchor;
    const targetServerId = anchor.serverId ?? undefined;
    const otherHost = Boolean(targetServerId && targetServerId !== host.id);
    if (
      anchor.agentId !== focusedAgentId ||
      (anchor.workspaceId && anchor.workspaceId !== workspaceId) ||
      otherHost
    ) {
      if (!navigation) {
        toast.error("Couldn't open this chat: open it from the workspace list first.");
        return;
      }
      // Following a bookmark to another chat closes the phone's Explorer overlay to show
      // that chat; don't mistake that navigation for the user closing the Todo list.
      if (layout.compact) suppressNextExplorerHide();
      // Don't pass focusHost: Paseo implements that as a single-host sidebar
      // filter, which hides all projects from the other computer. Passing the
      // anchor's serverId is what lets synced todos open their owning host.
      navigation.openAgent({
        agentId: anchor.agentId,
        ...(targetServerId ? { serverId: targetServerId } : {}),
      });
    }
    const showProgress = layout.platform === "web";
    const request = (revealRequestRef.current += 1);
    if (showProgress) {
      toast.show("Opening bookmark…", {
        variant: "info",
        durationMs: 15000,
        icon: <TodoSpinner color="#60a5fa" size={18} />,
        updateKey: NATIVE_TOAST_UPDATE_KEY,
      });
    }
    void revealTodo(todo).then(
      (found) => {
        if (!showProgress || request !== revealRequestRef.current) return;
        if (found) {
          toast.show("Bookmark opened", {
            variant: "success",
            durationMs: 1600,
            updateKey: NATIVE_TOAST_UPDATE_KEY,
          });
          return;
        }
        toast.show("Couldn't scroll to this bookmark.", {
          variant: "info",
          durationMs: 3000,
          updateKey: NATIVE_TOAST_UPDATE_KEY,
        });
      },
      () => {
        if (!showProgress || request !== revealRequestRef.current) return;
        toast.show("Couldn't scroll to this bookmark.", {
          variant: "info",
          durationMs: 3000,
          updateKey: NATIVE_TOAST_UPDATE_KEY,
        });
      },
    );
  }

  const allTodos = (todos ?? []).map((todo) => {
    const desired = optimisticTodoStatus[todo.id];
    if (desired === undefined) return todo;
    if (desired) {
      if (todo.done || todo.clearedAt) return todo;
      return {
        ...todo,
        done: true,
        completedAt: todo.completedAt ?? new Date().toISOString(),
      };
    }
    if (!todo.done && !todo.clearedAt) return todo;
    return {
      ...todo,
      done: false,
      clearedAt: undefined,
      completedAt: undefined,
      origin: todo.clearedAt ? ("manual" as const) : todo.origin,
    };
  });
  const recentOpenTodos = allTodos.filter((todo) => !todo.done && !todo.clearedAt);
  const openSignature = recentOpenTodos
    .map((todo) => `${todo.id}:${todo.updatedAt}:${todo.tag ?? ""}`)
    .join("|");
  const activeRank =
    (importanceRank && importanceRank.signature === openSignature ? importanceRank.order : null) ??
    importanceRankCache.get(openSignature) ??
    null;
  const prefetchImportance = settingsState.status === "ready" && mode !== "manual";
  const importanceLoading =
    openSignature.length > 0 && importanceLoadingSignature === openSignature;
  const openTodos =
    sortMode === "importance" && activeRank && recentOpenTodos.length > 1
      ? recentOpenTodos
          .map((todo, index) => ({ todo, index }))
          .sort((left, right) => {
            const leftRank = activeRank[left.todo.id] ?? Number.MAX_SAFE_INTEGER;
            const rightRank = activeRank[right.todo.id] ?? Number.MAX_SAFE_INTEGER;
            if (leftRank !== rightRank) return leftRank - rightRank;
            return left.index - right.index;
          })
          .map((entry) => entry.todo)
      : recentOpenTodos;
  const clearedTodos = allTodos.filter((todo) => Boolean(todo.clearedAt));
  const doneTodos = allTodos.filter((todo) => todo.done && !todo.clearedAt);
  // Auto-cleared items are shown as completed alongside manually checked ones,
  // newest completion first.
  const completedTodos = [...doneTodos, ...clearedTodos].sort((a, b) => {
    const aTime = Date.parse(a.completedAt ?? a.clearedAt ?? a.updatedAt ?? a.createdAt);
    const bTime = Date.parse(b.completedAt ?? b.clearedAt ?? b.updatedAt ?? b.createdAt);
    return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
  });
  // Render open and completed cards in one keyed array so a card keeps its
  // component instance (and can animate) when it moves between sections.
  type TodoRow =
    | { kind: "todo"; key: string; todo: ChatTodo }
    | { kind: "completedHeader"; key: string };
  const rows: TodoRow[] = [
    ...openTodos.map((todo) => ({ kind: "todo" as const, key: todo.id, todo })),
    ...(completedTodos.length > 0
      ? [
          { kind: "completedHeader" as const, key: "__completed_header__" },
          ...(completedOpen
            ? completedTodos.map((todo) => ({ kind: "todo" as const, key: todo.id, todo }))
            : []),
        ]
      : []),
  ];

  useEffect(() => {
    if (sortMode === "importance" && !prefetchImportance && openSignature) {
      setRankRequest(openSignature);
    }
  }, [sortMode, openSignature, prefetchImportance]);

  useEffect(() => {
    if (!openSignature) {
      inFlightRankRef.current = null;
      setImportanceLoadingSignature(null);
      return;
    }
    const manualRequest = !prefetchImportance && rankRequest === openSignature;
    const eligible = prefetchImportance || manualRequest;
    if (!eligible) {
      inFlightRankRef.current = null;
      setImportanceLoadingSignature(null);
      return;
    }
    if (recentOpenTodos.length <= 1) {
      inFlightRankRef.current = null;
      setImportanceRank(null);
      setImportanceLoadingSignature(null);
      return;
    }
    const cached = importanceRankCache.get(openSignature);
    if (cached) {
      setImportanceRank((previous) =>
        previous?.signature === openSignature ? previous : { signature: openSignature, order: cached },
      );
      setImportanceLoadingSignature(null);
      return;
    }
    if (importanceRank?.signature === openSignature) {
      rememberImportanceRank(openSignature, importanceRank.order);
      setImportanceLoadingSignature(null);
      return;
    }
    if (!manualRequest && importanceRankFailures.has(openSignature)) {
      inFlightRankRef.current = null;
      setImportanceLoadingSignature(null);
      return;
    }
    let cancelled = false;
    inFlightRankRef.current = openSignature;
    setImportanceLoadingSignature(openSignature);
    const requestAgentId = focusedAgentIdRef.current;
    void rankImportanceShared(openSignature, () =>
      rankImportance({
        ...(requestAgentId ? { agentId: requestAgentId } : {}),
        workspaceId,
      }),
    )
      .then((order) => {
        if (cancelled) return;
        setImportanceRank({ signature: openSignature, order });
        if (inFlightRankRef.current === openSignature) inFlightRankRef.current = null;
        setImportanceLoadingSignature((current) =>
          current === openSignature ? null : current,
        );
      })
      .catch((error) => {
        if (cancelled) return;
        if (inFlightRankRef.current === openSignature) inFlightRankRef.current = null;
        setImportanceLoadingSignature((current) =>
          current === openSignature ? null : current,
        );
        if (sortModeRef.current === "importance") {
          const message = errorMessage(error);
          toast.error(
            /^couldn't sort by importance/i.test(message)
              ? message
              : `Couldn't sort by importance: ${message}`,
          );
          setImportanceRank(null);
          updatePanelUi({ sortMode: "recent" });
        }
      });
    return () => {
      cancelled = true;
      if (inFlightRankRef.current === openSignature) inFlightRankRef.current = null;
    };
  }, [prefetchImportance, rankRequest, rankAttempt, openSignature, workspaceId]);

  function chooseSortMode(nextMode: "recent" | "importance") {
    if (nextMode === "importance") {
      const ready =
        (importanceRank?.signature === openSignature && Boolean(importanceRank.order)) ||
        importanceRankCache.has(openSignature);
      if (!ready) {
        // An explicit click retries a previously failed background ranking.
        importanceRankFailures.delete(openSignature);
        if (!prefetchImportance) setRankRequest(openSignature);
        if (inFlightRankRef.current !== openSignature) {
          setRankAttempt((attempt) => attempt + 1);
        }
      }
    }
    updatePanelUi({ sortMode: nextMode });
  }

  return (
    <View style={styles.panel}>
      <TodoDockBridge
        hostId={host.id}
        compact={layout.compact}
        foregroundWorkspaceId={workspaceId}
        source="panel"
      />
      <View style={styles.header}>
        <Text style={styles.heading}>Magic To-Do List</Text>
        <View style={styles.headerActions}>
          <Text style={styles.muted}>
            {todos === null ? "Loading…" : `${openTodos.length} open`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open Magic To-Do List settings"
            onPress={() => void openTodoSettings()}
            style={({ pressed }) => [styles.settingsButton, pressed ? styles.pressed : null]}
          >
            <Icon name="Settings" size={18} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      <TodoAddControl
        theme={theme}
        compact={layout.compact}
        workspaceId={workspaceId}
        mode={mode}
      />

      <View style={styles.modeBlock}>
        <Text style={styles.autoLabel}>Mode</Text>
        <ModeSlider
          value={mode}
          disabled={modeDisabled}
          theme={theme}
          measureKey="panel"
          onChange={handleSelectMode}
        />
      </View>

      <TodoFocusHint theme={theme} compact={layout.compact} workspaceId={workspaceId} />
      {modeDescriptionVisible ? (
        <View style={styles.modeDescriptionRow}>
          <Text style={[styles.hint, styles.modeDescriptionText]}>{todoModeDescription(mode)}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss mode description"
            onPress={() => updatePanelUi({ modeDescriptionVisible: false })}
            style={({ pressed }) => [
              styles.modeDescriptionDismiss,
              pressed ? styles.pressed : null,
            ]}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      <View style={styles.sortRow}>
        <Text style={styles.sortLabel}>Sort</Text>
        <View style={styles.sortOptions}>
          {(
            [
              { value: "recent", label: "Recent" },
              { value: "importance", label: "Importance" },
            ] as const
          ).map((option) => {
            const selected = sortMode === option.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityLabel={`Sort by ${option.label}`}
                accessibilityState={{ selected }}
                onPress={() => chooseSortMode(option.value)}
                style={({ pressed }) => [
                  styles.sortOption,
                  selected ? styles.sortOptionSelected : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text
                  style={[
                    styles.sortOptionText,
                    selected ? styles.sortOptionTextSelected : null,
                  ]}
                >
                  {option.label}
                </Text>
                {option.value === "importance" && importanceLoading ? (
                  <View
                    accessible
                    accessibilityLabel="Loading importance ranking"
                    style={styles.sortOptionLoading}
                  >
                    <TodoSpinner color={theme.colors.foregroundMuted} size={12} />
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>

      {subscription.status === "error" && todos === null ? (
        <Text style={styles.errorText}>{subscription.error.message}</Text>
      ) : todos === null ? (
        <View style={styles.loadingRow}>
          <TodoSpinner color={theme.colors.foregroundMuted} />
          <Text style={styles.loadingText}>Loading…</Text>
        </View>
      ) : openTodos.length === 0 && completedTodos.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>No saved todos yet</Text>
          <Text style={styles.hint}>
            Type /todo in the composer or click Add to-do to save this chat.
          </Text>
        </View>
      ) : (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.list}>
          {rows.map((row) => (
            <SlidingRow key={row.key} reduceMotion={reduceMotion}>
              {row.kind === "completedHeader" ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      completedOpen ? "Collapse completed todos" : "Expand completed todos"
                    }
                    accessibilityState={{ expanded: completedOpen }}
                    onPress={() => updatePanelUi({ completedOpen: !completedOpen })}
                    style={({ pressed }) => [
                      styles.sectionToggle,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <Text style={styles.sectionChevron}>{completedOpen ? "▾" : "▸"}</Text>
                    <Text style={styles.sectionLabel}>Completed ({completedTodos.length})</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear completed todos"
                    disabled={clearing}
                    onPress={() => void onClearCompleted()}
                    style={({ pressed }) => [
                      styles.clearButton,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <Text style={styles.clearText}>Clear</Text>
                  </Pressable>
                </View>
              ) : (
                <TodoCard
                  todo={row.todo}
                  chatNameInTitle={chatNameInTitle}
                  theme={theme}
                  reduceMotion={reduceMotion}
                  onOpen={() => openTodo(row.todo)}
                  onSetOptimistic={setOptimisticStatus}
                />
              )}
            </SlidingRow>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

/**
 * Tiny subscriptions for the focused chat so the rest of the panel (mode
 * slider, sort controls, cards) does not re-render when switching chats.
 */
function TodoAddControl({
  theme,
  compact,
  workspaceId,
  mode,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  compact: boolean;
  workspaceId: string;
  mode: TodoMode;
}) {
  const focusedAgentId = useWorkspaceLayout(workspaceId, focusedAgentIdForState);
  const [adding, setAdding] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const manualAgentIdRef = useRef<string | null>(null);
  const toast = useToast();
  const addLatest = useRpc(addTodoFromLatestRpc);
  const styles = useMemo(
    () => ({
      controlsRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 8,
        marginHorizontal: compact ? 12 : 14,
        marginBottom: 10,
      },
      addButton: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      addButtonText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      addButtonDisabled: {
        opacity: 0.5,
      },
      pressed: {
        opacity: 0.75,
      },
    }),
    [compact, theme],
  );

  async function onAdd() {
    if (!focusedAgentId || adding) return;
    setAdding(true);
    try {
      const providerSwitch = detectStagedProviderSwitch(focusedAgentId);
      await addLatest({
        agentId: focusedAgentId,
        workspaceId,
        ...(providerSwitch ? { providerSwitch } : {}),
      });
    } catch (error) {
      toast.error(addTodoErrorMessage(error));
    } finally {
      setAdding(false);
    }
  }

  return (
    <>
      {focusedAgentId ? (
        <View style={styles.controlsRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add to-do for the current chat"
            disabled={adding}
            onPress={() => {
              if (mode === "manual") {
                manualAgentIdRef.current = focusedAgentId;
                setManualOpen(true);
                return;
              }
              void onAdd();
            }}
            style={({ pressed }) => [
              styles.addButton,
              adding ? styles.addButtonDisabled : null,
              pressed ? styles.pressed : null,
            ]}
          >
            <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
            <Text style={styles.addButtonText}>{adding ? "Adding…" : "Add to-do"}</Text>
          </Pressable>
        </View>
      ) : null}
      <ManualTodoModal
        open={manualOpen}
        theme={theme}
        onClose={() => {
          manualAgentIdRef.current = null;
          setManualOpen(false);
        }}
        onSubmit={async (title, summary) => {
          const targetAgentId = manualAgentIdRef.current ?? focusedAgentId;
          if (!targetAgentId) {
            throw new Error("Open a chat tab to add a todo.");
          }
          await addLatest({
            agentId: targetAgentId,
            workspaceId,
            title,
            summary,
            manual: true,
          });
        }}
      />
    </>
  );
}

function TodoFocusHint({
  theme,
  compact,
  workspaceId,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  compact: boolean;
  workspaceId: string;
}) {
  const focusedAgentId = useWorkspaceLayout(workspaceId, focusedAgentIdForState);
  if (focusedAgentId) return null;
  return (
    <Text
      style={{
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        lineHeight: 17,
        marginHorizontal: compact ? 12 : 14,
        marginBottom: 10,
      }}
    >
      Open a chat tab to add a todo. You can also type /todo in its composer.
    </Text>
  );
}

type WebMeasureNode = {
  getBoundingClientRect?: () => { top: number; width?: number; height?: number };
  parentElement?: WebMeasureNode | null;
  scrollTop?: number;
  offsetHeight?: number;
  style?: { transform?: string; transition?: string; willChange?: string };
  ownerDocument?: {
    defaultView?: {
      getComputedStyle(element: WebMeasureNode): { overflowY?: string; transform?: string };
    };
  };
};

/** Scroll-invariant layout top (content coordinates) of a web node. */
function webLayoutTop(node: WebMeasureNode): number | null {
  if (typeof node.getBoundingClientRect !== "function") return null;
  const rect = node.getBoundingClientRect();
  // Hidden/display:none panels report a zero rect; don't let that reset the
  // remembered position and animate rows when the panel is shown again.
  if (rect.width !== undefined && !(rect.width > 0)) return null;
  if (rect.height !== undefined && !(rect.height > 0)) return null;
  let top = rect.top;
  let parent = node.parentElement ?? null;
  while (parent) {
    const overflowY =
      parent.ownerDocument?.defaultView?.getComputedStyle(parent).overflowY ?? "";
    if (overflowY === "auto" || overflowY === "scroll") {
      top += parent.scrollTop ?? 0;
      break;
    }
    parent = parent.parentElement ?? null;
  }
  return top;
}

function webTranslateY(node: WebMeasureNode): number {
  const view = node.ownerDocument?.defaultView;
  if (!view) return 0;
  const transform = view.getComputedStyle(node).transform ?? "";
  const match = /^matrix\(([^)]+)\)$/.exec(transform);
  if (!match) return 0;
  const parts = match[1].split(",");
  const value = Number(parts[5]);
  return Number.isFinite(value) ? value : 0;
}

/**
 * FLIP row wrapper: every row (cards and the Completed header) slides smoothly
 * from its previous position to its new one whenever the list reflows, so a
 * checked card slides down, an unchecked one slides up, and neighbors slide
 * out of the way instead of snapping. On web the starting transform is applied
 * directly in `useLayoutEffect` (before paint) and animated with a CSS
 * transition, so the row never shows a frame at the destination first.
 */
function SlidingRow({
  children,
  reduceMotion,
}: {
  children: ReactNode;
  reduceMotion: boolean | null;
}) {
  const translateY = useRef(new Animated.Value(0)).current;
  const outerRef = useRef<View>(null);
  const innerRef = useRef<View>(null);
  const previousNativeY = useRef<number | null>(null);
  const previousTop = useRef<number | null>(null);
  const mountedAt = useRef(Date.now());
  const movingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [moving, setMoving] = useState(false);

  useEffect(() => {
    return () => {
      translateY.stopAnimation();
      if (movingTimer.current) clearTimeout(movingTimer.current);
    };
  }, [translateY]);

  function markMoving(durationMs: number) {
    setMoving(true);
    if (movingTimer.current) clearTimeout(movingTimer.current);
    movingTimer.current = setTimeout(() => setMoving(false), durationMs + 50);
  }

  function slideWeb(previous: number, next: number) {
    const inner = innerRef.current as unknown as WebMeasureNode | null;
    const style = inner?.style;
    if (!inner || !style || typeof inner.getBoundingClientRect !== "function") return;
    const current = webTranslateY(inner);
    const delta = previous + current - next;
    if (Math.abs(delta) < 0.5 || reduceMotion === true) {
      style.transition = "none";
      style.transform = "translateY(0px)";
      return;
    }
    style.transition = "none";
    style.transform = `translateY(${delta}px)`;
    // Flush layout so the browser treats the transition below as a real change
    // starting from the row's old visual position.
    inner.getBoundingClientRect();
    style.willChange = "transform";
    style.transition = "transform 360ms cubic-bezier(0.33, 1, 0.68, 1)";
    style.transform = "translateY(0px)";
    markMoving(360);
  }

  function slideFrom(previous: number, next: number) {
    // Ignore tiny layout settling shifts (fonts/rounding during a fresh
    // workspace mount) so a static panel never visibly slides on its own.
    if (Math.abs(next - previous) < 8) return;
    // Skip position changes while a freshly mounted panel is still settling.
    if (Date.now() - mountedAt.current < 250) return;
    if (Platform.OS === "web") {
      slideWeb(previous, next);
      return;
    }
    if (reduceMotion === true) {
      translateY.stopAnimation();
      translateY.setValue(0);
      return;
    }
    translateY.stopAnimation((current) => {
      // Keep any in-progress slide offset so a second reorder mid-flight
      // starts from the row's current visual position instead of jumping.
      translateY.setValue(previous + (current ?? 0) - next);
      markMoving(360);
      Animated.timing(translateY, {
        toValue: 0,
        duration: 360,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(() => {
        if (movingTimer.current) clearTimeout(movingTimer.current);
        movingTimer.current = null;
        setMoving(false);
      });
    });
  }

  // On web, onLayout only reports size changes (not position), so measure the
  // untransformed outer wrapper after each render before paint.
  useLayoutEffect(() => {
    if (Platform.OS !== "web") return;
    const node = outerRef.current as unknown as WebMeasureNode | null;
    if (!node) return;
    const top = webLayoutTop(node);
    if (top === null) return;
    const previous = previousTop.current;
    previousTop.current = top;
    if (previous === null) return;
    slideFrom(previous, top);
  });

  function handleLayout(event: LayoutChangeEvent) {
    if (Platform.OS === "web") return;
    const nextY = event.nativeEvent.layout.y;
    const previousY = previousNativeY.current;
    previousNativeY.current = nextY;
    if (previousY === null) return;
    slideFrom(previousY, nextY);
  }

  return (
    <View
      ref={outerRef}
      collapsable={false}
      onLayout={handleLayout}
      style={moving ? { zIndex: 2 } : undefined}
    >
      {Platform.OS === "web" ? (
        <View ref={innerRef} collapsable={false}>
          {children}
        </View>
      ) : (
        <Animated.View style={{ transform: [{ translateY }] }}>{children}</Animated.View>
      )}
    </View>
  );
}

function TodoCard({
  todo,
  chatNameInTitle,
  theme,
  reduceMotion,
  onOpen,
  onSetOptimistic,
}: {
  todo: ChatTodo;
  chatNameInTitle: boolean;
  theme: PluginWorkspacePanelProps["theme"];
  reduceMotion: boolean | null;
  onOpen(): void;
  onSetOptimistic(id: string, completed: boolean | null): void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(todo.title);
  const [busy, setBusy] = useState(false);
  const [typedCount, setTypedCount] = useState<number | null>(() =>
    reduceMotion === false && shouldTypeNewAutoTodo(todo) && claimAutoTyping(todo) ? 0 : null,
  );
  const anchorKey = `${todo.anchor.turnId ?? ""}:${todo.anchor.seqStart ?? ""}:${todo.anchor.messageId ?? ""}`;
  const previousAnchorKey = useRef(anchorKey);
  const initialTypeHandled = useRef(typedCount !== null);
  const updateTodo = useRpc(updateTodoRpc);
  const removeTodo = useRpc(removeTodoRpc);
  const restoreCleared = useRpc(restoreClearedRpc);
  const toast = useToast();
  const chatName = todo.anchor.chatName?.trim() || "Chat";
  const chatTitleParts = splitTodoChatName(todo.title, todo.anchor, chatNameInTitle);
  // When the chat-name chip is rendered, it appears immediately and only the
  // actual todo topic is typed out; otherwise the whole title types out.
  const typingTarget = chatTitleParts ? chatTitleParts.topic : todo.title;

  useEffect(() => {
    if (!editing) setDraft(todo.title);
  }, [todo.title, editing]);

  useEffect(() => {
    if (initialTypeHandled.current) return;
    if (reduceMotion === null) return;
    initialTypeHandled.current = true;
    if (reduceMotion === false && shouldTypeNewAutoTodo(todo) && claimAutoTyping(todo)) {
      setTypedCount(0);
    }
  }, [reduceMotion, todo]);

  useEffect(() => {
    if (reduceMotion === true) setTypedCount(null);
  }, [reduceMotion]);

  useEffect(() => {
    if (previousAnchorKey.current === anchorKey) return;
    if (reduceMotion === null) return;
    previousAnchorKey.current = anchorKey;
    if (
      reduceMotion === false &&
      todo.origin === "auto" &&
      !todo.done &&
      !todo.clearedAt &&
      claimAutoTyping(todo)
    ) {
      setTypedCount(0);
    }
  }, [anchorKey, todo, reduceMotion]);

  useEffect(() => {
    if (typedCount === null) return;
    if (typedCount >= typingTarget.length) {
      const timer = setTimeout(() => setTypedCount(null), 650);
      return () => clearTimeout(timer);
    }
    const char = typingTarget[typedCount] ?? "";
    const delay = 32 + (char === " " ? 10 : /[.,:;!?]/.test(char) ? 120 : 0);
    const timer = setTimeout(() => {
      setTypedCount((count) => (count === null ? null : Math.min(count + 1, typingTarget.length)));
    }, delay);
    return () => clearTimeout(timer);
  }, [typedCount, typingTarget]);

  const displayedTitle =
    typedCount === null ? typingTarget : typingTarget.slice(0, typedCount);
  const isCleared = Boolean(todo.clearedAt);
  const isCompleted = todo.done || isCleared;

  const tag: TodoTag = todo.tag ?? "review";
  const tagLabel = TODO_TAG_LABELS[tag];
  const tagColor = TODO_TAG_COLORS[tag];
  const showSparkle = todo.origin === "auto" || isCleared;
  const time = timeLabel(todo.anchor.timestamp);
  const titleCarriesChatName = titleHasChatName(todo.title, todo.anchor);
  const showChatInMeta = !titleCarriesChatName;
  const showTitleBadge = !editing && chatTitleParts !== null;

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function toggleCompleted() {
    if (busy) return;
    const next = !isCompleted;
    setBusy(true);
    // Move the card optimistically in the same frame as the check so the
    // slide starts immediately instead of waiting for the server round-trip.
    onSetOptimistic(todo.id, next);
    try {
      if (isCleared) {
        await restoreCleared({ id: todo.id });
      } else {
        await updateTodo({ id: todo.id, done: next });
      }
    } catch (error) {
      onSetOptimistic(todo.id, null);
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function saveTitle() {
    const title = draft.trim();
    if (!title || title === todo.title) {
      setDraft(todo.title);
      setEditing(false);
      return;
    }
    await run(async () => {
      await updateTodo({ id: todo.id, title });
      setEditing(false);
    });
  }

  const styles = useMemo(
    () => ({
      card: {
        paddingHorizontal: 8,
        paddingVertical: 7,
        gap: 5,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        opacity: isCompleted ? 0.72 : 1,
      },
      titleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      checkboxHit: {
        width: 28,
        height: 26,
        paddingLeft: 8,
        paddingTop: 7,
        marginLeft: -8,
        marginTop: -7,
        marginRight: -6,
        marginBottom: -5,
        alignItems: "flex-start" as const,
        justifyContent: "flex-start" as const,
      },
      checkbox: {
        width: 14,
        height: 14,
        borderRadius: 4,
        borderWidth: 1.5,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderColor: isCompleted ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
        backgroundColor: isCompleted ? theme.colors.statusSuccess : "transparent",
      },
      titleSpacer: {
        flex: 1,
        minWidth: 0,
      },
      chatBadge: {
        flexShrink: 1,
        minWidth: 0,
        height: 14,
        justifyContent: "center" as const,
        paddingHorizontal: 4,
        paddingVertical: 0,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      chatBadgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700" as const,
        lineHeight: 12,
      },
      title: {
        minWidth: 0,
        color: isCompleted ? theme.colors.foregroundMuted : theme.colors.foreground,
        fontSize: 13,
        fontWeight: "700" as const,
        lineHeight: 17,
        textDecorationLine: isCompleted ? ("line-through" as const) : ("none" as const),
      },
      typingCursor: {
        color: theme.colors.accent,
        fontWeight: "700" as const,
      },
      titleInput: {
        flex: 1,
        minWidth: 0,
        minHeight: 28,
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface0,
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      summary: {
        color: isCompleted ? theme.colors.foregroundMuted : theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "400" as const,
        lineHeight: 17,
      },
      tag: {
        flexShrink: 0,
        alignSelf: "center" as const,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 4,
        borderWidth: 1,
        backgroundColor: theme.colors.surface0,
      },
      tagText: {
        fontSize: 11,
        lineHeight: 13,
        fontWeight: "700" as const,
        letterSpacing: 0.2,
      },
      sparkleTop: {
        width: 14,
        height: 14,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      pressed: {
        opacity: 0.75,
      },
      footerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 4,
        marginTop: 1,
      },
      footerMetaGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexShrink: 1,
        minWidth: 0,
        gap: 3,
      },
      footerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexShrink: 0,
        gap: 2,
      },
      actions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 1,
      },
      iconButton: {
        padding: 2,
        borderRadius: 5,
      },
      openButton: {
        paddingHorizontal: 4,
        paddingVertical: 2,
        borderRadius: 5,
        backgroundColor: theme.colors.surface2,
      },
      openLabel: {
        color: theme.colors.accent,
        fontSize: 14,
        fontWeight: "600" as const,
        lineHeight: 14,
      },
      note: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
        lineHeight: 15,
      },
      pendingRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      pending: {
        color: theme.colors.foregroundMuted,
        fontSize: Math.max(11, (theme.fontSize?.sm ?? 12) - 1),
      },
      metaChat: {
        flexShrink: 1,
        minWidth: 0,
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 14,
      },
      metaSeparator: {
        flexShrink: 0,
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 14,
      },
      metaTime: {
        flexShrink: 0,
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 14,
      },
      editingRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      smallButton: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      smallButtonText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      cancelButton: {
        paddingHorizontal: 6,
        paddingVertical: 4,
        borderRadius: 6,
      },
      cancelText: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
      },
    }),
    [theme, isCompleted],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open todo: ${todo.summary ?? todo.title}`}
      onPress={() => {
        if (editing) return;
        onOpen();
      }}
      style={({ pressed }) => [styles.card, pressed ? styles.pressed : null]}
    >
      <View style={styles.titleRow}>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: isCompleted }}
          accessibilityLabel={
            isCleared
              ? "Restore auto-cleared todo"
              : isCompleted
                ? "Mark todo as not done"
                : "Mark todo as done"
          }
          disabled={busy}
          onPress={(event) => {
            event.stopPropagation();
            void toggleCompleted();
          }}
          style={({ pressed }) => [styles.checkboxHit, pressed ? styles.pressed : null]}
        >
          <View style={styles.checkbox}>
            {isCompleted ? (
              <Icon name="Check" size={10} color={theme.colors.accentForeground} />
            ) : null}
          </View>
        </Pressable>

        {!editing && showTitleBadge && chatTitleParts ? (
          <View style={styles.chatBadge}>
            <Text style={styles.chatBadgeText} numberOfLines={1}>
              {chatTitleParts.chatName}
            </Text>
          </View>
        ) : null}

        {editing ? (
          <TextInput
            value={draft}
            onChangeText={setDraft}
            style={styles.titleInput}
            autoFocus
            returnKeyType="done"
            onSubmitEditing={() => void saveTitle()}
            accessibilityLabel="Edit todo title"
          />
        ) : (
          <View style={styles.titleSpacer} />
        )}

        {showSparkle ? (
          <View
            accessible
            accessibilityLabel={isCleared ? "Auto cleared" : "Auto Mode item"}
            style={styles.sparkleTop}
          >
            <Icon name="Sparkles" size={14} color={theme.colors.foregroundMuted} />
          </View>
        ) : null}
      </View>

      {!editing ? (
        <Text style={styles.title} accessibilityLabel={todo.title}>
          {displayedTitle}
          {typedCount !== null ? <Text style={styles.typingCursor}>|</Text> : null}
        </Text>
      ) : null}

      {editing ? (
        <View style={styles.editingRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save todo title"
            disabled={busy}
            onPress={(event) => {
              event.stopPropagation();
              void saveTitle();
            }}
            style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.smallButtonText}>Save</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel editing todo title"
            onPress={(event) => {
              event.stopPropagation();
              setDraft(todo.title);
              setEditing(false);
            }}
            style={({ pressed }) => [styles.cancelButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.cancelText}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={styles.summary} numberOfLines={2}>
        {todo.summary ?? todo.anchor.excerpt}
      </Text>

      {todo.copyPending ? (
        <View style={styles.pendingRow}>
          <TodoSpinner color={theme.colors.foregroundMuted} />
          <Text style={styles.pending}>Generating title and summary…</Text>
        </View>
      ) : null}

      {todo.note ? <Text style={styles.note}>{todo.note}</Text> : null}

      <View style={styles.footerRow}>
        <View style={styles.footerMetaGroup}>
          {!isCompleted ? (
            <View style={[styles.tag, { borderColor: tagColor }]}>
              <Text style={[styles.tagText, { color: tagColor }]}>{tagLabel}</Text>
            </View>
          ) : null}
          {showChatInMeta ? (
            <Text style={styles.metaChat} numberOfLines={1}>
              {chatName}
            </Text>
          ) : null}
          {showChatInMeta && time ? (
            <Text style={styles.metaSeparator}>·</Text>
          ) : null}
          {time ? (
            <Text style={styles.metaTime} numberOfLines={1}>
              {time}
            </Text>
          ) : null}
        </View>
        {!editing ? (
          <View style={styles.footerActions}>
            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Edit todo title"
                onPress={(event) => {
                  event.stopPropagation();
                  setTypedCount(null);
                  setEditing(true);
                }}
                style={({ pressed }) => [styles.iconButton, pressed ? styles.pressed : null]}
              >
                <Icon name="Pencil" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Delete todo"
                disabled={busy}
                onPress={(event) => {
                  event.stopPropagation();
                  void run(() => removeTodo({ id: todo.id }));
                }}
                style={({ pressed }) => [styles.iconButton, pressed ? styles.pressed : null]}
              >
                <Icon name="Trash2" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`Open bookmark: ${todo.summary ?? todo.title}`}
              onPress={(event) => {
                event.stopPropagation();
                onOpen();
              }}
              style={({ pressed }) => [styles.openButton, pressed ? styles.pressed : null]}
            >
              <Text style={styles.openLabel}>↗</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}
