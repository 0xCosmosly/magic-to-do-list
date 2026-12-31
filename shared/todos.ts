import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const todoRoleSchema = z.enum(["user", "assistant", "tool", "other"]);
export const todoTagSchema = z.enum(["complete", "action_needed", "review"]);

export const todoAnchorSchema = z.object({
  agentId: z.string().min(1),
  /** Paseo host/server id that owns this chat (for opening synced cross-computer todos). */
  serverId: z.string().nullable().optional(),
  workspaceId: z.string().min(1).nullable().optional(),
  chatName: z.string().nullable().optional(),
  agentTitle: z.string().nullable().optional(),
  provider: z.string().optional(),
  role: todoRoleSchema,
  excerpt: z.string(),
  timestamp: z.string(),
  domIds: z.array(z.string()).default([]),
  messageId: z.string().optional(),
  clientMessageId: z.string().optional(),
  callId: z.string().optional(),
  turnId: z.string().optional(),
  epoch: z.string().optional(),
  seqStart: z.number().int().nonnegative().optional(),
  seqEnd: z.number().int().nonnegative().optional(),
  promptSeq: z.number().int().nonnegative().optional(),
});

export const todoSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(240),
  /** Topic title without the chat-name prefix, kept while that setting rewrites `title`. */
  baseTitle: z.string().min(1).max(240).optional(),
  summary: z.string().max(600).optional(),
  titleSource: z.enum(["user", "generated"]).optional(),
  tag: todoTagSchema.optional(),
  origin: z.enum(["manual", "auto"]).optional(),
  copyVersion: z.number().int().optional(),
  copyPending: z.boolean().optional(),
  note: z.string().max(2000).optional(),
  done: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
  /** Set when an auto-added todo was retired because the user replied in its chat. */
  clearedAt: z.string().optional(),
  anchor: todoAnchorSchema,
});

export type TodoRole = z.infer<typeof todoRoleSchema>;
export type TodoTag = z.infer<typeof todoTagSchema>;

/**
 * Base tag before the live Action Needed override: Complete when the user's
 * prompt is complete with no further action, Review when there is something to
 * look at. Legacy stored action_needed values fall back to Review.
 */
export function baseTodoTag(tag: TodoTag | undefined): "complete" | "review" {
  return tag === "complete" ? "complete" : "review";
}
export type TodoAnchor = z.infer<typeof todoAnchorSchema>;
export type ChatTodo = z.infer<typeof todoSchema>;

export const providerSwitchSchema = z.object({
  provider: z.string().min(1),
  model: z.string().nullable().optional(),
  modeId: z.string().nullable().optional(),
});

export type ProviderSwitchInput = z.infer<typeof providerSwitchSchema>;

export const momentInputSchema = z.object({
  domId: z.string().optional(),
  messageId: z.string().optional(),
  clientMessageId: z.string().optional(),
  callId: z.string().optional(),
  turnId: z.string().optional(),
  role: todoRoleSchema.optional(),
  excerpt: z.string().max(1000),
  timestamp: z.string().optional(),
  epoch: z.string().optional(),
  seqStart: z.number().int().nonnegative().optional(),
  promptSeq: z.number().int().nonnegative().optional(),
});

export type MomentInput = z.infer<typeof momentInputSchema>;

export const listTodosRpc = defineRpc({
  name: "chat-todos.list",
  input: z.object({}),
  output: z.object({ todos: z.array(todoSchema) }),
});

export const addTodoFromLatestRpc = defineRpc({
  name: "chat-todos.add-latest",
  input: z.object({
    agentId: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    title: z.string().max(240).optional(),
    summary: z.string().max(600).optional(),
    note: z.string().max(2000).optional(),
    /** True when the user typed the copy by hand; skip all AI copy generation. */
    manual: z.boolean().optional(),
    providerSwitch: providerSwitchSchema.optional(),
  }),
  output: z.object({ todo: todoSchema }),
});

export const addTodoFromMomentRpc = defineRpc({
  name: "chat-todos.add-moment",
  input: z.object({
    agentId: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    title: z.string().max(240).optional(),
    summary: z.string().max(600).optional(),
    note: z.string().max(2000).optional(),
    manual: z.boolean().optional(),
    providerSwitch: providerSwitchSchema.optional(),
    moment: momentInputSchema,
  }),
  output: z.object({ todo: todoSchema }),
});

export const resolveRevealTargetRpc = defineRpc({
  name: "chat-todos.resolve-reveal-target",
  input: z.object({
    agentId: z.string().min(1),
    role: todoRoleSchema,
    turnId: z.string().optional(),
    messageId: z.string().optional(),
    callId: z.string().optional(),
    epoch: z.string().optional(),
    seqStart: z.number().int().nonnegative().optional(),
    seqEnd: z.number().int().nonnegative().optional(),
    promptSeq: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    target: z
      .object({
        role: todoRoleSchema,
        domIds: z.array(z.string()),
        turnId: z.string().optional(),
        messageId: z.string().optional(),
        seq: z.number().int().nonnegative().optional(),
        promptSeq: z.number().int().nonnegative().optional(),
      })
      .nullable(),
  }),
});

/** Ask the hidden helper to rank all open todos by overall importance. */
export const rankTodosByImportanceRpc = defineRpc({
  name: "chat-todos.rank-importance",
  input: z.object({
    agentId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
  }),
  output: z.object({ order: z.array(z.string().min(1)) }),
});

export const updateTodoRpc = defineRpc({
  name: "chat-todos.update",
  input: z.object({
    id: z.string().min(1),
    title: z.string().max(240).optional(),
    note: z.string().max(2000).nullable().optional(),
    done: z.boolean().optional(),
  }),
  output: z.object({ todo: todoSchema }),
});

export const removeTodoRpc = defineRpc({
  name: "chat-todos.remove",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ ok: z.literal(true) }),
});

export const clearCompletedRpc = defineRpc({
  name: "chat-todos.clear-completed",
  input: z.object({}),
  output: z.object({ removed: z.number().int().nonnegative() }),
});

/** How long an auto-cleared todo stays restorable from the panel's Undo button. */
export const CLEARED_UNDO_WINDOW_MS = 60 * 60 * 1000;

export const restoreClearedRpc = defineRpc({
  name: "chat-todos.restore-cleared",
  input: z.object({
    id: z.string().min(1).optional(),
    since: z.string().min(1).optional(),
  }),
  output: z.object({ restored: z.number().int().nonnegative() }),
});

export const recheckTodosRpc = defineRpc({
  name: "chat-todos.recheck",
  input: z.object({}),
  output: z.object({
    checked: z.number().int().nonnegative(),
    cleared: z.number().int().nonnegative(),
    kept: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
});

export const todosWatch = defineSubscription({
  name: "chat-todos.watch",
  input: z.object({}),
  event: z.object({ todos: z.array(todoSchema) }),
});
