import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TodoAnchor } from "../shared/todos";
import { listTodos, mutateTodos } from "./store";

let cachedServerId: { home: string; id: string | undefined } | null = null;

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

/**
 * The Paseo host/server id this daemon owns. Stored in `<PASEO_HOME>/server-id`
 * so synced todos can remember which computer's Paseo owns their chat.
 */
export function localServerId(): string | undefined {
  const home = paseoHome();
  if (cachedServerId?.home === home) return cachedServerId.id;
  let id: string | undefined;
  try {
    const fromFile = readFileSync(join(home, "server-id"), "utf8").trim();
    if (fromFile) id = fromFile;
  } catch {
    // Fall through to the environment value (or leave undefined in tests).
  }
  if (!id) id = process.env.PASEO_SERVER_ID?.trim() || undefined;
  cachedServerId = { home, id };
  return id;
}

export function stampLocalServerId(anchor: TodoAnchor): TodoAnchor {
  const serverId = localServerId();
  return serverId ? { ...anchor, serverId } : { ...anchor };
}

let hostMigration: Promise<void> | null = null;
let lastHostMigrationAt = 0;
const HOST_MIGRATION_THROTTLE_MS = 30_000;

/**
 * Older synced todos predate `anchor.serverId`. On each computer, tag only the
 * todos whose workspace or agent exists in this computer's Paseo directory;
 * the other computer tags its own todos, so the shared merge ends up with the
 * correct owner for opening cross-computer bookmarks.
 */
export function assignMissingTodoServerIds(context: PluginHandlerContext): Promise<void> {
  if (hostMigration) return hostMigration;
  if (Date.now() - lastHostMigrationAt < HOST_MIGRATION_THROTTLE_MS) {
    return Promise.resolve();
  }
  lastHostMigrationAt = Date.now();
  const serverId = localServerId();
  if (!serverId) return Promise.resolve();

  const run = async () => {
    const todos = await listTodos();
    if (!todos.some((todo) => !todo.anchor.serverId)) return;

    const workspaceIds = new Set<string>();
    const agentIds = new Set<string>();
    try {
      const listed = await context.paseo.workspaces.list();
      for (const workspace of listed.entries) workspaceIds.add(workspace.id);
    } catch (error) {
      console.warn("[chat-todos] couldn't list workspaces to tag todo hosts:", error);
    }
    try {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const listed = await context.paseo.agents.list({
          filter: { includeArchived: true, includeBackground: true },
          page: cursor ? { limit: 200, cursor } : { limit: 200 },
        });
        for (const entry of listed.entries) {
          agentIds.add(entry.agent.id);
          const workspaceId = entry.agent.workspaceId;
          if (workspaceId) workspaceIds.add(workspaceId);
        }
        const nextCursor = listed.pageInfo.nextCursor;
        if (!listed.pageInfo.hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    } catch (error) {
      console.warn("[chat-todos] couldn't list agents to tag todo hosts:", error);
    }
    if (workspaceIds.size === 0 && agentIds.size === 0) return;

    await mutateTodos((draft) => {
      let changed = false;
      const now = new Date().toISOString();
      for (const todo of draft) {
        if (todo.anchor.serverId) continue;
        const workspaceId = todo.anchor.workspaceId ?? undefined;
        const belongsHere =
          (workspaceId !== undefined && workspaceIds.has(workspaceId)) ||
          agentIds.has(todo.anchor.agentId);
        if (!belongsHere) continue;
        todo.anchor.serverId = serverId;
        todo.updatedAt = now;
        changed = true;
      }
      if (!changed) return { result: undefined };
      return { result: undefined, todos: draft };
    });
  };

  hostMigration = run()
    .catch((error) => {
      console.error("[chat-todos] host tag migration failed:", error);
    })
    .finally(() => {
      hostMigration = null;
    });
  return hostMigration;
}
