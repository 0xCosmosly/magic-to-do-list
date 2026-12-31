import type {
  PluginHandlerContext,
  PluginHookPayload,
  PluginSettings,
} from "@getpaseo/plugin/server";
import type { todoSettings } from "../shared/settings";
import type { ChatTodo, TodoTag } from "../shared/todos";
import {
  agentMetadata,
  fetchTimelineEntriesSinceAnchor,
  latestUserMessageEntry,
  realUserMessagesAfterAnchor,
  type TimelineEntry,
} from "./moments";
import { listTodos, mutateTodos } from "./store";
import {
  evaluateTodoAddressal,
  evaluateTodoCleanup,
  type AddressalCandidate,
  type SummaryAgentConfig,
} from "./summarize";

type TurnUserMessage = { entry: TimelineEntry; epoch: string };
type TodoSettingsHandle = PluginSettings<typeof todoSettings.schema>;

async function isManualMode(settings?: TodoSettingsHandle): Promise<boolean> {
  if (!settings) return false;
  try {
    const state = await settings.read();
    return state.status === "ready" && state.values.mode === "manual";
  } catch {
    return false;
  }
}

export type PendingAutoAddTask = {
  title: string;
  summary?: string;
  tag?: TodoTag;
};

export type PendingAutoAddToken = {
  tokenId: string;
  candidateId: string;
  agentId: string;
  anchor: ChatTodo["anchor"];
  task: PendingAutoAddTask;
  canceled: boolean;
};

let pendingSequence = 0;
const pendingAutoAdds = new Set<PendingAutoAddToken>();

/** Registers an in-flight auto-add so a reply that arrives mid-evaluation can cancel it if it addresses the turn. */
export function beginPendingAutoAdd(
  agentId: string,
  anchor: ChatTodo["anchor"],
  task: PendingAutoAddTask,
): PendingAutoAddToken {
  pendingSequence += 1;
  const tokenId = `p${pendingSequence}`;
  const token: PendingAutoAddToken = {
    tokenId,
    candidateId: `pending:${tokenId}`,
    agentId,
    anchor,
    task: {
      title: task.title.trim().slice(0, 160),
      ...(task.summary?.trim() ? { summary: task.summary.trim().slice(0, 600) } : {}),
      ...(task.tag ? { tag: task.tag } : {}),
    },
    canceled: false,
  };
  pendingAutoAdds.add(token);
  return token;
}

export function endPendingAutoAdd(token: PendingAutoAddToken): void {
  pendingAutoAdds.delete(token);
}

export function hasPendingAutoAddForAgent(agentId: string): boolean {
  for (const token of pendingAutoAdds) {
    if (token.agentId === agentId) return true;
  }
  return false;
}

function anchorBeforeUserMessage(
  anchor: ChatTodo["anchor"],
  userEntry: TimelineEntry,
  userEpoch: string,
): boolean {
  const sameEpoch = !anchor.epoch || !userEpoch || anchor.epoch === userEpoch;
  if (sameEpoch && anchor.seqStart !== undefined) {
    return anchor.seqStart < userEntry.seqStart;
  }
  const anchorTime = Date.parse(anchor.timestamp);
  const userTime = Date.parse(userEntry.timestamp);
  return Number.isFinite(anchorTime) && Number.isFinite(userTime) && anchorTime < userTime;
}

function pendingTokenBeforeUserMessage(
  token: PendingAutoAddToken,
  agentId: string,
  userEntry: TimelineEntry,
  userEpoch: string,
): boolean {
  if (token.agentId !== agentId || token.canceled) return false;
  if (token.anchor.turnId && userEntry.turnId && token.anchor.turnId === userEntry.turnId) {
    return false;
  }
  return anchorBeforeUserMessage(token.anchor, userEntry, userEpoch);
}

function hasOpenAutoTodos(todos: ChatTodo[], agentId: string): boolean {
  return todos.some(
    (todo) =>
      todo.anchor.agentId === agentId &&
      todo.origin !== "manual" &&
      !todo.done &&
      !todo.clearedAt,
  );
}

