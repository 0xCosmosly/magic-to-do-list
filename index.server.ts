import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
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
} from "./shared/todos";
import { todoLayoutSettings, todoSettings } from "./shared/settings";
import {
  getTodoPreferencesRpc,
  setTodoPreferencesRpc,
  todoPreferencesWatch,
} from "./shared/sync";
import { handleAgentTurnAfter } from "./server/auto-add";
import { clearTurnDeterminationsForAgent, handleAgentTurnBefore } from "./server/auto-clear";
import {
  handleAgentClosed,
  handleAgentPermissionAfter,
  handleAgentPermissionBefore,
} from "./server/pending-actions";
import {
  addTodoFromLatestHandler,
  addTodoFromMomentHandler,
  clearCompletedHandler,
  listTodosHandler,
  rankTodosByImportanceHandler,
  recheckTodosHandler,
  removeTodoHandler,
  resolveRevealTargetHandler,
  restoreClearedHandler,
  updateTodoHandler,
  watchTodosHandler,
} from "./server/handlers";
import {
  getTodoPreferencesHandler,
  setTodoPreferencesHandler,
  startTodoSync,
  watchTodoPreferencesHandler,
} from "./server/sync";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(todoSettings);
  const layoutSettings = server.registerSettings(todoLayoutSettings);
  server.handle(getTodoPreferencesRpc, getTodoPreferencesHandler);
  server.handle(setTodoPreferencesRpc, setTodoPreferencesHandler);
  server.handle(todoPreferencesWatch, watchTodoPreferencesHandler);
  server.handle(listTodosRpc, listTodosHandler);
  server.handle(rankTodosByImportanceRpc, rankTodosByImportanceHandler);
  server.handle(addTodoFromLatestRpc, (input, context) =>
    addTodoFromLatestHandler(input, context, settings),
  );
  server.handle(addTodoFromMomentRpc, (input, context) =>
    addTodoFromMomentHandler(input, context, settings),
  );
  server.handle(updateTodoRpc, updateTodoHandler);
  server.handle(removeTodoRpc, removeTodoHandler);
  server.handle(resolveRevealTargetRpc, resolveRevealTargetHandler);
  server.handle(clearCompletedRpc, clearCompletedHandler);
  server.handle(restoreClearedRpc, restoreClearedHandler);
  server.handle(recheckTodosRpc, recheckTodosHandler);
  server.handle(todosWatch, watchTodosHandler);
  server.addHook("agent.turn.before", (event, context) =>
    handleAgentTurnBefore(event, context, settings),
  );
  server.addHook("agent.turn.after", (event, context) =>
    handleAgentTurnAfter(event, context, settings),
  );
  server.addHook("agent.permission.before", async (event) => {
    handleAgentPermissionBefore(event);
  });
  server.addHook("agent.permission.after", async (event) => {
    handleAgentPermissionAfter(event);
  });
  server.addHook("agent.close.after", async (event) => {
    handleAgentClosed(event);
    clearTurnDeterminationsForAgent(event.agent.id);
  });
  server.addHook("agent.archive.after", async (event) => {
    handleAgentClosed(event);
    clearTurnDeterminationsForAgent(event.agent.id);
  });
  const stopSync = startTodoSync(layoutSettings);
  return () => {
    stopSync();
  };
}
