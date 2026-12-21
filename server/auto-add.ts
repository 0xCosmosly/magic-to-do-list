import type {
  PluginHookContext,
  PluginHookPayload,
  PluginSettings,
} from "@getpaseo/plugin/server";
import type { todoSettings } from "../shared/settings";
import { addGeneratedTodo } from "./handlers";
import {
  beginPendingAutoAdd,
  clearAddressedForFinishedTurn,
  endPendingAutoAdd,
  hasNewerUserReplyAddressingTurn,
  type PendingAutoAddTask,
} from "./auto-clear";
import { resolveTurnMoment } from "./moments";
import { listTodos } from "./store";
import { AUTO_ADD_THRESHOLD, evaluateAutoTodo, type AutoTodoDecision } from "./summarize";

type TurnAfterEvent = PluginHookPayload<"agent.turn.after">;
type TodoSettingsHandle = PluginSettings<typeof todoSettings.schema>;

const inFlight = new Set<string>();

/**
 * After an interactive agent finishes a turn, optionally ask the hidden helper
 * whether the turn clears the auto-add threshold. Only completed turns that
 * score at or above AUTO_ADD_THRESHOLD become todos; failures, cancellations,
 * background helpers, slash commands, and turns already in the list are skipped.
 */
export async function handleAgentTurnAfter(
  event: TurnAfterEvent,
  context: PluginHookContext,
  settings: TodoSettingsHandle,
): Promise<void> {
  if (event.agent.background) return;
  const settingsState = await settings.read();
  if (settingsState.status === "ready" && settingsState.values.mode === "manual") {
    // Manual mode has no hidden background helpers at all.
    return;
  }
  // A user reply may address earlier auto todos even when this turn fails or
  // is canceled, and in Auto-Add/Full Auto. Manual mode returned above so no
  // helper runs there. The helper decides whether the reply actually addresses
  // them (a subject change keeps them).
  await clearAddressedForFinishedTurn(event, context, settings);
  if (event.outcome.kind !== "completed") return;
  if (!event.turnId) return;

  const turnId = event.turnId;
  const key = `${event.agent.id}:${turnId}`;
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try {
    if (settingsState.status !== "ready") {
      if (settingsState.status === "invalid") {
        console.error("[chat-todos] auto-add settings invalid:", settingsState.error);
      }
      return;
    }
    if (settingsState.values.mode !== "full_auto") return;

    const existing = await listTodos();
    if (
      existing.some(
        (todo) => todo.anchor.agentId === event.agent.id && todo.anchor.turnId === turnId,
      )
    ) {
      return;
    }

    const moment = await resolveTurnMoment(context, {
      agentId: event.agent.id,
      workspaceId: event.agent.workspaceId,
      turnId,
    });
    if (!moment) return;
    if (!moment.userRequest?.trim()) return;
    if (!moment.finalReply?.trim() && moment.toolCalls.length === 0) return;

    const meta = {
      ...moment.meta,
      provider: moment.meta.provider?.trim() || event.agent.provider,
      cwd: moment.meta.cwd?.trim() || event.agent.cwd,
      agentTitle: moment.meta.agentTitle ?? event.agent.title ?? null,
    };
    const task: PendingAutoAddTask = {
      title: moment.userRequest.trim().slice(0, 160),
      summary: (moment.finalReply?.trim() || moment.toolCalls.join("; ")).slice(0, 500),
    };
    const pending = beginPendingAutoAdd(event.agent.id, moment.anchor, task);
    let decision: AutoTodoDecision;
    try {
      decision = await evaluateAutoTodo(context, meta, {
        userRequest: moment.userRequest,
        finalReply: moment.finalReply,
        toolCalls: moment.toolCalls,
        chatName: moment.meta.chatName,
        agentTitle: meta.agentTitle,
      });
    } finally {
      endPendingAutoAdd(pending);
    }
    if (pending.canceled) {
      console.log(
        `[chat-todos] auto-add skipped turn ${turnId}: addressed by a newer user reply`,
      );
      return;
    }
    const latestSettings = await settings.read();
    if (
      latestSettings.status !== "ready" ||
      latestSettings.values.mode !== "full_auto"
    ) {
      return;
    }
    if (decision.score < AUTO_ADD_THRESHOLD) {
      console.log(
        `[chat-todos] auto-add skipped turn ${turnId} (score ${decision.score}, threshold ${AUTO_ADD_THRESHOLD})`,
      );
      return;
    }
    const addressalConfig = {
      provider: meta.provider?.trim() || undefined,
      model: meta.model,
      modeId: meta.modeId,
      cwd: meta.cwd?.trim() || event.agent.cwd,
      agentTitle: meta.agentTitle ?? null,
    };
    if (
      await hasNewerUserReplyAddressingTurn(
        context,
        addressalConfig,
        event.agent.id,
        moment.anchor,
        task,
      )
    ) {
      console.log(
        `[chat-todos] auto-add skipped turn ${turnId}: addressed by a newer reply`,
      );
      return;
    }
    const added = await addGeneratedTodo(moment.anchor, decision.copy);
    if (added) {
      console.log(
        `[chat-todos] ${added.replaced ? "auto-updated" : "auto-added"} "${added.todo.title}" for turn ${turnId} (score ${decision.score})`,
      );
    }
  } catch (error) {
    console.error("[chat-todos] auto-add failed:", error);
  } finally {
    inFlight.delete(key);
  }
}
