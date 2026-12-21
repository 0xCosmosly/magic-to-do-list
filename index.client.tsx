import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AddTodoPill } from "./client/AddTodoPill";
import { addTodoErrorMessage } from "./client/errors";
import { detectStagedProviderSwitch, installAlwaysOnTopTabMenu } from "./client/web";
import { isAlwaysOnTopEnabled, toggleAlwaysOnTop } from "./client/TodoDock";
import { TodoPanel } from "./client/TodoPanel";
import { installTodoSettingsOpener } from "./client/settings-opener";
import { TodoSettingsScreen } from "./client/TodoSettingsScreen";
import { addTodoFromLatestRpc } from "./shared/todos";

export default function contribute(client: PluginClientContext) {
  const cleanup: Array<() => void | Promise<void>> = [];

  cleanup.push(
    client.addSettingsScreen({
      id: "settings",
      title: "Settings",
      icon: "ListTodo",
      Component: TodoSettingsScreen,
    }),
  );

  cleanup.push(installTodoSettingsOpener(() => client.openSettings("settings")));

  cleanup.push(
    installAlwaysOnTopTabMenu({
      isEnabled: isAlwaysOnTopEnabled,
      onToggle: toggleAlwaysOnTop,
    }),
  );

  cleanup.push(
    client.addWorkspacePanel({
      id: "todos",
      title: "Magic To-Do List",
      icon: "ListTodo",
      locations: ["explorer"],
      minWidth: 280,
      Component: TodoPanel,
    }),
  );

  cleanup.push(
    client.addComposerPillItem({
      id: "add-todo",
      title: "Add to-do",
      Component: AddTodoPill,
    }),
  );

  cleanup.push(
    client.addSlashCommand({
      name: "todo",
      description: "Bookmark this chat in Magic To-Do List",
      argumentHint: "[title]",
      context: "agent",
      async onSubmit({ args, agent, workspace, rpc, workspaceLayout }) {
        try {
          const providerSwitch = detectStagedProviderSwitch(agent.id);
          await rpc(addTodoFromLatestRpc, {
            agentId: agent.id,
            workspaceId: workspace.id,
            title: args.trim() || undefined,
            ...(providerSwitch ? { providerSwitch } : {}),
          });
        } catch (error) {
          throw new Error(addTodoErrorMessage(error));
        }
        workspaceLayout.open({ panelId: "todos" }, { placement: { type: "explorer" } });
        workspaceLayout.explorer.show();
      },
    }),
  );

  cleanup.push(
    client.addCommandCenterItem({
      id: "open-todos",
      title: "Open Magic To-Do List",
      icon: "ListTodo",
      keywords: ["todo", "bookmarks", "moments"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "todos" }, { placement: { type: "explorer" } });
        workspaceLayout.explorer.show();
      },
    }),
  );

  return () => {
    for (const stop of cleanup.reverse()) {
      void stop();
    }
  };
}