function isCandidateForUserMessage(
  todo: ChatTodo,
  agentId: string,
  userEntry: TimelineEntry,
  userEpoch: string,
): boolean {
  if (todo.origin === "manual" || todo.done || todo.clearedAt) return false;
  if (todo.anchor.agentId !== agentId) return false;
  if (todo.anchor.turnId && userEntry.turnId && todo.anchor.turnId === userEntry.turnId) {
    return false;
  }
  return anchorBeforeUserMessage(todo.anchor, userEntry, userEpoch);
}

function userMessageText(entry: TimelineEntry): string {
  return entry.item.type === "user_message" ? entry.item.text.trim() : "";
}

type TurnAddressalOutcome = {
  checked: boolean;
  candidateCount: number;
  clearedTodoIds: string[];
  canceledPendingIds: string[];
};

const turnDeterminations = new Map<string, Promise<TurnAddressalOutcome>>();

export function clearTurnDeterminationsForAgent(agentId: string): void {
  const prefix = `${agentId}:`;
  for (const key of turnDeterminations.keys()) {
    if (key.startsWith(prefix)) turnDeterminations.delete(key);
  }
}

const emptyOutcome = (): TurnAddressalOutcome => ({
  checked: false,
  candidateCount: 0,
  clearedTodoIds: [],
  canceledPendingIds: [],
});

type AgentFallback = {
  provider?: string;
  cwd?: string | null;
  agentTitle?: string | null;
  workspaceId?: string | null;
};

/**
 * Asks the hidden helper whether this turn's user message actually addresses
 * any open auto-added todos (or in-flight auto-adds) in that chat. Unrelated
 * messages, such as changing the subject, leave the todos open. Only addressed
 * items are soft-cleared (visible todos) or canceled (pending auto-adds).
 */
async function determineAddressedForTurn(
  context: PluginHandlerContext,
  agentId: string,
  turnId: string,
  userEntry: TimelineEntry,
  epoch: string,
  fallback: AgentFallback,
): Promise<TurnAddressalOutcome> {
  const key = `${agentId}:${turnId}`;
  const existing = turnDeterminations.get(key);
  if (existing) return existing;
  for (const candidateKey of turnDeterminations.keys()) {
    if (candidateKey !== key && candidateKey.startsWith(`${agentId}:`)) {
      turnDeterminations.delete(candidateKey);
    }
  }

  const promise = (async (): Promise<TurnAddressalOutcome> => {
    const todos = await listTodos();
    const todoCandidates = todos.filter((todo) =>
      isCandidateForUserMessage(todo, agentId, userEntry, epoch),
    );
    const pendingCandidates = [...pendingAutoAdds].filter((token) =>
      pendingTokenBeforeUserMessage(token, agentId, userEntry, epoch),
    );
    if (todoCandidates.length === 0 && pendingCandidates.length === 0) {
      return { checked: true, candidateCount: 0, clearedTodoIds: [], canceledPendingIds: [] };
    }

    const meta = await agentMetadata(
      context,
      agentId,
      fallback.workspaceId ?? todoCandidates[0]?.anchor.workspaceId ?? undefined,
    );
    const config: SummaryAgentConfig = {
      provider: meta.provider?.trim() || fallback.provider?.trim(),
      model: meta.model,
      modeId: meta.modeId,
      cwd: meta.cwd?.trim() || fallback.cwd?.trim(),
      agentTitle:
        meta.agentTitle ??
        fallback.agentTitle ??
        meta.chatName ??
        todoCandidates[0]?.anchor.chatName ??
        null,
    };
    const candidates: AddressalCandidate[] = [
      ...todoCandidates.map((todo) => ({
        id: `todo:${todo.id}`,
        title: todo.title,
        summary: todo.summary,
        excerpt: todo.anchor.excerpt,
        tag: todo.tag,
      })),
      ...pendingCandidates.map((token) => ({
        id: token.candidateId,
        title: token.task.title,
        summary: token.task.summary,
        excerpt: token.anchor.excerpt,
        tag: token.task.tag,
      })),
    ];

    const addressed = await evaluateTodoAddressal(context, config, {
      userMessage: userMessageText(userEntry),
      chatName: meta.chatName ?? meta.agentTitle ?? null,
      candidates,
    });

    const canceledPendingIds: string[] = [];
    for (const token of pendingCandidates) {
      if (!addressed.has(token.candidateId)) continue;
      token.canceled = true;
      canceledPendingIds.push(token.tokenId);
    }

    const addressedTodoIds = todoCandidates
      .filter((todo) => addressed.has(`todo:${todo.id}`))
      .map((todo) => todo.id);
    let clearedTodoIds: string[] = [];
    if (addressedTodoIds.length > 0) {
      const now = new Date().toISOString();
      await mutateTodos((draft) => {
        const cleared: string[] = [];
        for (const todo of draft) {
          if (!addressedTodoIds.includes(todo.id)) continue;
          // Re-check: the item may have been updated by a newer turn while we waited.
          if (!isCandidateForUserMessage(todo, agentId, userEntry, epoch)) continue;
          todo.clearedAt = now;
          todo.updatedAt = now;
          cleared.push(todo.id);
        }
        if (cleared.length === 0) return { result: undefined };
        clearedTodoIds = cleared;
        return { result: undefined, todos: draft };
      });
    }

    if (clearedTodoIds.length > 0) {
      console.log(
        `[chat-todos] auto-cleared ${clearedTodoIds.length} addressed todo(s) for turn ${turnId}`,
      );
    }
    if (canceledPendingIds.length > 0) {
      console.log(
        `[chat-todos] canceled ${canceledPendingIds.length} pending auto-add(s) addressed by turn ${turnId}`,
      );
    }
    if (
      clearedTodoIds.length === 0 &&
      canceledPendingIds.length === 0 &&
      todoCandidates.length + pendingCandidates.length > 0
    ) {
      console.log(
        `[chat-todos] reply for turn ${turnId} did not address ${candidates.length} open todo candidate(s); kept`,
      );
    }
    return {
      checked: true,
      candidateCount: candidates.length,
      clearedTodoIds,
      canceledPendingIds,
    };
  })().catch((error) => {
    console.error("[chat-todos] auto-clear determination failed:", error);
    return emptyOutcome();
  });

  turnDeterminations.set(key, promise);
  void promise.then((outcome) => {
    // Retry on a later hook (such as turn end) if the determination failed.
    if (!outcome.checked && turnDeterminations.get(key) === promise) {
      turnDeterminations.delete(key);
    }
  });
  return promise;
}

