import type {
  PluginHandlerContext,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import { displayedTodoTitle } from "../shared/title";
import { baseTodoTag, type ChatTodo } from "../shared/todos";
import { getTodoPreferences } from "./sync";

type PermissionBeforeEvent = PluginHookPayload<"agent.permission.before">;
type PermissionAfterEvent = PluginHookPayload<"agent.permission.after">;
type AgentClosedEvent =
  | PluginHookPayload<"agent.close.after">
  | PluginHookPayload<"agent.archive.after">;
type PaseoApi = PluginHandlerContext["paseo"];

const SYNC_THROTTLE_MS = 1500;

/** Pending permission/question request ids per agent/chat. */
const pendingByAgent = new Map<string, Set<string>>();
/** Last hook revision per agent, used to avoid letting a stale list overwrite live events. */
const agentRevisions = new Map<string, number>();
const listeners = new Set<() => void>();
let revision = 0;
let syncPromise: Promise<void> | null = null;
let lastSyncAt = 0;

function notifyPendingChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      console.error("[chat-todos] pending-action listener failed:", error);
    }
  }
}

function bumpAgentRevision(agentId: string): void {
  revision += 1;
  agentRevisions.set(agentId, revision);
}

function isWaitingForActionNow(agentId: string): boolean {
  return (pendingByAgent.get(agentId)?.size ?? 0) > 0;
}

/**
 * True while Paseo has an unanswered question/permission/plan/mode prompt for
 * this chat's agent — the agent cannot proceed until the user responds.
 */
export function isWaitingForUserAction(agentId: string): boolean {
  return isWaitingForActionNow(agentId);
}

export function subscribePendingActions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function handleAgentPermissionBefore(event: PermissionBeforeEvent): void {
  const agentId = event.agent.id;
  const requestId = event.request.id;
  bumpAgentRevision(agentId);
  let requests = pendingByAgent.get(agentId);
  if (!requests) {
    requests = new Set();
    pendingByAgent.set(agentId, requests);
  }
  if (requests.has(requestId)) return;
  const wasWaiting = requests.size > 0;
  requests.add(requestId);
  if (!wasWaiting) notifyPendingChanged();
}

export function handleAgentPermissionAfter(event: PermissionAfterEvent): void {
  const agentId = event.agent.id;
  bumpAgentRevision(agentId);
  const requests = pendingByAgent.get(agentId);
  if (!requests) return;
  const removed = requests.delete(event.requestId);
  if (requests.size === 0) pendingByAgent.delete(agentId);
  if (removed && !isWaitingForActionNow(agentId)) notifyPendingChanged();
}

export function handleAgentClosed(event: AgentClosedEvent): void {
  const agentId = event.agent.id;
  bumpAgentRevision(agentId);
  const requests = pendingByAgent.get(agentId);
  if (!requests) return;
  pendingByAgent.delete(agentId);
  if (requests.size > 0) notifyPendingChanged();
}

function samePendingState(
  left: Map<string, Set<string>>,
  right: Map<string, Set<string>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [agentId, requests] of left) {
    const other = right.get(agentId);
    if (!other || other.size !== requests.size) return false;
    for (const requestId of requests) {
      if (!other.has(requestId)) return false;
    }
  }
  return true;
}

/**
 * Reconciles in-memory pending prompts with Paseo's agent snapshots (needed after
 * a plugin reload while a prompt is already open). Live hook events that arrived
 * during the list call win for their agent.
 */
export function syncPendingActions(context: PluginHandlerContext): Promise<void> {
  if (syncPromise) return syncPromise;
  if (Date.now() - lastSyncAt < SYNC_THROTTLE_MS) return Promise.resolve();
  lastSyncAt = Date.now();
  const startRevision = revision;
  const paseo: PaseoApi = context.paseo;
  const run = async () => {
    try {
      const next = new Map<string, Set<string>>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const result = await paseo.agents.list({
          filter: { includeBackground: true, includeArchived: false },
          page: cursor ? { limit: 200, cursor } : { limit: 200 },
        });
        for (const entry of result.entries) {
          const agentId = entry.agent.id;
          if ((agentRevisions.get(agentId) ?? 0) > startRevision) continue;
          const requests = entry.agent.pendingPermissions ?? [];
          if (requests.length > 0) {
            next.set(agentId, new Set(requests.map((request) => request.id)));
          }
        }
        const nextCursor = result.pageInfo.nextCursor;
        if (!result.pageInfo.hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      // Preserve live hook updates that arrived while the list call(s) were in flight.
      for (const [agentId, rev] of agentRevisions) {
        if (rev > startRevision) {
          const live = pendingByAgent.get(agentId);
          if (live && live.size > 0) {
            next.set(agentId, new Set(live));
          } else {
            next.delete(agentId);
          }
        }
      }
      const stateChanged = !samePendingState(pendingByAgent, next);
      if (stateChanged) {
        pendingByAgent.clear();
        for (const [agentId, requests] of next) pendingByAgent.set(agentId, requests);
      }
      for (const [agentId, rev] of agentRevisions) {
        if (rev <= startRevision && !pendingByAgent.has(agentId)) {
          agentRevisions.delete(agentId);
        }
      }
      if (stateChanged) notifyPendingChanged();
    } catch (error) {
      console.warn("[chat-todos] couldn't check Paseo pending prompts:", error);
    }
  };
  syncPromise = run().finally(() => {
    syncPromise = null;
  });
  return syncPromise;
}

/**
 * Effective tag for display: Action Needed only while Paseo is actively waiting
 * on the user in that chat; otherwise the stored base tag (Complete or Review),
 * with legacy stored action_needed values falling back to Review.
 */
export function presentTodo(todo: ChatTodo): ChatTodo {
  const preferences = getTodoPreferences();
  const waiting =
    !todo.done && !todo.clearedAt && isWaitingForActionNow(todo.anchor.agentId);
  return {
    ...todo,
    title: displayedTodoTitle(todo, preferences.useChatNameInTitle),
    anchor: { ...todo.anchor },
    tag: waiting ? "action_needed" : baseTodoTag(todo.tag),
  };
}

export function presentTodos(todos: ChatTodo[]): ChatTodo[] {
  return todos.map(presentTodo);
}
