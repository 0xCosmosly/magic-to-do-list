# Magic To-Do List

Magic To-Do List is a Paseo plugin that turns important moments in your chats into a todo checklist in the right Explorer sidebar. Each item links back to the message, tool call, or reply it came from, so you can return to that point later. The list stays in view while you switch chats, and its open or closed state, preferences, and items sync across connected devices and computers.

## What it does

- Adds a todo from the latest moment in a chat using the `Add to-do` button in the panel, the `Add to-do` pill by the composer, or the `/todo` command.
- Shows a checklist in the right Explorer sidebar with each card's chat name, title, summary, status tag, and time. Clicking a card opens its chat and highlights the bookmarked row on desktop and web.
- Offers three modes in the panel and plugin settings. **Manual** opens a form for you to type the title and summary, and runs no background helpers. **Auto-Add** writes the title and summary with AI when you click `Add to-do`, but does not add or complete items by itself. **Full Auto** adds important finished turns automatically and completes items when your later reply addresses them.
- Labels open cards with `Complete`, `Review`, or `Action Needed`. `Action Needed` appears only while the agent in that chat is waiting on you in Paseo.
- Moves completed and auto-cleared items into a collapsible `Completed` section. Unchecking an auto-cleared item restores it as a regular todo.
- Sorts open items by `Recent` or by overall `Importance`. A small spinner appears next to `Importance` while a ranking is pending. If ranking fails while `Importance` is selected, the list returns to `Recent` and shows an error.
- Keeps the Magic To-Do List tab above app-opened sidebar tabs when `Always on Top` is enabled from the tab's right-click menu. You can still open another sidebar tab yourself; Magic To-Do List returns after about five seconds.
- Syncs the open or closed sidebar state across clients. Closing the tab closes it everywhere; reopening it from the Explorer tab menu, `/todo`, or the Command Center opens it everywhere.

## How it works

- In `Auto-Add` and `Full Auto`, a hidden background helper using the chat's configured provider and model writes each todo's title, next-step summary, and `Complete` or `Review` tag. Newly added or updated auto items type in briefly in the panel.
- In `Full Auto`, each completed turn in a normal chat is scored from 0 to 100. Turns scoring 70 or higher are added. Failed, canceled, trivial, and already-saved turns are skipped, and a helper failure leaves no todo behind.
- Before a finished turn is added, a helper checks whether a newer reply already addresses it. When you send a message in a chat with open auto-added items, a helper decides which items your message addresses and clears only those; unrelated messages leave them open. Continuing an existing auto todo updates that item in place instead of adding a duplicate.
- `Importance` asks a helper to rank all open items together, from most important to least important. In `Auto-Add` and `Full Auto` the ranking is prepared in the background as the open list changes, so clicking `Importance` is immediate once it finishes. In `Manual` it runs on demand.
- Todo titles include the chat name by default, shown as a small chip beside the checkbox. Fresh installs start in `Full Auto`. Existing installations that used the older auto-add setting migrate to `Full Auto` when it was on and `Auto-Add` when it was off.

## Setup

- Requires Paseo 0.21.4 or newer.
- Requires an enabled agent provider for title and summary generation, turn review, auto-clearing, and importance ranking. `Manual` mode works without a provider.
- No accounts, API keys, or extra tokens are configured in the plugin.
- The `Mode` slider is in the panel and in the plugin's settings screen, opened from the gear button in the panel header. The mode description can be dismissed and reappears when you switch modes.
- The list is open by default in every chat. The open or closed state syncs across connected devices and computers.
- Phones and tablets keep the panel inside the full-screen Explorer and never open that overlay by themselves. The panel, composer pill, `/todo`, and opening a chat work on mobile; scrolling to and highlighting the exact message works on desktop and web only.
- `Always on Top` is available on desktop and web from the right-click menu on the Magic To-Do List tab. It is off by default and is not shown in the plugin settings screen.

## Data and limits

- Magic To-Do List reads Paseo agent timelines to find message identity, excerpts, timestamps, turn content, and context for opening a bookmarked moment.
- AI features send chat content to the chat's configured agent provider and model through a hidden helper agent. This includes the latest moment's request, reply, and tool-call summaries when creating a todo; turn content when scoring a finished turn; the new user message and matching todo titles, summaries, and anchor excerpts when checking whether an item was addressed; and todo titles, summaries, tags, chat names, notes, and timestamps when ranking by importance.
- The plugin makes no external network requests of its own. Local data lives under the Paseo home directory on each computer, and cross-computer sync uses the shared Paseo `sidebar-sync.json` state. The open or closed sidebar state is shared across connected clients through host settings.
- Auto-add and auto-clearing depend on Paseo turn events. Turns without a reported turn ID, or turns replaced by a newer turn before they are read, are skipped.
- Scrolling to and highlighting a bookmarked row relies on Paseo's desktop and web chat layout and may need an update if that layout changes.
- Cross-computer sync depends on the shared Paseo sidebar state reaching each computer. A missing shared entry is rebuilt from local items without removing the other sidebar entries.
