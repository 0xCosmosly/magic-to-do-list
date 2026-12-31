import { readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type {
  PluginSettings,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type { todoLayoutSettings } from "../shared/settings";
import {
  DEFAULT_TODO_PREFERENCES,
  TODO_SHARED_STATE_VERSION,
  TODO_SYNC_KEY,
  legacyTodoSharedStateSchema,
  setTodoPreferencesRpc,
  todoSharedStateSchema,
  type TodoPreferences,
  type TodoSharedState,
} from "../shared/sync";
import { baseTitleOf, titleFieldsForSetting } from "../shared/title";
import {
  isStoreLoadFailed,
  listTodos,
  listTodoStore,
  mergeTodosFromShared,
  mutateTodos,
  subscribeTodos,
  type MergeSharedResult,
} from "./store";

type LegacyLayoutSettings = PluginSettings<typeof todoLayoutSettings.schema>;

const SYNC_INTERVAL_MS = 1500;
const SYNC_DEBOUNCE_MS = 60;
const ERROR_LOG_INTERVAL_MS = 15_000;

const localPreferencesSchema = z.object({
  version: z.literal(2),
  todosOpen: z.boolean(),
  useChatNameInTitle: z.boolean(),
  updatedAt: z.number().nonnegative(),
});

const legacyLocalPreferencesSchema = z.object({
  version: z.literal(1),
  todosOpen: z.boolean(),
  useChatNameInTitle: z.boolean(),
  updatedAt: z.number().nonnegative(),
});

const preferenceListeners = new Set<(preferences: TodoPreferences) => void>();

let preferences: TodoPreferences = { ...DEFAULT_TODO_PREFERENCES };
let preferencesUpdatedAt = 0;
let preferencesLoaded = false;
let hadLocalPreferencesFile = false;
let preferencesNeedsSave = false;

let started = false;
let stopped = false;
let scheduleTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let syncChain: Promise<void> = Promise.resolve();
let lastErrorLogAt = 0;

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

/** Shared across Macs by Harness Sync's Paseo folder sync. */
export function sidebarSyncPath(): string {
  return join(paseoHome(), "sidebar-sync.json");
}

export function preferencesPath(): string {
  return join(paseoHome(), "plugin-data", "chat-todos", "preferences.json");
}

/** JSON with sorted object keys, so equal values always compare equal. */
function stableStringify(value: unknown): string {
  return (
    JSON.stringify(value, (_key, nested) =>
      nested && typeof nested === "object" && !Array.isArray(nested)
        ? Object.fromEntries(
            Object.keys(nested)
              .sort()
              .map((key) => [key, (nested as Record<string, unknown>)[key]]),
          )
        : nested,
    ) ?? "null"
  );
}

function ensurePreferencesLoaded(): void {
  if (preferencesLoaded) return;
  preferencesLoaded = true;
  try {
    const raw = readFileSync(preferencesPath(), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const current = localPreferencesSchema.safeParse(parsed);
    if (current.success) {
      preferences = {
        todosOpen: current.data.todosOpen,
        useChatNameInTitle: current.data.useChatNameInTitle,
      };
      preferencesUpdatedAt = current.data.updatedAt;
      hadLocalPreferencesFile = true;
      return;
    }
    const legacy = legacyLocalPreferencesSchema.safeParse(parsed);
    if (!legacy.success) return;
    preferences = {
      todosOpen: legacy.data.todosOpen,
      useChatNameInTitle: DEFAULT_TODO_PREFERENCES.useChatNameInTitle,
    };
    preferencesUpdatedAt = legacy.data.updatedAt;
    hadLocalPreferencesFile = true;
    preferencesNeedsSave = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      console.error("[chat-todos] couldn't read todo preferences:", error);
    }
  }
}

export function getTodoPreferences(): TodoPreferences {
  ensurePreferencesLoaded();
  return { ...preferences };
}

function notifyPreferenceListeners(): void {
  const snapshot = getTodoPreferences();
  for (const listener of [...preferenceListeners]) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error("[chat-todos] preference listener failed:", error);
    }
  }
}

