import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { todoSchema, type ChatTodo } from "../shared/todos";

const tombstoneSchema = z.record(z.string(), z.string());

const storeFileSchema = z.object({
  version: z.literal(1),
  todos: z.array(todoSchema),
  tombstones: tombstoneSchema.optional(),
});

type Listener = (todos: ChatTodo[]) => void;
type Tombstones = Record<string, string>;
type StoreState = { todos: ChatTodo[]; tombstones: Tombstones };

const listeners = new Set<Listener>();
const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
let cache: StoreState | null = null;
let loadFailed = false;
let mutationChain: Promise<unknown> = Promise.resolve();

export function isStoreLoadFailed(): boolean {
  return loadFailed;
}

export function storePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "chat-todos", "todos.json");
}

function cloneTodo(todo: ChatTodo): ChatTodo {
  return { ...todo, anchor: { ...todo.anchor, domIds: [...todo.anchor.domIds] } };
}

function cloneTodos(todos: ChatTodo[]): ChatTodo[] {
  return todos.map(cloneTodo);
}

function cloneState(state: StoreState): StoreState {
  return {
    todos: cloneTodos(state.todos),
    tombstones: { ...state.tombstones },
  };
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

function todoContentKey(todo: ChatTodo): string {
  const { updatedAt: _updatedAt, ...content } = todo;
  return stableStringify(content);
}

function timestampOf(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function pruneTombstones(tombstones: Tombstones, nowMs = Date.now()): Tombstones {
  const cutoff = nowMs - TOMBSTONE_RETENTION_MS;
  const pruned: Tombstones = {};
  for (const [id, stamp] of Object.entries(tombstones)) {
    const time = timestampOf(stamp);
    if (time > 0 && time < cutoff) continue;
    pruned[id] = stamp;
  }
  return pruned;
}

/** Newest activity first, matching the panel's unshift/move-to-top behavior. */
function compareTodos(left: ChatTodo, right: ChatTodo): number {
  const updatedDiff = timestampOf(right.updatedAt) - timestampOf(left.updatedAt);
  if (updatedDiff !== 0) return updatedDiff;
  const createdDiff = timestampOf(right.createdAt) - timestampOf(left.createdAt);
  if (createdDiff !== 0) return createdDiff;
  return left.id.localeCompare(right.id);
}

async function load(): Promise<StoreState> {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(storePath(), "utf8");
    const parsed = storeFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      loadFailed = false;
      cache = {
        todos: parsed.data.todos,
        tombstones: parsed.data.tombstones ?? {},
      };
    } else {
      loadFailed = true;
      console.error("[chat-todos] todos.json schema mismatch; refusing writes to protect data");
      cache = { todos: [], tombstones: {} };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      loadFailed = true;
      console.error("[chat-todos] failed to read store, starting empty:", error);
    } else {
      loadFailed = false;
    }
    cache = { todos: [], tombstones: {} };
  }
  return cache;
}

async function save(state: StoreState): Promise<void> {
  const path = storePath();
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  const payload: {
    version: 1;
    todos: ChatTodo[];
    tombstones?: Tombstones;
  } = { version: 1, todos: state.todos };
  if (Object.keys(state.tombstones).length > 0) payload.tombstones = state.tombstones;
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await fs.rename(tmp, path);
}

function notify(todos: ChatTodo[]) {
  const snapshot = cloneTodos(todos);
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error("[chat-todos] store listener failed:", error);
    }
  }
}

export async function listTodos(): Promise<ChatTodo[]> {
  const state = await load();
  return cloneTodos(state.todos);
}

export async function listTodoStore(): Promise<StoreState> {
  const state = await load();
  return cloneState(state);
}