/**
 * Safety re-check after the auto-add helper finishes: if a newer real user
 * message arrived since the turn's anchor, ask the helper whether it actually
 * addresses that turn. Unrelated messages (a new subject) do not block adding.
 * On helper failure, skip adding rather than risk a stale todo.
 */
export async function hasNewerUserReplyAddressingTurn(
  context: PluginHandlerContext,
  config: SummaryAgentConfig,
  agentId: string,
  anchor: ChatTodo["anchor"],
  task: PendingAutoAddTask,
): Promise<boolean> {
  const page = await context.paseo.agents.ref(agentId).timeline.refetch({
    direction: "tail",
    limit: 8,
    wholeTurns: true,
  });
  const entries = page.entries as TimelineEntry[];
  const latest = latestUserMessageEntry(entries, entries.length - 1);
  if (!latest) return false;
  if (anchor.turnId && latest.turnId && anchor.turnId === latest.turnId) return false;
  if (!anchorBeforeUserMessage(anchor, latest, page.epoch)) return false;

  try {
    const addressed = await evaluateTodoAddressal(context, config, {
      userMessage: userMessageText(latest),
      chatName: config.agentTitle ?? null,
      candidates: [
        {
          id: "turn",
          title: task.title,
          summary: task.summary,
          tag: task.tag,
        },
      ],
    });
    return addressed.has("turn");
  } catch (error) {
    console.error(
      "[chat-todos] could not determine whether a newer reply addressed this turn; skipping auto-add:",
      error,
    );
    return true;
  }
}

async function fetchTurnUserMessage(
  context: PluginHandlerContext,
  agentId: string,
  turnId: string,
): Promise<TurnUserMessage | null> {
  try {
    const page = await context.paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 4,
      wholeTurns: true,
    });
    const entries = (page.entries as TimelineEntry[]).filter((entry) => entry.turnId === turnId);
    const entry = latestUserMessageEntry(entries, entries.length - 1);
    if (!entry) return null;
    return { entry, epoch: page.epoch };
  } catch (error) {
    console.error("[chat-todos] could not read the user message for a turn:", error);
    return null;
  }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * At turn start, read the user's message and determine (via the hidden helper)
 * whether it addresses open auto todos in this chat. The user message is
 * normally already on the timeline, but poll briefly in case a provider records
 * it slightly after the turn begins.
 */
