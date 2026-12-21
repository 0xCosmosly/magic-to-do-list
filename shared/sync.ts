import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { todoSchema } from "./todos";

/**
 * Key inside `~/.paseo/sidebar-sync.json` (`data`) that carries Magic To-Do List
 * state between computers. Harness Sync carries that file across Macs through
 * Paseo folder sync, alongside Paseo's own sidebar layout keys.
 */
export const TODO_SYNC_KEY = "chat-todos";

export const todoPreferencesSchema = z.object({
  todosOpen: z.boolean(),
  useChatNameInTitle: z.boolean(),
});

export type TodoPreferences = z.infer<typeof todoPreferencesSchema>;

export const DEFAULT_TODO_PREFERENCES: TodoPreferences = {
  todosOpen: true,
  useChatNameInTitle: true,
};

export const TODO_SHARED_STATE_VERSION = 2;

const sharedStateFields = {
  preferences: todoPreferencesSchema,
  preferencesUpdatedAt: z.number().nonnegative(),
  todos: z.array(todoSchema),
  tombstones: z.record(z.string(), z.string()),
};

/**
 * Full shared snapshot for the todo list. Every todo carries its own
 * `updatedAt`, and deletions are recorded as tombstones so merging two
 * computers' stores never resurrects removed items.
 */
export const todoSharedStateSchema = z.object({
  version: z.literal(TODO_SHARED_STATE_VERSION),
  ...sharedStateFields,
});

/**
 * v1 briefly shipped with `useChatNameInTitle` defaulting to false in the
 * sidebar panel. That preference now lives in plugin settings and defaults on.
 */
export const legacyTodoSharedStateSchema = z.object({
  version: z.literal(1),
  ...sharedStateFields,
});

export type TodoSharedState = z.infer<typeof todoSharedStateSchema>;

export const getTodoPreferencesRpc = defineRpc({
  name: "chat-todos.preferences.get",
  input: z.object({}),
  output: z.object({ preferences: todoPreferencesSchema }),
});

export const setTodoPreferencesRpc = defineRpc({
  name: "chat-todos.preferences.set",
  input: z.object({
    todosOpen: z.boolean().optional(),
    useChatNameInTitle: z.boolean().optional(),
  }),
  output: z.object({ preferences: todoPreferencesSchema }),
});

export const todoPreferencesWatch = defineSubscription({
  name: "chat-todos.preferences.watch",
  input: z.object({}),
  event: z.object({ preferences: todoPreferencesSchema }),
});