/** Subscribes to preference changes; callers push the current value themselves. */
export function subscribeTodoPreferences(
  listener: (preferences: TodoPreferences) => void,
): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  await fs.writeFile(temporary, contents, "utf8");
  await fs.rename(temporary, path);
}

async function saveLocalPreferences(): Promise<void> {
  hadLocalPreferencesFile = true;
  preferencesNeedsSave = false;
  await atomicWrite(
    preferencesPath(),
    JSON.stringify(
      {
        version: 2,
        todosOpen: preferences.todosOpen,
        useChatNameInTitle: preferences.useChatNameInTitle,
        updatedAt: preferencesUpdatedAt,
      },
      null,
      2,
    ) + "\n",
  );
}

export async function setTodoPreferences(
  input: Partial<TodoPreferences>,
): Promise<TodoPreferences> {
  ensurePreferencesLoaded();
  const next: TodoPreferences = {
    todosOpen:
      typeof input.todosOpen === "boolean" ? input.todosOpen : preferences.todosOpen,
    useChatNameInTitle:
      typeof input.useChatNameInTitle === "boolean"
        ? input.useChatNameInTitle
        : preferences.useChatNameInTitle,
  };
  if (
    next.todosOpen === preferences.todosOpen &&
    next.useChatNameInTitle === preferences.useChatNameInTitle
  ) {
    return getTodoPreferences();
  }
  preferences = next;
  preferencesUpdatedAt = Math.max(Date.now(), preferencesUpdatedAt + 1);
  await saveLocalPreferences();
  await rewriteAllTodoTitles();
  notifyPreferenceListeners();
  scheduleSync();
  return getTodoPreferences();
}

/**
 * Rewrites every stored todo title to match the `Chat name in title` setting:
 * on prefixes each item with `<chat name> - ` and keeps the un-prefixed topic in
 * `baseTitle`; off restores `baseTitle` and removes it. Idempotent, so it is
 * safe to call on startup, on settings changes, and after shared merges.
 */
export async function rewriteAllTodoTitles(): Promise<boolean> {
  ensurePreferencesLoaded();
  const useChatNameInTitle = preferences.useChatNameInTitle;
  const todos = await listTodos();
  let needsRewrite = false;
  for (const todo of todos) {
    if (useChatNameInTitle) {
      const titled = titleFieldsForSetting(baseTitleOf(todo), todo.anchor, true);
      if (
        todo.title !== titled.title ||
        todo.baseTitle !== titled.baseTitle
      ) {
        needsRewrite = true;
        break;
      }
    } else if (todo.baseTitle !== undefined) {
      needsRewrite = true;
      break;
    }
  }
  if (!needsRewrite) return false;

  await mutateTodos((draft) => {
    let changed = false;
    for (const todo of draft) {
      const baseTitle = baseTitleOf(todo);
      if (useChatNameInTitle) {
        const titled = titleFieldsForSetting(baseTitle, todo.anchor, true);
        if (todo.title !== titled.title) {
          todo.title = titled.title;
          changed = true;
        }
        if (titled.baseTitle !== undefined) {
          if (todo.baseTitle !== titled.baseTitle) {
            todo.baseTitle = titled.baseTitle;
            changed = true;
          }
        } else if (todo.baseTitle !== undefined) {
          delete todo.baseTitle;
          changed = true;
        }
      } else if (todo.baseTitle !== undefined) {
        if (todo.title !== todo.baseTitle) {
          todo.title = todo.baseTitle;
        }
        delete todo.baseTitle;
        changed = true;
      }
    }
    if (!changed) return { result: undefined };
    return { result: undefined, todos: draft };
  });
  return true;
}