export async function handleAgentTurnBefore(
  event: PluginHookPayload<"agent.turn.before">,
  context: PluginHandlerContext,
  settings?: TodoSettingsHandle,
): Promise<void> {
  if (event.agent.background || !event.turnId) return;
  if (await isManualMode(settings)) return;
  const agentId = event.agent.id;
  const turnId = event.turnId;
  try {
    const hasCandidates =
      hasOpenAutoTodos(await listTodos(), agentId) || hasPendingAutoAddForAgent(agentId);
    if (!hasCandidates) return;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const user = await fetchTurnUserMessage(context, agentId, turnId);
      if (user) {
        await determineAddressedForTurn(context, agentId, turnId, user.entry, user.epoch, {
          provider: event.agent.provider,
          cwd: event.agent.cwd,
          agentTitle: event.agent.title,
          workspaceId: event.agent.workspaceId,
        });
        return;
      }
      await delay(300);
    }
  } catch (error) {
    console.error("[chat-todos] auto-clear before turn failed:", error);
  }
}

/**
 * Fallback for turn endings (including failed/canceled turns): if the turn
 * started with a real user message, determine whether it addressed earlier
 * auto todos for that chat.
 */
export async function clearAddressedForFinishedTurn(
  event: Pick<PluginHookPayload<"agent.turn.after">, "agent" | "turnId">,
  context: PluginHandlerContext,
  settings?: TodoSettingsHandle,
): Promise<void> {
  if (event.agent.background || !event.turnId) return;
  if (await isManualMode(settings)) return;
  const agentId = event.agent.id;
  const turnId = event.turnId;
  try {
    const hasCandidates =
      hasOpenAutoTodos(await listTodos(), agentId) || hasPendingAutoAddForAgent(agentId);
    if (!hasCandidates) return;
    const user = await fetchTurnUserMessage(context, agentId, turnId);
    if (!user) return;
    await determineAddressedForTurn(context, agentId, turnId, user.entry, user.epoch, {
      provider: event.agent.provider,
      cwd: event.agent.cwd,
      agentTitle: event.agent.title,
      workspaceId: event.agent.workspaceId,
    });
  } catch (error) {
    console.error("[chat-todos] auto-clear after turn failed:", error);
  }
}

export type CleanupPassResult = {
  checked: number;
  cleared: number;
  kept: number;
  skipped: number;
};

/**
 * One-shot maintenance pass over open todos (manual or auto). For each todo
 * that has real user messages after its anchor, ask the hidden helper whether
 * any later message already addressed it; addressed items are soft-cleared so
 * they can still be restored individually from the Undo picker. Todos with no
 * later user messages are left open.
 */
