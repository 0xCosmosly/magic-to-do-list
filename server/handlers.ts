import { createHash, randomUUID } from "node:crypto";
import type { RpcInput } from "@getpaseo/plugin";
import type {
  PluginHandlerContext,
  PluginSettings,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import type { TodoMode, todoSettings } from "../shared/settings";
import {
  baseTitleOf,
  chatNameForAnchor,
  stripLeadingChatNamePrefix,
  titleFieldsForSetting,
} from "../shared/title";
import {
  CLEARED_UNDO_WINDOW_MS,
  baseTodoTag,
  addTodoFromLatestRpc,
  addTodoFromMomentRpc,
  clearCompletedRpc,
  listTodosRpc,
  rankTodosByImportanceRpc,
  recheckTodosRpc,
  removeTodoRpc,
  resolveRevealTargetRpc,
  restoreClearedRpc,
  todosWatch,
  updateTodoRpc,
  type ChatTodo,
  type MomentInput,
  type ProviderSwitchInput,
} from "../shared/todos";
import { reconcileLegacyTodoOrigins, recheckOpenTodos } from "./auto-clear";
import type { TodoCopy, TodoCopySource } from "./copy";
import {
  agentMetadata,
  resolveLatestMoment,
  resolveMoment,
  resolveRevealTarget,
  type AgentMeta,
} from "./moments";
import {
  presentTodo,
  presentTodos,
  subscribePendingActions,
  syncPendingActions,
} from "./pending-actions";
import { assignMissingTodoServerIds, stampLocalServerId } from "./host";
import { listTodos, mutateTodos, subscribeTodos } from "./store";
import { generateTodoCopy, rankTodosByImportance } from "./summarize";
import { getTodoPreferences, subscribeTodoPreferences } from "./sync";

const CURRENT_COPY_VERSION = 7;
type TodoSettingsHandle = PluginSettings<typeof todoSettings.schema>;

async function readTodoMode(settings?: TodoSettingsHandle): Promise<TodoMode | null> {
  if (!settings) return null;
  try {
    const state = await settings.read();
    return state.status === "ready" ? state.values.mode : null;
  } catch {
    return null;
  }
}

function momentInputForAnchor(anchor: ChatTodo["anchor"]): MomentInput {
  return {
    domId: anchor.domIds[0],
    messageId: anchor.messageId,
    clientMessageId: anchor.clientMessageId,
    callId: anchor.callId,
    turnId: anchor.turnId,
    role: anchor.role,
    excerpt: anchor.excerpt,
    timestamp: anchor.timestamp,
    epoch: anchor.epoch,
    seqStart: anchor.seqStart,
    promptSeq: anchor.promptSeq,
  };
}

function cleanTitle(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 240) : undefined;
}

function setTodoTitle(
  current: ChatTodo,
  baseTitle: string,
  anchor: ChatTodo["anchor"],
): boolean {
  const titled = titleFieldsForSetting(
    baseTitle,
    anchor,
    getTodoPreferences().useChatNameInTitle,
  );
  let changed = false;
  if (current.title !== titled.title) {
    current.title = titled.title;
    changed = true;
  }
  if (titled.baseTitle !== undefined) {
    if (current.baseTitle !== titled.baseTitle) {
      current.baseTitle = titled.baseTitle;
      changed = true;
    }
  } else if (current.baseTitle !== undefined) {
    delete current.baseTitle;
    changed = true;
  }
  return changed;
}

function generatedBaseTitle(rawTitle: string, anchor: ChatTodo["anchor"]): string {
  const preferences = getTodoPreferences();
  if (!preferences.useChatNameInTitle) return rawTitle;
  const chatName = chatNameForAnchor(anchor);
  return chatName ? stripLeadingChatNamePrefix(rawTitle, chatName) : rawTitle;
}