async function applySharedPreferences(state: TodoSharedState): Promise<void> {
  ensurePreferencesLoaded();
  let adopt = state.preferencesUpdatedAt > preferencesUpdatedAt;
  if (
    !adopt &&
    state.preferencesUpdatedAt === preferencesUpdatedAt &&
    (state.preferences.todosOpen !== preferences.todosOpen ||
      state.preferences.useChatNameInTitle !== preferences.useChatNameInTitle)
  ) {
    // Deterministic tie-break so two fresh installs cannot ping-pong the same
    // timestamp. Lexicographically smaller means closed/off wins the tie.
    adopt =
      stableStringify(state.preferences) < stableStringify(preferences);
  }
  if (!adopt) return;
  const changed =
    state.preferences.todosOpen !== preferences.todosOpen ||
    state.preferences.useChatNameInTitle !== preferences.useChatNameInTitle;
  preferencesUpdatedAt = state.preferencesUpdatedAt;
  preferences = {
    todosOpen: state.preferences.todosOpen,
    useChatNameInTitle: state.preferences.useChatNameInTitle,
  };
  await saveLocalPreferences();
  if (changed) notifyPreferenceListeners();
}

type SidebarFile = {
  object: Record<string, unknown>;
  updatedAt: number;
  data: Record<string, unknown>;
};

type SidebarRead =
  | { status: "ok"; file: SidebarFile }
  | { status: "missing" }
  | { status: "invalid" };

async function readSidebarFile(): Promise<SidebarRead> {
  try {
    const raw = await fs.readFile(sidebarSyncPath(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "invalid" };
    }
    const object = parsed as Record<string, unknown>;
    const data = object.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { status: "invalid" };
    }
    const updatedAt =
      typeof object.updatedAt === "number" && Number.isFinite(object.updatedAt)
        ? object.updatedAt
        : 0;
    return {
      status: "ok",
      file: { object, updatedAt, data: data as Record<string, unknown> },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { status: "missing" };
    // The file may be mid-replace by Harness Sync or a sidebar plugin; retry next tick.
    return { status: "invalid" };
  }
}

let sidebarWriteQueue: Promise<void> = Promise.resolve();

async function writeSharedState(state: TodoSharedState): Promise<void> {
  const run = async () => {
    // Re-read right before writing so sidebar keys changed by another plugin are preserved.
    const latest = await readSidebarFile();
    if (latest.status === "invalid") {
      throw new Error("Shared sidebar state file is temporarily unreadable.");
    }
    const file = latest.status === "ok" ? latest.file : null;
    const baseObject = file?.object ?? {};
    const data = { ...(file?.data ?? {}), [TODO_SYNC_KEY]: state };
    const updatedAt = Math.max(Date.now(), (file?.updatedAt ?? 0) + 1);
    await atomicWrite(
      sidebarSyncPath(),
      JSON.stringify({ ...baseObject, updatedAt, data }, null, 2) + "\n",
    );
  };
  const next = sidebarWriteQueue.then(run, run);
  sidebarWriteQueue = next.catch(() => {});
  return next;
}

function parseSharedState(raw: unknown): TodoSharedState | null {
  const current = todoSharedStateSchema.safeParse(raw);
  if (current.success) return current.data;
  const legacy = legacyTodoSharedStateSchema.safeParse(raw);
  if (!legacy.success) return null;
  return {
    ...legacy.data,
    version: TODO_SHARED_STATE_VERSION,
    preferences: {
      ...legacy.data.preferences,
      useChatNameInTitle: DEFAULT_TODO_PREFERENCES.useChatNameInTitle,
    },
  };
}

async function syncOnce(): Promise<void> {
  if (stopped) return;
  const sidebarRead = await readSidebarFile();
  if (sidebarRead.status === "invalid") return;
  const sidebar = sidebarRead.status === "ok" ? sidebarRead.file : null;
  const raw = sidebar?.data?.[TODO_SYNC_KEY];
  const shared = raw === undefined ? null : parseSharedState(raw);

  if (shared) await applySharedPreferences(shared);
  ensurePreferencesLoaded();

  let merged: MergeSharedResult;
  if (shared) {
    merged = await mergeTodosFromShared(shared.todos, shared.tombstones);
    if (merged.changed) {
      console.log(
        `[chat-todos] synced shared todo state (${merged.todos.length} todo(s))`,
      );
    }
  } else {
    const local = await listTodoStore();
    if (isStoreLoadFailed()) return;
    merged = { ...local, changed: false };
  }

  if (await rewriteAllTodoTitles()) {
    const local = await listTodoStore();
    merged = { ...local, changed: true };
  }

  const nextState: TodoSharedState = {
    version: TODO_SHARED_STATE_VERSION,
    preferences: getTodoPreferences(),
    preferencesUpdatedAt,
    todos: merged.todos,
    tombstones: merged.tombstones,
  };
  if (
    raw !== undefined &&
    stableStringify(raw) === stableStringify(nextState)
  ) {
    return;
  }
  await writeSharedState(nextState);
}

