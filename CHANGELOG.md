# Changelog

## 0.1.2 - 2026-12-30

### Fixed
- Update `OVERVIEW.md` and `README.md` to note that addressal checks also send matching todo anchor excerpts to the helper agent, and that a failed summary generation keeps the fallback bookmark and clears `copyPending` instead of deleting the todo.

## 0.1.1 - 2026-12-30

### Added
- Resolve tool-call bookmarks to the final assistant reply when opening a finished turn (`resolveRevealTarget` RPC), falling back to expanding and highlighting the tool-call body.
- Progress and result toast on web while opening a bookmark.
- Live `timelineCursor.seq` lookup and React Compiler `useMemoCache` outline hook discovery so bookmark jumps work even when the outline rail is not rendered.
- Bookmark excerpt context in addressal and cleanup evaluation prompts.

### Changed
- Keep fallback bookmarks and clear `copyPending` when the summary provider fails, instead of deleting the new todo.
- Broaden addressal and cleanup matching to catch follow-up and broader requests covering the same ongoing work area.
- Extend bookmark reveal timeout from 8s to 15s and refine retry backoff.

### Fixed
- Refuse to overwrite corrupt or schema-mismatched `todos.json` in `mutateTodos()` and `mergeTodosFromShared()`, and skip pushing empty state in `syncOnce()`.
- Serialize `writeSharedState()` in-process so concurrent updates do not clobber each other.
- Deny tool use via `toolPolicy` on all five background helper `agents.create()` calls.
- Prune tombstones older than 90 days and add a random suffix to temporary store filenames during atomic writes.
- Clear cached turn determinations when an agent is closed or archived.
- Paginate `paseo.agents.list()` in `pending-actions.ts` and `host.ts` with cursor-loop protection.
- Preserve live permission hook updates that arrive while pending-action sync is in flight, and prune stale `agentRevisions` entries.
- Stop timeline pagination on errors, epoch changes, or repeated cursors in `fetchTimelineEntriesSinceAnchor()`.
- Avoid scrolling or expanding another chat's scroll container while switching agents.