export function subscribeTodos(listener: Listener): () => void {
  listeners.add(listener);
  void listTodos().then((todos) => {
    if (listeners.has(listener)) listener(todos);
  });
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Serializes read-modify-write updates and publishes the new list after the
 * file is safely replaced on disk. Removed ids become tombstones so the
 * cross-computer merge can propagate deletions, and changed items always get a
 * fresh `updatedAt` even if a caller forgot to bump it.
 */
export function mutateTodos<T>(
  update: (todos: ChatTodo[]) => { result: T; todos?: ChatTodo[] },
): Promise<T> {
  const run = async (): Promise<T> => {
    const current = await load();
    if (loadFailed) {
      throw new Error("[chat-todos] store failed to load; refusing to overwrite todos.json");
    }
    const draft = cloneTodos(current.todos);
    const outcome = update(draft);
    if (outcome.todos === undefined) return outcome.result;
    const nextTodos = cloneTodos(outcome.todos);
    const now = new Date().toISOString();
    const nextTombstones: Tombstones = { ...current.tombstones };
    const currentById = new Map(current.todos.map((todo) => [todo.id, todo]));
    const nextIds = new Set(nextTodos.map((todo) => todo.id));

    for (const todo of current.todos) {
      if (!nextIds.has(todo.id)) nextTombstones[todo.id] = now;
    }
    for (const todo of nextTodos) {
      delete nextTombstones[todo.id];
      const previous = currentById.get(todo.id);
      if (
        previous &&
        todo.updatedAt === previous.updatedAt &&
        todoContentKey(previous) !== todoContentKey(todo)
      ) {
        todo.updatedAt = now;
      }
    }

    const next: StoreState = { todos: nextTodos, tombstones: pruneTombstones(nextTombstones) };
    await save(next);
    cache = next;
    notify(next.todos);
    return outcome.result;
  };
  const pending = mutationChain.then(run, run);
  mutationChain = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}

export type MergeSharedResult = StoreState & { changed: boolean };

/**
 * Merges a snapshot from the shared cross-computer state into the local store.
 * Newest `updatedAt` wins per todo, tombstones beat older versions, and a todo
 * edited after a tombstone stays alive. Writes and notifies only on change.
 */
export function mergeTodosFromShared(
  remoteTodos: ChatTodo[],
  remoteTombstones: Tombstones,
): Promise<MergeSharedResult> {
  const run = async (): Promise<MergeSharedResult> => {
    const current = await load();
    if (loadFailed) {
      throw new Error("[chat-todos] store failed to load; refusing to overwrite todos.json");
    }
    const tombstones: Tombstones = { ...current.tombstones };
    for (const [id, stamp] of Object.entries(remoteTombstones)) {
      const existing = tombstones[id];
      if (!existing) {
        tombstones[id] = stamp;
        continue;
      }
      if (timestampOf(stamp) > timestampOf(existing)) {
        tombstones[id] = stamp;
      } else if (
        timestampOf(stamp) === timestampOf(existing) &&
        stamp > existing
      ) {
        tombstones[id] = stamp;
      }
    }

    const byId = new Map<string, ChatTodo>();
    for (const todo of current.todos) byId.set(todo.id, cloneTodo(todo));
    for (const remote of remoteTodos) {
      const existing = byId.get(remote.id);
      if (!existing) {
        byId.set(remote.id, cloneTodo(remote));
        continue;
      }
      const localTime = timestampOf(existing.updatedAt);
      const remoteTime = timestampOf(remote.updatedAt);
      if (
        remoteTime > localTime ||
        (remoteTime === localTime &&
          todoContentKey(remote) > todoContentKey(existing))
      ) {
        byId.set(remote.id, cloneTodo(remote));
      }
    }

    for (const [id, stamp] of Object.entries(tombstones)) {
      const todo = byId.get(id);
      if (!todo) continue;
      if (timestampOf(stamp) >= timestampOf(todo.updatedAt)) {
        byId.delete(id);
      } else {
        delete tombstones[id];
      }
    }

    const nextTombstones = pruneTombstones(tombstones);
    const todos = [...byId.values()].sort(compareTodos);
    const changed =
      stableStringify(todos) !== stableStringify(current.todos) ||
      stableStringify(nextTombstones) !== stableStringify(current.tombstones);
    const next: StoreState = { todos, tombstones: nextTombstones };
    if (changed) {
      await save(next);
      cache = next;
      notify(next.todos);
    }
    return { ...cloneState(next), changed };
  };
  const pending = mutationChain.then(run, run);
  mutationChain = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}
