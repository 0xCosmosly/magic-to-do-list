import {
  PluginWorkspaceUnavailableError,
  useComposers,
  useRpc,
  useSettings,
  useSubscription,
  useWorkspaceLayout,
  useWorkspaces,
  type PluginLayoutTab,
  type PluginWorkspaceLayout,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { todoSettings } from "../shared/settings";
import { setTodoPreferencesRpc, todoPreferencesWatch } from "../shared/sync";
import { explorerTabClickedRecently } from "./web";

/** Qualified panel id as reported by Paseo's workspace layout. */
export const TODOS_PANEL_ID = "chat-todos/todos";

const TODOS_TARGET = { panelId: "todos" } as const;
const MAX_RECONCILE_PASSES = 500;
/** Time another sidebar tab may stay visible after a manual click before Todo returns. */
const ALWAYS_ON_TOP_RETURN_MS = 5000;
/** A layout switch within this window after clicking a sidebar tab counts as manual. */
const USER_TAB_CLICK_WINDOW_MS = 900;

type SettingsSnapshot =
  | { status: "ready"; value: boolean; revision: string }
  | { status: "loading" | "error" | "invalid" };

interface WorkspaceRecord {
  workspaceId: string;
  layout: PluginWorkspaceLayout | null;
  unsubscribeLayout: (() => void) | null;
  state: PluginWorkspaceLayoutState | null;
  compact: boolean;
  /** Open epoch in which this workspace was reconciled to the open state. */
  openEpochDone: number;
  /** Close epoch in which this workspace was reconciled to the closed state. */
  closeEpochDone: number;
  /** Todo tabs for which Paseo's asynchronous close has been requested. */
  pendingCloseIds: Set<string>;
  /** Todo tab ids observed in the current open epoch. */
  seenTodoIds: Set<string>;
  /** True after a Todo tab was present in the current open epoch. */
  hadTodoInOpenEpoch: boolean;
  /** Explorer visibility / active tab on the previous layout update. */
  lastExplorerVisible: boolean | null;
  lastActiveExplorerTabId: string | null;
  /** Suppresses one imminent hide caused by our own compact reveal -> hide step. */
  expectedHide: boolean;
}

type ReconcileAction = "none" | "closed-by-user" | "opened-by-user";

let suppressHideUntil = 0;

/**
 * Tell the dock controller to ignore the next Explorer hide on compact layouts, for
 * example when the user follows a todo's Open link to another chat and Paseo closes
 * the full-screen Explorer overlay to reveal the destination chat.
 */
export function suppressNextExplorerHide(durationMs = 2500): void {
  suppressHideUntil = Math.max(suppressHideUntil, Date.now() + durationMs);
}

function isAvailable(state: PluginWorkspaceLayoutState): boolean {
  return state.tabs.length > 0 || state.panes.length > 0 || state.explorer.visible;
}

function isTodoTab(tab: PluginLayoutTab): boolean {
  return tab.panelId === TODOS_PANEL_ID;
}

function todoTabsOf(state: PluginWorkspaceLayoutState): PluginLayoutTab[] {
  return state.tabs.filter(isTodoTab);
}

function isUnavailableError(error: unknown): boolean {
  if (error instanceof PluginWorkspaceUnavailableError) return true;
  if (!(error instanceof Error)) return false;
  return (
    error.name === "PluginWorkspaceUnavailableError" ||
    /not available on this client/i.test(error.message)
  );
}

/**
 * Coordinates the Magic To-Do List tab across every workspace on this client.
 *
 * Paseo keeps tab layouts per workspace. This controller mirrors one shared
 * open/closed preference (relayed by the plugin server to connected devices and
 * synced across computers through the shared sidebar-sync state) onto every
 * workspace without closing other tabs:
 * - opening the list adds/selects the Todo tab once per open epoch;
 * - switching to Files or another sidebar tab is left alone;
 * - closing the Todo tab in any workspace closes it everywhere;
 * - reopening it anywhere (New tab menu, /todo, Command Center) opens it everywhere;
 * - dismissing the Explorer sidebar/overlay while the Todo tab is the visible sidebar
 *   tab closes it everywhere;
 * - compact clients never leave Paseo's full-screen Explorer overlay open on their own.
 *
 * Paseo freezes inactive workspace screens. Layout subscriptions are therefore owned by
 * the controller and all state changes are processed through one serialized queue.
 */
class TodoDockController {
  private readonly hostId: string;
  private disposed = false;
  private busy = false;
  private desiredOpen: boolean | null = null;
  private openEpoch = 0;
  private closeEpoch = 0;
  private seenReady = false;
  private initialized = false;
  private knownValue: boolean | null = null;
  private knownRevision: string | null = null;
  private records = new Map<string, WorkspaceRecord>();
  private order: string[] = [];
  private dirtyWorkspaces = new Set<string>();
  private needsReconcileAll = false;
  private foregroundWorkspaceId: string | null = null;
  private persistOpen: ((value: boolean) => Promise<boolean>) | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private pendingPersists = 0;
  private alwaysOnTop = false;
  private alwaysSeenReady = false;
  private alwaysKnownValue: boolean | null = null;
  private alwaysKnownRevision: string | null = null;
  private persistAlwaysOnTop: ((value: boolean) => Promise<boolean>) | null = null;
  private pendingAlwaysOnTopPersists = 0;
  private alwaysSpringTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(hostId: string) {
    this.hostId = hostId;
  }

  get host(): string {
    return this.hostId;
  }

  dispose(): void {
    this.disposed = true;
    this.clearAllReturnTimers();
    for (const rec of this.records.values()) rec.unsubscribeLayout?.();
    this.records.clear();
    this.order = [];
    this.dirtyWorkspaces.clear();
  }

  isAlwaysOnTop(): boolean {
    return this.alwaysOnTop;
  }

  /**
   * Applies a new "Always on Top" value from the tab context menu or settings.
   * When enabled, Magic To-Do List is immediately restored as the active
   * Explorer tab everywhere; when disabled, pending return timers are cleared.
   */
  requestAlwaysOnTop(value: boolean): void {
    if (this.disposed) return;
    if (this.alwaysOnTop === value) return;
    const previous = this.alwaysOnTop;
    this.alwaysOnTop = value;
    if (value) {
      this.needsReconcileAll = true;
      this.flush();
    } else {
      this.clearAllReturnTimers();
      this.needsReconcileAll = true;
      this.flush();
    }
    const persist = this.persistAlwaysOnTop;
    if (persist) {
      void this.persistAlwaysOnTopValue(value).then((ok) => {
        if (ok || this.disposed) return;
        this.alwaysOnTop = previous;
        if (!previous) this.clearAllReturnTimers();
        this.needsReconcileAll = true;
        this.flush();
      });
    }
  }

  updateAlwaysOnTop(
    snapshot: SettingsSnapshot,
    persist: (value: boolean) => Promise<boolean>,
  ): void {
    if (this.disposed) return;
    this.persistAlwaysOnTop = persist;
    if (snapshot.status === "ready") {
      const { value, revision } = snapshot;
      if (!this.alwaysSeenReady) {
        this.alwaysSeenReady = true;
        this.alwaysKnownValue = value;
        this.alwaysKnownRevision = revision;
        if (this.alwaysOnTop !== value) {
          this.alwaysOnTop = value;
          if (value) this.needsReconcileAll = true;
          else this.clearAllReturnTimers();
          this.flush();
        }
        return;
      }
      if (revision === this.alwaysKnownRevision && value === this.alwaysKnownValue) return;
      this.alwaysKnownRevision = revision;
      this.alwaysKnownValue = value;
      if (value !== this.alwaysOnTop && this.pendingAlwaysOnTopPersists === 0) {
        this.alwaysOnTop = value;
        if (value) this.needsReconcileAll = true;
        else this.clearAllReturnTimers();
        this.flush();
      }
      return;
    }
  }

  private persistAlwaysOnTopValue(value: boolean): Promise<boolean> {
    const persist = this.persistAlwaysOnTop;
    if (!persist) return Promise.resolve(true);
    this.pendingAlwaysOnTopPersists += 1;
    const run = async () => {
      try {
        return await persist(value);
      } catch (error) {
        console.warn("[chat-todos] Couldn't save Always on Top setting.", error);
        return false;
      } finally {
        this.pendingAlwaysOnTopPersists = Math.max(0, this.pendingAlwaysOnTopPersists - 1);
      }
    };
    return this.persistChain.then(run, run);
  }

  private clearAllReturnTimers(): void {
    for (const timer of this.alwaysSpringTimers.values()) clearTimeout(timer);
    this.alwaysSpringTimers.clear();
  }

  private clearReturnTimer(workspaceId: string): void {
    const timer = this.alwaysSpringTimers.get(workspaceId);
    if (!timer) return;
    clearTimeout(timer);
    this.alwaysSpringTimers.delete(workspaceId);
  }

  private scheduleReturnTimer(workspaceId: string): void {
    this.clearReturnTimer(workspaceId);
    const timer = setTimeout(() => {
      this.alwaysSpringTimers.delete(workspaceId);
      this.returnToTodo(workspaceId);
    }, ALWAYS_ON_TOP_RETURN_MS);
    this.alwaysSpringTimers.set(workspaceId, timer);
  }

  private returnToTodo(workspaceId: string): void {
    if (this.disposed || !this.alwaysOnTop || this.desiredOpen !== true) return;
    const rec = this.records.get(workspaceId);
    if (!rec || !rec.layout) return;
    const state = this.safeGet(rec);
    if (!state || !state.explorer.visible) return;
    const pane = state.panes.find((candidate) => candidate.kind === "explorer");
    const activeId = pane?.activeTabId ?? null;
    if (!activeId) return;
    const activeTab = state.tabs.find((tab) => tab.id === activeId);
    if (activeTab && isTodoTab(activeTab)) {
      rec.lastActiveExplorerTabId = activeId;
      return;
    }
    this.forceTodoOnTop(rec);
  }

  /** Re-selects the Magic To-Do List tab inside the visible Explorer. */
  private forceTodoOnTop(rec: WorkspaceRecord): void {
    const layout = rec.layout;
    if (!layout) return;
    this.clearReturnTimer(rec.workspaceId);
    try {
      layout.open(TODOS_TARGET, { placement: { type: "explorer" }, intent: "reveal" });
      const post = this.safeGet(rec);
      if (post) {
        rec.state = post;
        const pane = post.panes.find((candidate) => candidate.kind === "explorer");
        if (pane?.activeTabId) rec.lastActiveExplorerTabId = pane.activeTabId;
      }
    } catch (error) {
      if (!isUnavailableError(error)) {
        console.warn("[chat-todos] Couldn't keep Magic To-Do List on top.", error);
      }
    }
  }

  setForeground(workspaceId: string | null): void {
    this.foregroundWorkspaceId = workspaceId;
  }

  /**
   * Subscribes to a workspace layout once per workspace. The subscription lives in the
   * controller (not a component effect) so frozen workspace screens can't pause it.
   */
  registerWorkspace(
    workspaceId: string,
    layout: PluginWorkspaceLayout,
    compact: boolean,
  ): void {
    if (this.disposed) return;
    const rec = this.getOrCreateRecord(workspaceId);
    rec.compact = compact;
    if (rec.layout !== layout) {
      rec.unsubscribeLayout?.();
      rec.layout = layout;
      rec.state = null;
      rec.unsubscribeLayout = layout.subscribe(() => {
        if (this.disposed || rec.layout !== layout) return;
        this.dirtyWorkspaces.add(workspaceId);
        this.flush();
      });
    }
    this.dirtyWorkspaces.add(workspaceId);
    this.flush();
  }

  setWorkspaceIds(ids: readonly string[]): void {
    if (this.disposed) return;
    const unique = Array.from(new Set(ids));
    if (
      unique.length === this.order.length &&
      unique.every((id, index) => id === this.order[index])
    ) {
      return;
    }
    const next = new Map<string, WorkspaceRecord>();
    for (const id of unique) {
      next.set(id, this.records.get(id) ?? this.createRecord(id));
    }
    for (const [id, rec] of this.records) {
      if (!next.has(id)) {
        rec.unsubscribeLayout?.();
        this.dirtyWorkspaces.delete(id);
      }
    }
    this.records = next;
    this.order = unique;
    this.needsReconcileAll = true;
    this.flush();
  }

  updateSettings(
    snapshot: SettingsSnapshot,
    persistOpen: (value: boolean) => Promise<boolean>,
  ): void {
    if (this.disposed) return;
    this.persistOpen = persistOpen;

    if (snapshot.status === "ready") {
      const { value, revision } = snapshot;
      if (!this.seenReady) {
        this.seenReady = true;
        this.initialized = true;
        this.knownValue = value;
        this.knownRevision = revision;
        this.changeDesired(value, false);
        this.flush();
        return;
      }
      if (revision === this.knownRevision && value === this.knownValue) return;
      this.knownRevision = revision;
      this.knownValue = value;
      if (value !== this.desiredOpen && this.pendingPersists === 0) {
        // Another connected device/window (or the other computer) changed it.
        this.changeDesired(value, false);
      }
      this.flush();
      return;
    }

    if (snapshot.status !== "loading" && !this.initialized) {
      // Storage unavailable or corrupt: fall back to the documented default (open).
      this.initialized = true;
      this.changeDesired(true, false);
      this.flush();
    }
  }

  private createRecord(workspaceId: string): WorkspaceRecord {
    return {
      workspaceId,
      layout: null,
      unsubscribeLayout: null,
      state: null,
      compact: false,
      openEpochDone: 0,
      closeEpochDone: 0,
      pendingCloseIds: new Set(),
      seenTodoIds: new Set(),
      hadTodoInOpenEpoch: false,
      lastExplorerVisible: null,
      lastActiveExplorerTabId: null,
      expectedHide: false,
    };
  }

  private getOrCreateRecord(workspaceId: string): WorkspaceRecord {
    let rec = this.records.get(workspaceId);
    if (!rec) {
      rec = this.createRecord(workspaceId);
      this.records.set(workspaceId, rec);
      if (!this.order.includes(workspaceId)) this.order.push(workspaceId);
    }
    return rec;
  }

  private changeDesired(value: boolean, persist: boolean): void {
    if (this.desiredOpen === value) {
      if (persist) this.enqueuePersist(value);
      return;
    }
    this.desiredOpen = value;
    if (value) this.openEpoch += 1;
    else {
      this.closeEpoch += 1;
      this.clearAllReturnTimers();
    }
    if (persist) this.enqueuePersist(value);
    this.needsReconcileAll = true;
  }

  private applyAction(action: ReconcileAction): void {
    if (action === "closed-by-user") this.changeDesired(false, true);
    else if (action === "opened-by-user") this.changeDesired(true, true);
  }

  private enqueuePersist(value: boolean): void {
    if (!this.persistOpen) return;
    this.pendingPersists += 1;
    const run = async () => {
      try {
        const ok = await this.persistOpen?.(value);
        if (!ok) console.warn("[chat-todos] Couldn't save Magic To-Do List sidebar state.");
      } catch (error) {
        console.warn("[chat-todos] Couldn't save Magic To-Do List sidebar state.", error);
      } finally {
        this.pendingPersists = Math.max(0, this.pendingPersists - 1);
      }
    };
    this.persistChain = this.persistChain.then(run, run);
  }

  /** Runs pending reconciliation work without recursion, even when layout calls notify us. */
  private flush(): void {
    if (this.disposed || this.busy) return;
    this.busy = true;
    try {
      let passes = 0;
      while (
        (this.needsReconcileAll || this.dirtyWorkspaces.size > 0) &&
        passes < MAX_RECONCILE_PASSES
      ) {
        passes += 1;
        if (this.needsReconcileAll) {
          this.needsReconcileAll = false;
          const action = this.reconcileAllRecords();
          if (action !== "none") this.applyAction(action);
          continue;
        }
        const workspaceId = this.dirtyWorkspaces.values().next().value;
        if (workspaceId === undefined) break;
        this.dirtyWorkspaces.delete(workspaceId);
        const rec = this.records.get(workspaceId);
        if (!rec || !rec.layout) continue;
        const state = this.safeGet(rec);
        if (!state || !isAvailable(state)) continue;
        if (rec.state === state && !rec.expectedHide) continue;
        rec.state = state;
        const action = this.reconcileRecord(rec);
        if (action !== "none") this.applyAction(action);
      }
    } finally {
      this.busy = false;
    }
  }

  private reconcileAllRecords(): ReconcileAction {
    if (this.desiredOpen === null) return "none";
    for (const workspaceId of [...this.order]) {
      const rec = this.records.get(workspaceId);
      if (!rec) continue;
      const action = this.reconcileRecord(rec);
      if (action !== "none") return action;
    }
    return "none";
  }

  private reconcileRecord(rec: WorkspaceRecord): ReconcileAction {
    const { state, layout } = rec;
    if (!state || !layout || !isAvailable(state)) return "none";

    const todoTabs = todoTabsOf(state);
    for (const id of [...rec.pendingCloseIds]) {
      if (!todoTabs.some((tab) => tab.id === id)) rec.pendingCloseIds.delete(id);
    }
    const pendingTabs = todoTabs.filter((tab) => rec.pendingCloseIds.has(tab.id));
    const liveTabs = todoTabs.filter((tab) => !rec.pendingCloseIds.has(tab.id));

    if (this.desiredOpen === true) {
      // Let a close that was already in flight finish before reopening this workspace.
      if (pendingTabs.length > 0) return "none";

      if (rec.openEpochDone === this.openEpoch) {
        if (rec.hadTodoInOpenEpoch && liveTabs.length === 0) {
          // Only the chat on screen can have its tab closed by the user. Ignore a
          // background workspace briefly reporting no Todo tab (for example while
          // Paseo rehydrates layouts after a host/connection blip) instead of
          // treating that as a close everywhere.
          if (this.foregroundWorkspaceId !== rec.workspaceId) {
            console.log(
              `[chat-todos] ignored background Magic To-Do List tab removal in ${rec.workspaceId}`,
            );
            return "none";
          }
          console.log(`[chat-todos] Magic To-Do List closed (tab removed in ${rec.workspaceId})`);
          return "closed-by-user";
        }
        if (liveTabs.length > 0) {
          rec.hadTodoInOpenEpoch = true;
          for (const tab of liveTabs) rec.seenTodoIds.add(tab.id);
        }
        return this.trackExplorer(rec, state, true);
      }

      if (liveTabs.length > 0) {
        // Already present (persisted layout, manual open, or selection changed into Todo):
        // adopt it without stealing focus or changing the active sidebar tab.
        rec.openEpochDone = this.openEpoch;
        rec.pendingCloseIds.clear();
        rec.hadTodoInOpenEpoch = true;
        rec.seenTodoIds.clear();
        for (const tab of liveTabs) rec.seenTodoIds.add(tab.id);
        this.trackExplorer(rec, state, false);
        return "none";
      }

      if (!this.openTodo(rec)) return "none";
      const post = this.safeGet(rec) ?? rec.state;
      if (!post) return "none";
      const postTabs = todoTabsOf(post);
      if (postTabs.length === 0) return "none";

      rec.openEpochDone = this.openEpoch;
      rec.pendingCloseIds.clear();
      rec.state = post;
      rec.hadTodoInOpenEpoch = true;
      rec.seenTodoIds.clear();
      for (const tab of postTabs) rec.seenTodoIds.add(tab.id);
      if (rec.expectedHide) {
        // The layout subscription will process the hidden state and consume expectedHide.
        rec.lastExplorerVisible = false;
        rec.lastActiveExplorerTabId = null;
      } else {
        this.trackExplorer(rec, post, false);
      }
      return "none";
    }

    if (this.desiredOpen === false) {
      const freshTabs = todoTabs.filter((tab) => !rec.pendingCloseIds.has(tab.id));
      if (rec.closeEpochDone === this.closeEpoch) {
        if (freshTabs.length > 0) {
          console.log(`[chat-todos] Magic To-Do List opened (tab present in ${rec.workspaceId})`);
          return "opened-by-user";
        }
        if (todoTabs.length === 0) {
          rec.seenTodoIds.clear();
          rec.hadTodoInOpenEpoch = false;
        }
        return "none";
      }

      rec.closeEpochDone = this.closeEpoch;
      rec.seenTodoIds.clear();
      rec.hadTodoInOpenEpoch = false;
      for (const tab of freshTabs) {
        if (!this.closeTodoTab(rec, tab.id)) {
          // Retry on the next layout update instead of treating the tab as user-opened.
          rec.closeEpochDone = this.closeEpoch - 1;
        }
      }
      return "none";
    }

    return "none";
  }

  /**
   * Watch for the user dismissing the Explorer sidebar (desktop) or the full-screen
   * Explorer overlay (compact) while the Todo tab is the visible sidebar tab. Hiding
   * Explorer while Files/Changes is active is left alone and does not close the list.
   */
  private trackExplorer(
    rec: WorkspaceRecord,
    state: PluginWorkspaceLayoutState,
    detect: boolean,
  ): ReconcileAction {
    const visible = state.explorer.visible;
    const pane = state.panes.find((candidate) => candidate.kind === "explorer") ?? null;

    if (rec.expectedHide) {
      if (!visible) {
        rec.expectedHide = false;
        rec.lastExplorerVisible = false;
        rec.lastActiveExplorerTabId = null;
        return "none";
      }
      // Still seeing the pre-hide state; keep the suppression until the hide arrives.
      rec.lastExplorerVisible = true;
      if (pane?.activeTabId) rec.lastActiveExplorerTabId = pane.activeTabId;
      return "none";
    }

    if (
      detect &&
      this.desiredOpen === true &&
      rec.hadTodoInOpenEpoch &&
      visible === false &&
      rec.lastExplorerVisible === true &&
      rec.lastActiveExplorerTabId !== null &&
      rec.seenTodoIds.has(rec.lastActiveExplorerTabId) &&
      Date.now() >= suppressHideUntil
    ) {
      // Only the chat on screen can be dismissed by the user. An inactive workspace
      // hiding its Explorer (for instance during a layout refresh) must not close the
      // list across every chat.
      const relevant = this.foregroundWorkspaceId === rec.workspaceId;
      if (relevant) {
        console.log(
          `[chat-todos] Magic To-Do List closed (Explorer hidden in ${rec.workspaceId}${rec.compact ? ", compact" : ""})`,
        );
        rec.lastExplorerVisible = false;
        rec.lastActiveExplorerTabId = null;
        return "closed-by-user";
      }
    }

    const previousActive = rec.lastActiveExplorerTabId;
    const activeId = visible && pane?.activeTabId ? pane.activeTabId : null;
    rec.lastActiveExplorerTabId = activeId;
    rec.lastExplorerVisible = visible;

    if (this.alwaysOnTop && this.desiredOpen === true && activeId) {
      const activeTab = state.tabs.find((tab) => tab.id === activeId);
      const todoActive = Boolean(activeTab && isTodoTab(activeTab));
      if (todoActive) {
        this.clearReturnTimer(rec.workspaceId);
      } else if (previousActive === activeId) {
        // Same non-Todo tab is still showing; only force it if no user peek is
        // already counting down (for example right after enabling Always on
        // Top while another tab happened to be active).
        if (!this.alwaysSpringTimers.has(rec.workspaceId)) this.forceTodoOnTop(rec);
      } else if (explorerTabClickedRecently(USER_TAB_CLICK_WINDOW_MS)) {
        // User clicked another sidebar tab: let them view it briefly, then return.
        this.scheduleReturnTimer(rec.workspaceId);
      } else {
        // A tab opened/switched by the app does not steal focus from Todo.
        this.forceTodoOnTop(rec);
      }
    } else if (activeId) {
      const activeTab = state.tabs.find((tab) => tab.id === activeId);
      if (activeTab && isTodoTab(activeTab)) this.clearReturnTimer(rec.workspaceId);
    }
    return "none";
  }

  private safeGet(rec: WorkspaceRecord): PluginWorkspaceLayoutState | null {
    if (!rec.layout) return null;
    try {
      return rec.layout.get();
    } catch {
      return null;
    }
  }

  private openTodo(rec: WorkspaceRecord): boolean {
    const layout = rec.layout;
    if (!layout) return false;
    const before = this.safeGet(rec) ?? rec.state;
    if (!before) return false;
    try {
      layout.open(TODOS_TARGET, { placement: { type: "explorer" }, intent: "reveal" });
      if (rec.compact) {
        // On phones/tablets reveal opens Paseo's full-screen Explorer overlay. Put the
        // overlay away in the same task unless the user already had it open; the tab stays
        // selected inside the workspace layout, so the next explicit Explorer open shows it.
        const after = layout.get();
        if (!before.explorer.visible && after.explorer.visible) {
          rec.expectedHide = true;
          layout.explorer.hide();
        }
      }
      return true;
    } catch (error) {
      if (!isUnavailableError(error)) {
        console.warn("[chat-todos] Couldn't open Magic To-Do List tab.", error);
      }
      return false;
    }
  }

  private closeTodoTab(rec: WorkspaceRecord, tabId: string): boolean {
    const layout = rec.layout;
    if (!layout) return false;
    rec.pendingCloseIds.add(tabId);
    try {
      layout.close(tabId);
      return true;
    } catch (error) {
      rec.pendingCloseIds.delete(tabId);
      if (!isUnavailableError(error)) {
        console.warn("[chat-todos] Couldn't close Magic To-Do List tab.", error);
      }
      return false;
    }
  }
}

let sharedController: TodoDockController | null = null;
let pendingAlwaysOnTop: boolean | null = null;

function getController(hostId: string): TodoDockController {
  if (!sharedController || sharedController.host !== hostId) {
    sharedController?.dispose();
    sharedController = new TodoDockController(hostId);
    if (pendingAlwaysOnTop !== null) {
      sharedController.requestAlwaysOnTop(pendingAlwaysOnTop);
      pendingAlwaysOnTop = null;
    }
  }
  return sharedController;
}

export function isAlwaysOnTopEnabled(): boolean {
  return sharedController ? sharedController.isAlwaysOnTop() : (pendingAlwaysOnTop ?? false);
}

export function toggleAlwaysOnTop(): void {
  const next = !isAlwaysOnTopEnabled();
  if (sharedController) {
    sharedController.requestAlwaysOnTop(next);
  } else {
    pendingAlwaysOnTop = next;
  }
}

function TodoDockWorkspace({
  controller,
  workspaceId,
  compact,
}: {
  controller: TodoDockController;
  workspaceId: string;
  compact: boolean;
}) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);

  useEffect(() => {
    controller.registerWorkspace(workspaceId, workspaceLayout, compact);
  }, [controller, workspaceId, workspaceLayout, compact]);

  return null;
}