export async function recheckOpenTodos(
  context: PluginHandlerContext,
): Promise<CleanupPassResult> {
  const open = (await listTodos()).filter((todo) => !todo.done && !todo.clearedAt);
  const result: CleanupPassResult = { checked: 0, cleared: 0, kept: 0, skipped: 0 };
  const byAgent = new Map<string, ChatTodo[]>();
  for (const todo of open) {
    const list = byAgent.get(todo.anchor.agentId) ?? [];
    list.push(todo);
    byAgent.set(todo.anchor.agentId, list);
  }

  type CleanupJob = {
    todo: ChatTodo;
    config: SummaryAgentConfig;
    chatName: string | null;
    userMessages: string[];
  };
  const jobs: CleanupJob[] = [];
  for (const [agentId, agentTodos] of byAgent) {
    let meta;
    try {
      meta = await agentMetadata(context, agentId, agentTodos[0]?.anchor.workspaceId);
    } catch (error) {
      console.error(`[chat-todos] cleanup could not load chat ${agentId}:`, error);
      result.skipped += agentTodos.length;
      continue;
    }
    const oldest = [...agentTodos].sort((a, b) => {
      const aTime = Date.parse(a.anchor.timestamp);
      const bTime = Date.parse(b.anchor.timestamp);
      return (Number.isFinite(aTime) ? aTime : 0) - (Number.isFinite(bTime) ? bTime : 0);
    })[0]!;
    let entries: TimelineEntry[];
    let epoch: string;
    try {
      const timeline = await fetchTimelineEntriesSinceAnchor(context, agentId, oldest.anchor);
      entries = timeline.entries;
      epoch = timeline.epoch;
    } catch (error) {
      console.error(`[chat-todos] cleanup could not read timeline for ${agentId}:`, error);
      result.skipped += agentTodos.length;
      continue;
    }

    for (const todo of agentTodos) {
      const later = realUserMessagesAfterAnchor(entries, todo.anchor, epoch);
      if (later.length === 0) {
        result.skipped += 1;
        continue;
      }
      const userMessages = later
        .slice(-10)
        .map((entry) => (entry.item.type === "user_message" ? entry.item.text.trim() : ""))
        .filter(Boolean);
      const config: SummaryAgentConfig = {
        provider: meta.provider?.trim() || todo.anchor.provider?.trim(),
        model: meta.model,
        modeId: meta.modeId,
        cwd: meta.cwd?.trim(),
        agentTitle: meta.agentTitle ?? todo.anchor.chatName ?? todo.anchor.agentTitle ?? null,
      };
      jobs.push({
        todo,
        config,
        chatName: meta.chatName ?? todo.anchor.chatName ?? null,
        userMessages,
      });
    }
  }

  const clearIds = new Set<string>();
  let cursor = 0;
  const workerCount = Math.min(3, jobs.length);
  const runWorker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor];
      cursor += 1;
      if (!job) continue;
      try {
        result.checked += 1;
        const addressed = await evaluateTodoCleanup(context, job.config, {
          chatName: job.chatName,
          candidates: [
            {
              id: job.todo.id,
              title: job.todo.title,
              summary: job.todo.summary,
              excerpt: job.todo.anchor.excerpt,
              tag: job.todo.tag,
            },
          ],
          userMessages: job.userMessages,
        });
        if (addressed.has(job.todo.id)) {
          clearIds.add(job.todo.id);
        } else {
          result.kept += 1;
          console.log(
            `[chat-todos] cleanup kept "${job.todo.title}": later messages did not address it`,
          );
        }
      } catch (error) {
        result.skipped += 1;
        console.error(`[chat-todos] cleanup could not judge "${job.todo.title}":`, error);
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (clearIds.size > 0) {
    const now = new Date().toISOString();
    await mutateTodos((draft) => {
      let cleared = 0;
      for (const todo of draft) {
        if (!clearIds.has(todo.id) || todo.done || todo.clearedAt) continue;
        todo.clearedAt = now;
        todo.updatedAt = now;
        cleared += 1;
        console.log(
          `[chat-todos] cleanup cleared "${todo.title}" (already addressed in later chat messages)`,
        );
      }
      if (cleared === 0) return { result: undefined };
      result.cleared = cleared;
      return { result: undefined, todos: draft };
    });
  }
  console.log(
    `[chat-todos] cleanup pass: checked ${result.checked}, cleared ${result.cleared}, kept ${result.kept}, skipped ${result.skipped}`,
  );
  return result;
}

let legacyReconcilePromise: Promise<void> | null = null;

/**
 * Older auto-added todos had no `origin`. Mark them as auto so the helper-based
 * auto-clear behavior applies to them too. They are not cleared blindly just
 * because a later message exists; the next reply is judged by the helper.
 */
export function reconcileLegacyTodoOrigins(): void {
  if (legacyReconcilePromise) return;
  legacyReconcilePromise = (async () => {
    const todos = await listTodos();
    if (!todos.some((todo) => !todo.origin)) return;
    let marked = 0;
    await mutateTodos((draft) => {
      for (const todo of draft) {
        if (todo.origin) continue;
        todo.origin = "auto";
        marked += 1;
      }
      if (marked === 0) return { result: undefined };
      return { result: undefined, todos: draft };
    });
    if (marked > 0) {
      console.log(`[chat-todos] marked ${marked} legacy todo(s) as auto`);
    }
  })()
    .catch((error) => {
      console.error("[chat-todos] legacy auto-todo reconcile failed:", error);
    })
    .finally(() => {
      legacyReconcilePromise = null;
    });
}