function newTodo(
  title: string | undefined,
  note: string | undefined,
  anchor: ChatTodo["anchor"],
  copy: TodoCopy,
  copyPending: boolean,
  origin: NonNullable<ChatTodo["origin"]>,
): ChatTodo {
  const now = new Date().toISOString();
  const cleanedNote = note?.trim();
  const explicitTitle = cleanTitle(title);
  const hostedAnchor = stampLocalServerId(anchor);
  const rawBaseTitle = explicitTitle ?? cleanTitle(copy.title) ?? "Chat bookmark";
  const baseTitle = generatedBaseTitle(rawBaseTitle, hostedAnchor);
  const titled = titleFieldsForSetting(
    baseTitle,
    hostedAnchor,
    getTodoPreferences().useChatNameInTitle,
  );
  const summary = copy.summary.trim().slice(0, 600);
  return {
    id: randomUUID(),
    title: titled.title,
    ...(titled.baseTitle !== undefined ? { baseTitle: titled.baseTitle } : {}),
    ...(summary ? { summary } : {}),
    titleSource: explicitTitle ? "user" : "generated",
    tag: baseTodoTag(copy.tag),
    origin,
    copyVersion: CURRENT_COPY_VERSION,
    ...(copyPending ? { copyPending: true } : {}),
    ...(cleanedNote ? { note: cleanedNote.slice(0, 2000) } : {}),
    done: false,
    createdAt: now,
    updatedAt: now,
    anchor: hostedAnchor,
  };
}

/**
 * Adds a todo whose copy is already final (used by auto-add after the helper
 * has judged and labeled a finished turn). Skips duplicates for the same turn.
 * If the chat already has an open auto-added todo, the new turn updates that
 * item in place instead of stacking another one, unless the existing item is
 * one the user explicitly restored with Undo (origin "manual").
 */
export async function addGeneratedTodo(
  anchor: ChatTodo["anchor"],
  copy: TodoCopy,
): Promise<{ todo: ChatTodo; replaced: boolean } | null> {
  const hostedAnchor = stampLocalServerId(anchor);
  return mutateTodos<{ todo: ChatTodo; replaced: boolean } | null>((todos) => {
    const turnId = hostedAnchor.turnId;
    if (turnId) {
      const duplicate = todos.some(
        (todo) =>
          todo.anchor.agentId === hostedAnchor.agentId &&
          todo.anchor.turnId === turnId &&
          (!todo.anchor.serverId ||
            !hostedAnchor.serverId ||
            todo.anchor.serverId === hostedAnchor.serverId),
      );
      if (duplicate) return { result: null };
    }
    const replacementIndex = todos.findIndex(
      (todo) =>
        todo.anchor.agentId === hostedAnchor.agentId &&
        todo.origin !== "manual" &&
        !todo.done &&
        !todo.clearedAt,
    );
    const now = new Date().toISOString();
    if (replacementIndex >= 0) {
      const current = todos[replacementIndex]!;
      const userTitle = current.titleSource === "user";
      const updated: ChatTodo = {
        ...current,
        ...(copy.summary.trim() ? { summary: copy.summary.trim().slice(0, 600) } : {}),
        titleSource: userTitle ? "user" : "generated",
        tag: copy.tag ? baseTodoTag(copy.tag) : baseTodoTag(current.tag),
        origin: "auto",
        copyVersion: CURRENT_COPY_VERSION,
        updatedAt: now,
        anchor: hostedAnchor,
      };
      if (userTitle) {
        setTodoTitle(updated, baseTitleOf(current), hostedAnchor);
      } else {
        const nextBase = generatedBaseTitle(
          cleanTitle(copy.title) ?? baseTitleOf(current),
          hostedAnchor,
        );
        setTodoTitle(updated, nextBase, hostedAnchor);
      }
      delete updated.copyPending;
      todos.splice(replacementIndex, 1);
      todos.unshift(updated);
      return { result: { todo: updated, replaced: true }, todos };
    }
    const todo = newTodo(undefined, undefined, hostedAnchor, copy, false, "auto");
    todos.unshift(todo);
    return { result: { todo, replaced: false }, todos };
  });
}

function applyProviderSwitch(meta: AgentMeta, override?: ProviderSwitchInput): AgentMeta {
  if (!override) return meta;
  return {
    ...meta,
    provider: override.provider,
    model: override.model ?? null,
    ...(override.modeId !== undefined ? { modeId: override.modeId } : {}),
  };
}

async function ensureProviderReady(
  context: PluginHandlerContext,
  meta: AgentMeta,
): Promise<void> {
  const provider = meta.provider?.trim();
  if (!provider) return;
  let disabled = false;
  try {
    const snapshot = await context.paseo.providers.snapshot();
    const entry = snapshot.entries.find((candidate) => candidate.provider === provider);
    disabled = entry?.enabled === false;
  } catch (error) {
    console.error("[chat-todos] could not check provider availability:", error);
    return;
  }
  if (disabled) {
    throw new Error(`Couldn't add todo: provider '${provider}' is disabled.`);
  }
}

