# Magic To-Do List

Magic To-Do List is a Paseo plugin that bookmarks chat moments and lets Full Auto add and complete important finished turns in a todo checklist in the right sidebar.

<img src="assets/preview.png" alt="Magic To-Do List panel, settings screen, and Manual add form in Paseo" width="800">

## What it does

Magic To-Do List adds a shared to-do checklist to Paseo's right Explorer sidebar:

- **Bookmark the latest chat moment:** Click `Add to-do` in the panel, click the `Add to-do` pill by the composer, or run `/todo`. Each todo links back to the message, tool call, or reply it came from.
- **Three modes:** Pick **Manual**, **Auto-Add**, or **Full Auto** in the panel or plugin settings. Fresh installs start in Full Auto.
- **Manual mode:** `Add to-do` opens a small form for the title and summary. Nothing is generated or added automatically, and no background helper runs.
- **Auto-Add mode:** Click `Add to-do` to save the latest chat moment with an AI-written title and summary. It does not add or complete items by itself.
- **Full Auto mode:** Finished turns in normal chats are scored from 0 to 100. Turns scoring 70 or higher are added with an AI title, summary, and tag. Auto-added items whose later reply addresses them move to Completed.
- **Clear status tags:** Open cards show `Complete`, `Review`, or `Action Needed`. `Action Needed` appears only while the agent in that chat is waiting on you in Paseo.
- **Completed section:** Completed and auto-cleared items collect in a collapsible `Completed` section. Unchecking an auto-cleared item restores it as a regular todo.
- **Recent or Importance sort:** Switch between `Recent` and overall `Importance`. A small spinner appears beside `Importance` while a ranking is pending.
- **Always on Top:** Right-click the Magic To-Do List tab and choose `Always on Top` to keep it above app-opened sidebar tabs. Clicking another tab yourself still lets it show, and Magic To-Do List returns after about five seconds.
- **Sync across devices:** Opening or closing the list updates connected devices and computers. Todos and preferences sync through Paseo's shared `sidebar-sync.json` state.
- **Works on phones:** The panel, composer pill, `/todo`, and opening a chat work on mobile. Scrolling to and highlighting the exact message works on desktop and web.

## Who it's for

People using **Paseo** with AI agent chats who want a shared checklist of important chat moments in the right sidebar.

## Install

From the [Paseo plugin gallery](https://paseo.sh/plugins/0xcosmosly/chat-todos):

```bash
paseo plugin add 0xcosmosly/chat-todos
```

Or directly from GitHub:

```bash
paseo plugin add git:0xCosmosly/magic-to-do-list
```

## How to use

1. Enable plugins in Paseo and install this plugin.
2. Open the **Magic To-Do List** tab in the right Explorer sidebar. It is open by default in every chat.
3. Pick a mode with the slider in the panel, or open **Settings → Plugins → Magic To-Do List** from the gear button in the panel header.
4. Add a todo with `Add to-do` or `/todo`. In Manual mode, type the title and summary in the form.
5. Use the checkbox to complete an item, click a card to open its chat, or use the edit and delete icons. Click `Completed (N)` to collapse or expand finished items.
6. Use `Recent` or `Importance` above the list to choose the open item order.
7. Right-click the Magic To-Do List tab on desktop or web to toggle **Always on Top**.

## Requirements

- **Paseo** `>=0.21.4` with plugins enabled
- An enabled agent provider for AI titles, summaries, turn review, auto-clearing, and importance ranking
- No extra accounts, API keys, or tokens

## FAQ

**Does Manual mode use AI?**
No. Manual mode opens a form for you to type the title and summary, and no background helpers run.

**What chat content is sent to my provider?**
The hidden helper uses the chat's configured provider and model. It sends the latest moment's request, reply, and tool-call summaries when creating a todo; turn content when scoring a finished turn; the new user message and matching todo titles, summaries, and anchor excerpts when checking whether an item was addressed; and open todo titles, summaries, tags, chat names, notes, and timestamps when ranking by importance.

**Where is my data stored and synced?**
Each computer keeps its local data under the Paseo home directory. Todos, preferences, and open or closed state sync through the shared Paseo `sidebar-sync.json` state, which Harness Sync carries between Macs via iCloud. Other sidebar keys in that file are preserved.

**What happens if the provider fails?**
A failed auto-add leaves no new todo behind. If title or summary generation fails after you add a todo, the fallback bookmark stays and stops showing as pending. A failed importance ranking returns the list to Recent and shows an error. Manual mode works without a provider.

**Does it work on my phone?**
Yes. The panel, composer pill, `/todo`, and opening a chat work on iOS and Android. The full-screen Explorer never opens by itself on phones. Scrolling to and highlighting the exact message works on desktop and web only.

**Does it take over my sidebar?**
No. The list opens by default, but other tabs such as Files and Changes work normally. Closing the Magic To-Do List tab closes it across chats and devices until you reopen it from the Explorer tab menu, `/todo`, or the Command Center.

## For AI agents

- **What this is:** TypeScript Paseo plugin with a React Native client UI, daemon handlers, hooks, local store, and RPC schemas.
- **Typecheck:** `npm run typecheck`
- **Entry points:** `index.client.tsx` (app contributions) and `index.server.ts` (daemon handlers and hooks)
- **Main files:** `client/TodoPanel.tsx` (sidebar panel, cards, sorting, shared UI state), `client/ModeSlider.tsx` (mode slider and descriptions), `client/ManualTodoModal.tsx`, `client/TodoSettingsScreen.tsx`, `client/TodoDock.tsx` (sidebar and Always on Top controller), `client/web.ts` (web helpers, tab menu, reveal highlight), `server/handlers.ts` (RPC add, update, and importance ranking), `server/summarize.ts` (helper prompts and parsers), `server/auto-add.ts`, `server/auto-clear.ts`, `server/sync.ts`, `shared/settings.ts`, `shared/todos.ts`
- **Don't change:** Keep client code cross-platform with `react-native` and `@getpaseo/plugin/client/ui` (no DOM globals outside `client/web.ts`), keep client imports out of `server/` and Node modules out of the client bundle, and preserve the settings version 2 migration and shared sync schemas so existing todos and preferences still load. Run GUI checks only on a test machine with isolated temp data, never against live todo stores or settings.

## License

MIT — see [LICENSE](LICENSE).