function TodoDockCoordinator({
  hostId,
  compact,
  foregroundWorkspaceId,
  source,
  focusedChat,
}: {
  hostId: string;
  compact: boolean;
  foregroundWorkspaceId: string;
  source: "pill" | "panel";
  focusedChat: boolean;
}) {
  const controller = getController(hostId);
  const focusedComposers = useComposers({ focused: true });
  const explorerVisible = useWorkspaceLayout(
    foregroundWorkspaceId,
    (snapshot) => snapshot.explorer.visible,
  );

  if (focusedComposers.length > 0) {
    // With a focused chat, only that chat's composer pill can identify the on-screen
    // workspace; a retained pill from a workspace being hidden never claims it.
    if (source === "pill" && focusedChat) controller.setForeground(foregroundWorkspaceId);
  } else if (explorerVisible) {
    // No focused agent chat (for example a file tab is focused) and the Explorer is
    // showing: only the on-screen workspace's coordinators render while it is open.
    controller.setForeground(foregroundWorkspaceId);
  } else {
    // Focused tab is not a chat and Explorer is hidden: on-screen workspace is unknown.
    controller.setForeground(null);
  }

  const setPreferences = useRpc(setTodoPreferencesRpc);
  const alwaysSettings = useSettings(todoSettings);
  const [preferencesSnapshot, setPreferencesSnapshot] = useState<{
    status: "loading" | "ready" | "error" | "invalid";
    value?: boolean;
    revision?: string;
  }>({ status: "loading" });

  const preferencesSubscription = useSubscription(todoPreferencesWatch, {}, (event) => {
    const value = event.preferences.todosOpen;
    setPreferencesSnapshot({
      status: "ready",
      value,
      revision: `${value}:${event.preferences.useChatNameInTitle}`,
    });
  });

  const persistOpen = useCallback(
    async (value: boolean) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const result = await setPreferences({ todosOpen: value });
          if (result.preferences.todosOpen === value) return true;
        } catch {
          // Connection may be reconnecting; retry below.
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      return false;
    },
    [setPreferences],
  );

  const settingsStatus =
    preferencesSubscription.status === "error" ? "error" : preferencesSnapshot.status;
  const settingsValue = preferencesSnapshot.value;
  const settingsRevision = preferencesSnapshot.revision;

  useEffect(() => {
    if (settingsStatus === "ready" && settingsValue !== undefined && settingsRevision !== undefined) {
      controller.updateSettings(
        { status: "ready", value: settingsValue, revision: settingsRevision },
        persistOpen,
      );
    } else if (settingsStatus !== "ready") {
      controller.updateSettings({ status: settingsStatus }, persistOpen);
    }
  }, [controller, persistOpen, settingsRevision, settingsStatus, settingsValue]);

  const persistAlwaysOnTop = useCallback(
    async (value: boolean) => {
      if (alwaysSettings.status !== "ready") return false;
      return alwaysSettings.save(
        { ...alwaysSettings.values, alwaysOnTop: value },
        alwaysSettings.revision,
      );
    },
    [alwaysSettings],
  );

  useEffect(() => {
    if (alwaysSettings.status === "ready") {
      controller.updateAlwaysOnTop(
        {
          status: "ready",
          value: alwaysSettings.values.alwaysOnTop,
          revision: alwaysSettings.revision,
        },
        persistAlwaysOnTop,
      );
    } else {
      controller.updateAlwaysOnTop({ status: alwaysSettings.status }, persistAlwaysOnTop);
    }
  }, [
    controller,
    persistAlwaysOnTop,
    alwaysSettings.status,
    alwaysSettings.status === "ready" ? alwaysSettings.revision : null,
    alwaysSettings.status === "ready" ? alwaysSettings.values.alwaysOnTop : null,
  ]);

  const workspaceQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (workspace: { readonly background: boolean }) => !workspace.background,
    }),
    [hostId],
  );
  const workspaces = useWorkspaces(workspaceQuery);
  const workspaceIds = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const workspace of workspaces) {
      const id = workspace.id;
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    return ids;
  }, [workspaces]);
  const workspaceIdsKey = workspaceIds.join("\n");

  useEffect(() => {
    controller.setWorkspaceIds(workspaceIdsKey ? workspaceIdsKey.split("\n") : []);
  }, [controller, workspaceIdsKey]);

  return (
    <>
      {workspaceIds.map((workspaceId) => (
        <TodoDockWorkspace
          key={workspaceId}
          controller={controller}
          workspaceId={workspaceId}
          compact={compact}
        />
      ))}
    </>
  );
}

/**
 * Headless bridge mounted from each composer pill and Todo panel. Every mounted copy feeds
 * the shared controller; Paseo freezes hidden workspace screens, so whichever workspace is
 * on screen keeps the controller's settings, workspaces, and foreground in sync.
 */
export function TodoDockBridge({
  hostId,
  compact,
  foregroundWorkspaceId,
  source,
  focusedChat = false,
}: {
  hostId: string;
  compact: boolean;
  foregroundWorkspaceId: string;
  source: "pill" | "panel";
  focusedChat?: boolean;
}) {
  return (
    <TodoDockCoordinator
      hostId={hostId}
      compact={compact}
      foregroundWorkspaceId={foregroundWorkspaceId}
      source={source}
      focusedChat={focusedChat}
    />
  );
}