/**
 * New todos appear immediately with a compact fallback title and summary.
 * Refine them with the hidden helper agent in the background and publish the
 * update so the panel does not wait seconds on every add. If the provider
 * cannot generate the copy, keep the fallback bookmark and clear copyPending.
 */
function refineTodoCopy(
  context: PluginHandlerContext,
  todoId: string,
  meta: AgentMeta,
  source: TodoCopySource,
  fallback: TodoCopy,
): void {
  void (async () => {
    let copy: TodoCopy;
    try {
      copy = await generateTodoCopy(context, meta, source, fallback);
    } catch (error) {
      console.error("[chat-todos] keeping fallback todo after summary provider error:", error);
      await mutateTodos((draft) => {
        const current = draft.find((candidate) => candidate.id === todoId);
        if (!current || !current.copyPending) return { result: undefined };
        delete current.copyPending;
        current.updatedAt = new Date().toISOString();
        return { result: undefined, todos: draft };
      });
      return;
    }
    await mutateTodos((draft) => {
      const current = draft.find((candidate) => candidate.id === todoId);
      if (!current) return { result: undefined };
      let changed = false;
      if (current.titleSource !== "user") {
        const rawTitle = cleanTitle(copy.title);
        if (rawTitle) {
          const baseTitle = generatedBaseTitle(rawTitle, current.anchor);
          if (setTodoTitle(current, baseTitle, current.anchor)) changed = true;
        }
      }
      const summary = copy.summary.trim().slice(0, 600);
      if (summary && summary !== current.summary) {
        current.summary = summary;
        changed = true;
      }
      const nextTag = copy.tag ? baseTodoTag(copy.tag) : baseTodoTag(current.tag);
      if (current.tag !== nextTag) {
        current.tag = nextTag;
        changed = true;
      }
      if (current.copyPending) {
        delete current.copyPending;
        changed = true;
      }
      if (!changed) return { result: undefined };
      current.copyVersion = CURRENT_COPY_VERSION;
      current.updatedAt = new Date().toISOString();
      return { result: undefined, todos: draft };
    });
  })().catch((error) => {
    console.error("[chat-todos] could not refine todo copy:", error);
  });
}

let migrationPromise: Promise<void> | null = null;

/**
 * Older todos were stored with raw-message excerpts as titles/summaries. Give
 * them a proper generated title and summary once the plugin loads.
 */
export function migrateLegacyTodos(context: PluginHandlerContext): void {
  if (migrationPromise) return;
  migrationPromise = (async () => {
    const todos = await listTodos();
    for (const todo of todos) {
      const needsCopy = (todo.copyVersion ?? 0) < CURRENT_COPY_VERSION;
      const needsChatName = !todo.anchor.chatName;
      if (!needsCopy && !needsChatName) continue;
      try {
        const resolved = await resolveMoment(context, {
          agentId: todo.anchor.agentId,
          workspaceId: todo.anchor.workspaceId ?? undefined,
          moment: momentInputForAnchor(todo.anchor),
        });
        if (!needsCopy) {
          if (resolved.meta.chatName) {
            await mutateTodos((draft) => {
              const current = draft.find((candidate) => candidate.id === todo.id);
              if (!current) return { result: undefined };
              current.anchor.chatName = resolved.meta.chatName ?? undefined;
              setTodoTitle(current, baseTitleOf(current), current.anchor);
              return { result: undefined, todos: draft };
            });
          }
          continue;
        }
        const fallback: TodoCopy = {
          title: todo.titleSource === "user" ? baseTitleOf(todo) : resolved.copy.title,
          summary:
            resolved.copy.summary ||
            todo.summary ||
            "Review this chat and decide what to do next",
        };
        const copy = await generateTodoCopy(
          context,
          resolved.meta,
          resolved.source,
          fallback,
        );
        await mutateTodos((draft) => {
          const current = draft.find((candidate) => candidate.id === todo.id);
          if (!current) return { result: undefined };
          current.anchor.chatName = resolved.meta.chatName ?? current.anchor.chatName;
          if (current.titleSource === "user") {
            setTodoTitle(current, baseTitleOf(current), current.anchor);
          } else {
            const nextBase = generatedBaseTitle(
              cleanTitle(copy.title) ?? baseTitleOf(current),
              current.anchor,
            );
            setTodoTitle(current, nextBase, current.anchor);
          }
          current.summary = copy.summary.trim().slice(0, 600);
          current.tag = copy.tag ? baseTodoTag(copy.tag) : baseTodoTag(current.tag);
          current.copyVersion = CURRENT_COPY_VERSION;
          delete current.copyPending;
          if (current.titleSource === undefined) current.titleSource = "generated";
          current.updatedAt = new Date().toISOString();
          return { result: undefined, todos: draft };
        });
      } catch (error) {
        console.error("[chat-todos] could not regenerate legacy todo copy:", error);
      }
    }
  })()
    .catch((error) => {
      console.error("[chat-todos] legacy todo migration failed:", error);
    })
    .finally(() => {
      migrationPromise = null;
    });
}