function enqueueSync(): void {
  if (stopped) return;
  syncChain = syncChain
    .then(
      () => syncOnce(),
      () => syncOnce(),
    )
    .catch((error) => {
      const now = Date.now();
      if (now - lastErrorLogAt >= ERROR_LOG_INTERVAL_MS) {
        lastErrorLogAt = now;
        console.error("[chat-todos] shared todo sync failed:", error);
      }
    });
}

function scheduleSync(): void {
  if (!started || stopped) return;
  if (scheduleTimer) return;
  scheduleTimer = setTimeout(() => {
    scheduleTimer = null;
    enqueueSync();
  }, SYNC_DEBOUNCE_MS);
  scheduleTimer.unref?.();
}

/**
 * Starts mirroring the local todo store and preferences through
 * `~/.paseo/sidebar-sync.json`, which Harness Sync carries across computers.
 * Safe to call once per plugin process; returns a cleanup for plugin stop.
 */
export function startTodoSync(legacyLayoutSettings?: LegacyLayoutSettings): () => void {
  if (started) return () => {};
  started = true;
  stopped = false;
  ensurePreferencesLoaded();
  const hadPrefs = hadLocalPreferencesFile;

  const unsubscribeStore = subscribeTodos(() => scheduleSync());

  const initialize = async () => {
    if (preferencesNeedsSave && !stopped) {
      await saveLocalPreferences();
    }
    if (legacyLayoutSettings && !hadPrefs) {
      try {
        const state = await legacyLayoutSettings.read();
        if (stopped) return;
        if (
          state.status === "ready" &&
          !hadLocalPreferencesFile &&
          preferencesUpdatedAt === 0
        ) {
          const legacyOpen = state.values.todosOpen;
          if (legacyOpen !== preferences.todosOpen) {
            preferences = { ...preferences, todosOpen: legacyOpen };
            notifyPreferenceListeners();
          }
          await saveLocalPreferences();
        }
      } catch (error) {
        console.error("[chat-todos] couldn't read legacy layout setting:", error);
      }
    }
    if (stopped) return;
    await rewriteAllTodoTitles();
    if (stopped) return;
    enqueueSync();
  };
  void initialize();

  pollTimer = setInterval(() => {
    if (!stopped) enqueueSync();
  }, SYNC_INTERVAL_MS);
  pollTimer.unref?.();

  return () => {
    stopped = true;
    started = false;
    if (scheduleTimer) {
      clearTimeout(scheduleTimer);
      scheduleTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    unsubscribeStore();
  };
}

export async function getTodoPreferencesHandler() {
  return { preferences: getTodoPreferences() };
}

export async function setTodoPreferencesHandler(
  input: RpcInput<typeof setTodoPreferencesRpc>,
) {
  return { preferences: await setTodoPreferences(input) };
}

export function watchTodoPreferencesHandler(
  _input: unknown,
  context: PluginSubscriptionContext,
) {
  let last = getTodoPreferences();
  let active = true;
  const push = (next: TodoPreferences) => {
    if (!active) return;
    void context.push({ preferences: next }).catch(() => {});
  };
  const unsubscribe = subscribeTodoPreferences((next) => {
    if (stableStringify(next) === stableStringify(last)) return;
    last = next;
    push(next);
  });
  // Emit the initial snapshot after subscription setup, matching watchTodos.
  queueMicrotask(() => {
    if (!active) return;
    const current = getTodoPreferences();
    if (stableStringify(current) !== stableStringify(last)) last = current;
    push(current);
  });
  return () => {
    active = false;
    unsubscribe();
  };
}
