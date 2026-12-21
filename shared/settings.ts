import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const TODO_MODES = ["manual", "auto_add", "full_auto"] as const;
export const todoModeSchema = z.enum(TODO_MODES);
export type TodoMode = z.infer<typeof todoModeSchema>;

export const todoSettingsSchema = z.object({
  /**
   * Manual: user types the title/summary and nothing runs automatically.
   * Auto-Add: one-click Add to-do uses AI copy, but no turn is added automatically.
   * Full Auto: auto-add important finished turns and auto-clear addressed items.
   * Fresh installs default to Full Auto.
   */
  mode: todoModeSchema.default("full_auto"),
  /** Keep the Magic To-Do List Explorer tab on top of app-opened sidebar tabs. */
  alwaysOnTop: z.boolean().default(false),
});

export type TodoSettings = z.infer<typeof todoSettingsSchema>;

export const DEFAULT_TODO_SETTINGS: TodoSettings = todoSettingsSchema.parse({});

export const todoSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 2,
  schema: todoSettingsSchema,
  migrate(values, fromVersion) {
    if (fromVersion >= 2) return values;
    const record =
      values && typeof values === "object" && !Array.isArray(values)
        ? (values as Record<string, unknown>)
        : {};
    // Version 1 stored the boolean `autoAdd`. Preserve what each computer was
    // already doing: on -> Full Auto, off -> Auto-Add (the old one-click mode).
    const mode: TodoMode =
      record.mode === "manual" || record.mode === "auto_add" || record.mode === "full_auto"
        ? record.mode
        : record.autoAdd === true
          ? "full_auto"
          : "auto_add";
    return {
      mode,
      alwaysOnTop: typeof record.alwaysOnTop === "boolean" ? record.alwaysOnTop : false,
    };
  },
});

/**
 * Legacy host-scoped sidebar layout preference. Kept registered so existing
 * `layout.json` values still load and migrate into the shared cross-computer
 * preferences on first run; new open/close changes use the shared todo
 * preferences (see `shared/sync.ts`).
 */
export const todoLayoutSettingsSchema = z.object({
  todosOpen: z.boolean().default(true),
});

export type TodoLayoutSettings = z.infer<typeof todoLayoutSettingsSchema>;

export const DEFAULT_TODO_LAYOUT_SETTINGS: TodoLayoutSettings = todoLayoutSettingsSchema.parse({});

export const todoLayoutSettings = defineSettings({
  id: "layout",
  scope: "host",
  version: 1,
  schema: todoLayoutSettingsSchema,
});