export async function listTodosHandler(
  _input: RpcInput<typeof listTodosRpc>,
  context: PluginHandlerContext,
) {
  reconcileLegacyTodoOrigins();
  migrateLegacyTodos(context);
  await syncPendingActions(context);
  await assignMissingTodoServerIds(context);
  return { todos: presentTodos(await listTodos()) };
}

export async function resolveRevealTargetHandler(
  input: RpcInput<typeof resolveRevealTargetRpc>,
  context: PluginHandlerContext,
) {
  try {
    return { target: await resolveRevealTarget(context, input) };
  } catch (error) {
    console.error("[chat-todos] could not resolve reveal target:", error);
    return { target: null };
  }
}

export async function addTodoFromLatestHandler(
  input: RpcInput<typeof addTodoFromLatestRpc>,
  context: PluginHandlerContext,
  settings?: TodoSettingsHandle,
) {
  await syncPendingActions(context);
  const mode = await readTodoMode(settings);
  const manual = input.manual === true || mode === "manual";
  const { anchor, copy: fallbackCopy, source, meta } = await resolveLatestMoment(
    context,
    input.agentId,
    input.workspaceId,
  );
  if (manual) {
    // Manual mode: the user typed the title/summary. No provider check, no AI
    // copy helper, no pending row, and the typed summary is stored as-is.
    const manualCopy: TodoCopy = {
      title: input.title ?? fallbackCopy.title,
      summary: input.summary ?? "",
      tag: "review",
    };
    const todo = newTodo(input.title, input.note, anchor, manualCopy, false, "manual");
    await mutateTodos((todos) => {
      todos.unshift(todo);
      return { result: undefined, todos };
    });
    return { todo: presentTodo(todo) };
  }
  const effectiveMeta = applyProviderSwitch(meta, input.providerSwitch);
  await ensureProviderReady(context, effectiveMeta);
  const copyPending = Boolean(effectiveMeta.provider);
  const todo = newTodo(input.title, input.note, anchor, fallbackCopy, copyPending, "manual");
  await mutateTodos((todos) => {
    todos.unshift(todo);
    return { result: undefined, todos };
  });
  if (copyPending) refineTodoCopy(context, todo.id, effectiveMeta, source, fallbackCopy);
  return { todo: presentTodo(todo) };
}

export async function addTodoFromMomentHandler(
  input: RpcInput<typeof addTodoFromMomentRpc>,
  context: PluginHandlerContext,
  settings?: TodoSettingsHandle,
) {
  await syncPendingActions(context);
  const mode = await readTodoMode(settings);
  const manual = input.manual === true || mode === "manual";
  const { anchor, copy: fallbackCopy, source, meta } = await resolveMoment(context, {
    agentId: input.agentId,
    workspaceId: input.workspaceId,
    moment: input.moment,
  });
  if (manual) {
    const manualCopy: TodoCopy = {
      title: input.title ?? fallbackCopy.title,
      summary: input.summary ?? "",
      tag: "review",
    };
    const todo = newTodo(input.title, input.note, anchor, manualCopy, false, "manual");
    await mutateTodos((todos) => {
      todos.unshift(todo);
      return { result: undefined, todos };
    });
    return { todo: presentTodo(todo) };
  }
  const effectiveMeta = applyProviderSwitch(meta, input.providerSwitch);
  await ensureProviderReady(context, effectiveMeta);
  const copyPending = Boolean(effectiveMeta.provider);
  const todo = newTodo(input.title, input.note, anchor, fallbackCopy, copyPending, "manual");
  await mutateTodos((todos) => {
    todos.unshift(todo);
    return { result: undefined, todos };
  });
  if (copyPending) refineTodoCopy(context, todo.id, effectiveMeta, source, fallbackCopy);
  return { todo: presentTodo(todo) };
}

async function rankingMetaForAgent(
  context: PluginHandlerContext,
  agentId: string,
  workspaceId?: string | null,
): Promise<AgentMeta | null> {
  try {
    const meta = await agentMetadata(context, agentId, workspaceId);
    return meta.provider?.trim() ? meta : null;
  } catch (error) {
    console.error("[chat-todos] could not read agent metadata for importance sort:", error);
    return null;
  }
}

const IMPORTANCE_RANK_RESULT_LIMIT = 24;
const importanceRankResults = new Map<string, string[]>();
const importanceRankInFlight = new Map<string, Promise<string[]>>();

function importanceRankKey(open: ChatTodo[]): string {
  const material = open.map((todo) => ({
    id: todo.id,
    updatedAt: todo.updatedAt,
    title: todo.baseTitle ?? todo.title,
    summary: todo.summary ?? "",
    tag: todo.tag ?? "",
    note: todo.note ?? "",
    origin: todo.origin ?? "",
    createdAt: todo.createdAt,
  }));
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

function rememberImportanceResult(key: string, order: string[]): void {
  importanceRankResults.delete(key);
  importanceRankResults.set(key, order);
  while (importanceRankResults.size > IMPORTANCE_RANK_RESULT_LIMIT) {
    const oldest = importanceRankResults.keys().next().value;
    if (oldest === undefined) break;
    importanceRankResults.delete(oldest);
  }
}

export async function rankTodosByImportanceHandler(
  input: RpcInput<typeof rankTodosByImportanceRpc>,
  context: PluginHandlerContext,
) {
  const open = (await listTodos()).filter((todo) => !todo.done && !todo.clearedAt);
  const ids = open.map((todo) => todo.id);
  if (ids.length <= 1) return { order: ids };

  const key = importanceRankKey(open);
  const cached = importanceRankResults.get(key);
  if (cached) return { order: [...cached] };
  const existing = importanceRankInFlight.get(key);
  if (existing) return { order: await existing };

  const task = (async () => {
    let meta = input.agentId
      ? await rankingMetaForAgent(context, input.agentId, input.workspaceId)
      : null;
    if (!meta) {
      for (const todo of open) {
        meta = await rankingMetaForAgent(
          context,
          todo.anchor.agentId,
          todo.anchor.workspaceId,
        );
        if (meta) break;
      }
    }
    if (!meta?.provider) {
      throw new Error("Couldn't sort by importance: no provider is available.");
    }

    try {
      const order = await rankTodosByImportance(
        context,
        {
          provider: meta.provider,
          model: meta.model,
          modeId: meta.modeId,
          cwd: meta.cwd,
          agentTitle: meta.agentTitle,
        },
        open.map((todo) => ({
          id: todo.id,
          title: todo.baseTitle ?? todo.title,
          summary: todo.summary,
          tag: todo.tag ? baseTodoTag(todo.tag) : undefined,
          chatName: todo.anchor.chatName ?? todo.anchor.agentTitle,
          note: todo.note,
          origin: todo.origin,
          createdAt: todo.createdAt,
          updatedAt: todo.updatedAt,
        })),
      );
      rememberImportanceResult(key, order);
      return order;
    } catch (error) {
      console.error("[chat-todos] importance sort failed:", error);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn't sort by importance: ${message}`);
    }
  })();
  importanceRankInFlight.set(key, task);
  try {
    return { order: await task };
  } finally {
    if (importanceRankInFlight.get(key) === task) importanceRankInFlight.delete(key);
  }
}

export async function updateTodoHandler(
  input: RpcInput<typeof updateTodoRpc>,
  context: PluginHandlerContext,
) {
  await syncPendingActions(context);
  const { todo } = await mutateTodos((todos) => {
    const index = todos.findIndex((todo) => todo.id === input.id);
    const current = todos[index];
    if (!current) throw new Error("Couldn't update this todo: it no longer exists.");
    const now = new Date().toISOString();
    const updated: ChatTodo = { ...current, updatedAt: now };
    if (input.title !== undefined) {
      const title = cleanTitle(input.title);
      if (!title) throw new Error("Couldn't save todo: title can't be empty.");
      const preferences = getTodoPreferences();
      let baseTitle = title;
      if (preferences.useChatNameInTitle) {
        const chatName = chatNameForAnchor(current.anchor);
        if (chatName) baseTitle = stripLeadingChatNamePrefix(title, chatName);
      }
      const titled = titleFieldsForSetting(
        baseTitle,
        current.anchor,
        preferences.useChatNameInTitle,
      );
      updated.title = titled.title;
      if (titled.baseTitle !== undefined) updated.baseTitle = titled.baseTitle;
      else delete updated.baseTitle;
      updated.titleSource = "user";
    }
    if (input.note !== undefined) {
      const note = input.note?.trim();
      if (note) updated.note = note.slice(0, 2000);
      else delete updated.note;
    }
    if (input.done !== undefined && input.done !== current.done) {
      updated.done = input.done;
      if (input.done) updated.completedAt = now;
      else delete updated.completedAt;
    }
    todos[index] = updated;
    return { result: { todo: updated }, todos };
  });
  return { todo: presentTodo(todo) };
}

export async function removeTodoHandler(input: RpcInput<typeof removeTodoRpc>) {
  return mutateTodos((todos) => {
    const index = todos.findIndex((todo) => todo.id === input.id);
    if (index < 0) throw new Error("Couldn't remove this todo: it no longer exists.");
    todos.splice(index, 1);
    return { result: { ok: true as const }, todos };
  });
}

export async function clearCompletedHandler(_input: RpcInput<typeof clearCompletedRpc>) {
  return mutateTodos((todos) => {
    // Auto-cleared items are displayed as completed alongside manually checked
    // ones, so Clear removes both kinds from the completed section.
    const remaining = todos.filter((todo) => !todo.done && !todo.clearedAt);
    const removed = todos.length - remaining.length;
    if (removed === 0) return { result: { removed: 0 } };
    return { result: { removed }, todos: remaining };
  });
}

export async function restoreClearedHandler(input: RpcInput<typeof restoreClearedRpc>) {
  return mutateTodos((todos) => {
    const now = new Date().toISOString();
    // With no id/since, Undo restores every auto-cleared todo from the last hour,
    // across all chats, not just the most recent clear batch.
    const cutoff = input.since ?? new Date(Date.now() - CLEARED_UNDO_WINDOW_MS).toISOString();
    let restored = 0;
    for (const todo of todos) {
      if (!todo.clearedAt) continue;
      const matches = input.id ? todo.id === input.id : todo.clearedAt >= cutoff;
      if (!matches) continue;
      delete todo.clearedAt;
      // An undone auto todo becomes a regular checklist item so it is not
      // cleared again on the next reply.
      todo.origin = "manual";
      todo.updatedAt = now;
      restored += 1;
    }
    if (restored === 0) return { result: { restored: 0 } };
    return { result: { restored }, todos };
  });
}

export async function recheckTodosHandler(
  _input: RpcInput<typeof recheckTodosRpc>,
  context: PluginHandlerContext,
) {
  return recheckOpenTodos(context);
}

export function watchTodosHandler(
  _input: unknown,
  context: PluginSubscriptionContext,
) {
  reconcileLegacyTodoOrigins();
  migrateLegacyTodos(context);
  void assignMissingTodoServerIds(context);
  let latest: ChatTodo[] = [];
  let loaded = false;
  const unsubscribeStore = subscribeTodos((todos) => {
    latest = todos;
    loaded = true;
    void context.push({ todos: presentTodos(todos) });
  });
  const unsubscribePending = subscribePendingActions(() => {
    void context.push({ todos: presentTodos(latest) });
  });
  const unsubscribePreferences = subscribeTodoPreferences(() => {
    if (!loaded) return;
    void context.push({ todos: presentTodos(latest) });
  });
  void syncPendingActions(context);
  return () => {
    unsubscribeStore();
    unsubscribePending();
    unsubscribePreferences();
  };
}
