import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { MomentInput, TodoAnchor, TodoRole } from "../shared/todos";
import {
  entryCopy,
  itemCopySource,
  momentCopy,
  momentCopySource,
  type TodoCopy,
  type TodoCopySource,
} from "./copy";

export type TimelineEntry = {
  provider?: string;
  item: AgentTimelineItem;
  turnId?: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
};

function hashText(text: string): string {
  let value = 0;
  for (let index = 0; index < text.length; index += 1) {
    value = ((value << 5) - value + text.charCodeAt(index)) | 0;
  }
  return Math.abs(value).toString(36);
}

export function readableText(text: string): string {
  return text
    .replace(/^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/gm, " ")
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(^|\n)\s*[#>*]+\s*/g, " ")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function summarize(text: string, max = 320): string {
  const clean = readableText(text);
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

function roleOf(item: AgentTimelineItem): TodoRole {
  if (item.type === "user_message") return "user";
  if (item.type === "assistant_message") return "assistant";
  if (item.type === "tool_call") return "tool";
  return "other";
}

function toolCallText(item: Extract<AgentTimelineItem, { type: "tool_call" }>): string {
  const detail = (item.detail ?? {}) as unknown as Record<string, unknown>;
  const parts = [item.name];
  for (const key of ["description", "command", "path", "query"]) {
    const value = detail[key];
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  return parts.join(" — ");
}

export function itemText(item: AgentTimelineItem): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "error":
      return item.message;
    case "notification":
      return item.message;
    case "tool_call":
      return toolCallText(item);
    case "plugin":
      return `${item.pluginId}/${item.kind}`;
    case "todo":
      return item.items.map((task) => task.text).join(" ");
    default:
      return "";
  }
}

function isBookmarkable(entry: TimelineEntry): boolean {
  const type = entry.item.type;
  return type === "user_message" || type === "assistant_message" || type === "tool_call";
}

function isSyntheticMessageId(value: string | undefined): boolean {
  return Boolean(
    value && (value.startsWith("tool-image:") || value.startsWith("auto-compact:")),
  );
}

function isSlashCommandText(text: string): boolean {
  const firstLine = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!/^\/[A-Za-z][A-Za-z0-9:_-]*(?:\s|$)/.test(firstLine)) return false;
  // A first token containing another slash is an absolute path, not a command.
  if (/^\/[^\s]+\/[^\s]*/.test(firstLine)) return false;
  return true;
}

function isSkippableMessage(
  item: Extract<AgentTimelineItem, { type: "user_message" | "assistant_message" }>,
): boolean {
  if (isSyntheticMessageId(item.messageId)) return true;
  if (item.type === "user_message") {
    if (isSyntheticMessageId(item.clientMessageId)) return true;
    if (isSlashCommandText(item.text)) return true;
  }
  return false;
}

function excerptOf(entry: TimelineEntry): string {
  const text = summarize(itemText(entry.item));
  if (text) return text;
  const role = roleOf(entry.item);
  return role === "tool" ? "Tool call" : role === "user" ? "Message" : "Reply";
}

export function latestUserMessageEntry(
  entries: TimelineEntry[],
  targetIndex: number = entries.length - 1,
): TimelineEntry | undefined {
  for (let index = Math.min(targetIndex, entries.length - 1); index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || entry.item.type !== "user_message") continue;
    if (isSkippableMessage(entry.item)) continue;
    if (entry.item.text.trim()) return entry;
  }
  return undefined;
}

function entryAfterAnchor(anchor: TodoAnchor, entry: TimelineEntry, epoch?: string): boolean {
  if (anchor.turnId && entry.turnId && anchor.turnId === entry.turnId) return false;
  const sameEpoch = !anchor.epoch || !epoch || anchor.epoch === epoch;
  if (sameEpoch && anchor.seqStart !== undefined) {
    return entry.seqStart > anchor.seqStart;
  }
  const anchorTime = Date.parse(anchor.timestamp);
  const entryTime = Date.parse(entry.timestamp);
  return Number.isFinite(anchorTime) && Number.isFinite(entryTime) && entryTime > anchorTime;
}

/** Real (non-slash, non-synthetic) user messages in a chat that came after a todo's anchor. */
export function realUserMessagesAfterAnchor(
  entries: TimelineEntry[],
  anchor: TodoAnchor,
  epoch?: string,
): TimelineEntry[] {
  return entries
    .filter((entry) => {
      if (entry.item.type !== "user_message") return false;
      if (isSkippableMessage(entry.item)) return false;
      if (!entry.item.text.trim()) return false;
      return entryAfterAnchor(anchor, entry, epoch);
    })
    .sort((a, b) => a.seqStart - b.seqStart);
}

/**
 * Loads enough tail timeline pages to cover everything from `anchor` to the
 * latest entry, so cleanup passes can inspect all user messages after a todo.
 */
export async function fetchTimelineEntriesSinceAnchor(
  context: PluginHandlerContext,
  agentId: string,
  anchor: TodoAnchor,
): Promise<{ entries: TimelineEntry[]; epoch: string }> {
  const handle = context.paseo.agents.ref(agentId);
  let page = await handle.timeline.refetch({
    direction: "tail",
    limit: 100,
    wholeTurns: true,
  });
  let epoch = page.epoch;
  let entries = page.entries as TimelineEntry[];
  let pages = 0;
  const seenCursors = new Set<string>();
  while (page.hasOlder && page.startCursor && pages < 8) {
    const cursorKey = `${page.startCursor.epoch}:${page.startCursor.seq}`;
    if (seenCursors.has(cursorKey)) break;
    seenCursors.add(cursorKey);
    const oldest = entries[0];
    if (!oldest) break;
    const sameEpoch = !anchor.epoch || !epoch || anchor.epoch === epoch;
    if (sameEpoch && anchor.seqStart !== undefined && oldest.seqStart <= anchor.seqStart) break;
    const anchorTime = Date.parse(anchor.timestamp);
    const oldestTime = Date.parse(oldest.timestamp);
    if (
      !sameEpoch ||
      anchor.seqStart === undefined ||
      (Number.isFinite(anchorTime) && Number.isFinite(oldestTime) && oldestTime <= anchorTime)
    ) {
      break;
    }
    page = await handle.timeline.refetch({
      direction: "before",
      cursor: page.startCursor,
      limit: 100,
      wholeTurns: true,
    });
    if (page.error || page.epoch !== epoch) break;
    const older = page.entries as TimelineEntry[];
    if (older.length === 0) break;
    entries = [...older, ...entries];
    pages += 1;
  }
  return { entries, epoch };
}

/** The latest real user request at or before the bookmarked moment. */
export function latestUserRequest(entries: TimelineEntry[], targetIndex: number): string | undefined {
  const entry = latestUserMessageEntry(entries, targetIndex);
  return entry?.item.type === "user_message" ? entry.item.text.trim() || undefined : undefined;
}

export function domIdsForEntry(entry: TimelineEntry): string[] {
  const { item } = entry;
  const ids: string[] = [];
  if (item.type === "user_message") {
    if (item.clientMessageId) ids.push(item.clientMessageId);
    if (item.messageId) ids.push(item.messageId);
  } else if (item.type === "assistant_message") {
    if (item.messageId) ids.push(item.messageId);
    const ms = Date.parse(entry.timestamp);
    if (!item.messageId && Number.isFinite(ms)) {
      ids.push(`assistant_${ms}_${hashText(item.text)}_${item.text.length.toString(36)}`);
    }
  } else if (item.type === "tool_call") {
    if (entry.turnId) {
      ids.push(
        `agent_tool_turn:${encodeURIComponent(entry.turnId)}/${encodeURIComponent(item.callId)}`,
      );
    }
    ids.push(`agent_tool_${item.callId}`);
  } else if (item.type === "plugin") {
    ids.push(`${item.pluginId}/${item.id}`);
  }
  return [...new Set(ids.filter((id) => id.length > 0))];
}

function promptSeqFor(entries: TimelineEntry[], targetIndex: number): number | undefined {
  for (let index = targetIndex; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.item.type === "user_message") return entry.seqStart;
  }
  return entries[targetIndex]?.seqStart;
}

function buildAnchor(
  entry: TimelineEntry,
  page: { epoch: string; entries: TimelineEntry[] },
  metadata: {
    agentId: string;
    workspaceId?: string | null;
    chatName?: string | null;
    agentTitle?: string | null;
    provider?: string;
  },
  entryIndex: number,
): TodoAnchor {
  const { item } = entry;
  const anchor: TodoAnchor = {
    agentId: metadata.agentId,
    workspaceId: metadata.workspaceId ?? undefined,
    chatName: metadata.chatName ?? undefined,
    agentTitle: metadata.agentTitle ?? undefined,
    provider: metadata.provider ?? entry.provider,
    role: roleOf(item),
    excerpt: excerptOf(entry),
    timestamp: entry.timestamp,
    domIds: domIdsForEntry(entry),
    turnId: entry.turnId,
    epoch: page.epoch,
    seqStart: entry.seqStart,
    seqEnd: entry.seqEnd,
    promptSeq: promptSeqFor(page.entries, entryIndex),
  };
  if (item.type === "user_message") {
    anchor.messageId = item.messageId;
    anchor.clientMessageId = item.clientMessageId;
  } else if (item.type === "assistant_message") {
    anchor.messageId = item.messageId;
  } else if (item.type === "tool_call") {
    anchor.callId = item.callId;
  }
  return anchor;
}

export type AgentMeta = {
  agentId: string;
  workspaceId?: string | null;
  chatName?: string | null;
  agentTitle?: string | null;
  provider?: string;
  model?: string | null;
  modeId?: string | null;
  cwd?: string | null;
};

export async function agentMetadata(
  context: PluginHandlerContext,
  agentId: string,
  workspaceId?: string | null,
): Promise<AgentMeta> {
  const handle = context.paseo.agents.ref(agentId);
  let snapshot = handle.current();
  if (!snapshot) {
    try {
      await handle.refresh();
      snapshot = handle.current();
    } catch (error) {
      console.error("[chat-todos] failed to refresh agent:", error);
    }
  }
  const resolvedWorkspaceId = snapshot?.workspaceId ?? workspaceId;
  let chatName: string | null = null;
  if (resolvedWorkspaceId) {
    try {
      const workspaceHandle = context.paseo.workspaces.ref(resolvedWorkspaceId);
      let workspace = workspaceHandle.current();
      if (!workspace) workspace = await workspaceHandle.refresh();
      chatName = workspace?.title?.trim() || workspace?.name?.trim() || null;
    } catch (error) {
      console.error("[chat-todos] failed to load chat name:", error);
    }
  }
  return {
    agentId,
    workspaceId: resolvedWorkspaceId,
    chatName,
    agentTitle: snapshot?.title ?? null,
    provider: snapshot?.provider,
    model: snapshot?.model ?? null,
    modeId: snapshot?.currentModeId ?? null,
    cwd: snapshot?.cwd ?? null,
  };
}

/**
 * Index of the true latest bookmarkable entry, including tool calls from a live
 * turn, while skipping synthetic rows and slash commands like /compact.
 */
function latestBookmarkableIndex(entries: TimelineEntry[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    const item = entry.item;
    if (item.type === "tool_call") return index;
    if (item.type === "assistant_message" || item.type === "user_message") {
      if (isSkippableMessage(item)) continue;
      if (item.text.trim().length > 0) return index;
    }
  }
  return -1;
}

export async function resolveLatestMoment(
  context: PluginHandlerContext,
  agentId: string,
  workspaceId?: string,
): Promise<{ anchor: TodoAnchor; copy: TodoCopy; source: TodoCopySource; meta: AgentMeta }> {
  const metadata = await agentMetadata(context, agentId, workspaceId);
  const handle = context.paseo.agents.ref(agentId);
  const page = await handle.timeline.refetch({
    direction: "tail",
    limit: 20,
    wholeTurns: true,
  });
  const entries = page.entries as TimelineEntry[];
  const targetIndex = latestBookmarkableIndex(entries);
  if (targetIndex < 0) {
    throw new Error("This chat has no messages yet.");
  }
  const entry = entries[targetIndex]!;
  const userRequest = latestUserRequest(entries, targetIndex);
  return {
    anchor: buildAnchor(entry, page, metadata, targetIndex),
    copy: entryCopy(entry.item, { userRequest }),
    source: itemCopySource(entry.item, userRequest),
    meta: metadata,
  };
}

export type RevealTarget = {
  role: TodoRole;
  domIds: string[];
  turnId?: string;
  messageId?: string;
  seq?: number;
  promptSeq?: number;
};

/**
 * A bookmark captured while a turn was still running points at the tool call
 * that was on screen. When that turn has finished, reveal its final assistant
 * reply (the text that answers the request) instead of the intermediate
 * process row. Returns null when there is no later assistant text in the turn,
 * so the caller can fall back to the original anchor.
 */
export async function resolveRevealTarget(
  context: PluginHandlerContext,
  input: {
    agentId: string;
    role: TodoRole;
    turnId?: string;
    messageId?: string;
    callId?: string;
    epoch?: string;
    seqStart?: number;
    seqEnd?: number;
    promptSeq?: number;
  },
): Promise<RevealTarget | null> {
  if (input.role !== "tool" || !input.turnId || !input.epoch || input.seqStart === undefined) {
    return null;
  }
  const handle = context.paseo.agents.ref(input.agentId);
  let cursor = { epoch: input.epoch, seq: input.seqStart };
  let finalReply: TimelineEntry | undefined;
  for (let pages = 0; pages < 8; pages += 1) {
    const page = await handle.timeline.refetch({
      direction: "after",
      cursor,
      limit: 100,
    });
    if (page.error || page.epoch !== input.epoch) break;
    const entries = page.entries as TimelineEntry[];
    if (entries.length === 0) break;
    let leftTurn = false;
    for (const entry of entries) {
      if (entry.seqStart <= input.seqStart) continue;
      if (entry.turnId && entry.turnId !== input.turnId) {
        leftTurn = true;
        continue;
      }
      if (
        entry.turnId === input.turnId &&
        entry.item.type === "assistant_message" &&
        !isSkippableMessage(entry.item) &&
        entry.item.text.trim()
      ) {
        finalReply = entry;
      }
    }
    if (leftTurn || !page.hasNewer || !page.endCursor) break;
    const next = { epoch: page.endCursor.epoch, seq: page.endCursor.seq };
    if (next.epoch === cursor.epoch && next.seq <= cursor.seq) break;
    cursor = next;
  }
  if (!finalReply || finalReply.item.type !== "assistant_message") return null;
  return {
    role: "assistant",
    domIds: domIdsForEntry(finalReply),
    turnId: input.turnId,
    ...(finalReply.item.messageId ? { messageId: finalReply.item.messageId } : {}),
    seq: finalReply.seqEnd,
    ...(input.promptSeq !== undefined ? { promptSeq: input.promptSeq } : {}),
  };
}

export type TurnMoment = {
  anchor: TodoAnchor;
  copy: TodoCopy;
  source: TodoCopySource;
  meta: AgentMeta;
  userRequest?: string;
  finalReply?: string;
  toolCalls: string[];
};

function toolCallSummary(entry: TimelineEntry): string | undefined {
  if (entry.item.type !== "tool_call") return undefined;
  const base = summarize(itemText(entry.item), 180) || entry.item.name;
  const status = entry.item.status;
  const statusLabel = status === "failed" || status === "canceled" ? ` (${status})` : "";
  return `${base}${statusLabel}`;
}

/**
 * Resolves the completed turn matching `turnId` from the latest whole turn on
 * the agent's timeline. Returns null when a newer turn has already replaced it
 * or the turn has nothing bookmarkable.
 */
export async function resolveTurnMoment(
  context: PluginHandlerContext,
  input: { agentId: string; workspaceId?: string | null; turnId: string },
): Promise<TurnMoment | null> {
  const metadata = await agentMetadata(context, input.agentId, input.workspaceId ?? undefined);
  const handle = context.paseo.agents.ref(input.agentId);
  const page = await handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  const entries = (page.entries as TimelineEntry[]).filter(
    (entry) => entry.turnId === input.turnId,
  );
  if (entries.length === 0) return null;
  const targetIndex = latestBookmarkableIndex(entries);
  if (targetIndex < 0) return null;
  const target = entries[targetIndex]!;
  const userRequest = latestUserRequest(entries, entries.length - 1);
  const toolCalls: string[] = [];
  let finalReply: string | undefined;
  for (const entry of entries) {
    if (entry.item.type === "tool_call") {
      const summary = toolCallSummary(entry);
      if (summary) toolCalls.push(summary);
    } else if (entry.item.type === "assistant_message" && !isSkippableMessage(entry.item)) {
      const text = entry.item.text.trim();
      if (text) finalReply = text;
    }
  }
  return {
    anchor: buildAnchor(target, { epoch: page.epoch, entries }, metadata, targetIndex),
    copy: entryCopy(target.item, { userRequest }),
    source: itemCopySource(target.item, userRequest),
    meta: metadata,
    userRequest,
    finalReply,
    toolCalls,
  };
}

function normalizeComparable(text: string): string {
  return readableText(text).toLowerCase();
}

function entryMatchesMoment(entry: TimelineEntry, moment: MomentInput): boolean {
  const { item } = entry;
  if (moment.callId && item.type === "tool_call" && item.callId === moment.callId) return true;
  if (moment.messageId) {
    if (item.type === "assistant_message" && item.messageId === moment.messageId) return true;
    if (
      item.type === "user_message" &&
      (item.messageId === moment.messageId || item.clientMessageId === moment.messageId)
    ) {
      return true;
    }
  }
  if (moment.clientMessageId) {
    if (item.type === "user_message" && item.clientMessageId === moment.clientMessageId) return true;
  }
  if (moment.domId) {
    if (domIdsForEntry(entry).includes(moment.domId)) return true;
  }
  const excerpt = normalizeComparable(moment.excerpt);
  if (excerpt.length >= 12) {
    const text = normalizeComparable(itemText(item));
    if (text && (text.startsWith(excerpt.slice(0, 120)) || excerpt.startsWith(text.slice(0, 120)))) {
      return true;
    }
  }
  return false;
}

export async function resolveMoment(
  context: PluginHandlerContext,
  input: {
    agentId: string;
    workspaceId?: string;
    moment: MomentInput;
  },
): Promise<{ anchor: TodoAnchor; copy: TodoCopy; source: TodoCopySource; meta: AgentMeta }> {
  const metadata = await agentMetadata(context, input.agentId, input.workspaceId);
  const handle = context.paseo.agents.ref(input.agentId);
  try {
    let page = await handle.timeline.refetch({ direction: "tail", limit: 60 });
    let entries = page.entries as TimelineEntry[];
    let index = findMatchingEntry(entries, input.moment);
    let pages = 0;
    while (index < 0 && page.hasOlder && page.startCursor && pages < 3) {
      page = await handle.timeline.refetch({
        direction: "before",
        cursor: page.startCursor,
        limit: 100,
      });
      entries = [...(page.entries as TimelineEntry[]), ...entries];
      index = findMatchingEntry(entries, input.moment);
      pages += 1;
    }
    if (index >= 0) {
      const userRequest = latestUserRequest(entries, index);
      return {
        anchor: buildAnchor(entries[index]!, { epoch: page.epoch, entries }, metadata, index),
        copy: entryCopy(entries[index]!.item, { userRequest }),
        source: itemCopySource(entries[index]!.item, userRequest),
        meta: metadata,
      };
    }
  } catch (error) {
    console.error("[chat-todos] could not resolve moment against timeline:", error);
  }

  // The DOM can outlive a timeline refetch or use an id we cannot reproduce.
  // Keep the exact row id so jumping still works.
  const userRequest = input.moment.role === "user" ? input.moment.excerpt : undefined;
  const fallbackIds = [
    input.moment.domId,
    input.moment.messageId,
    input.moment.clientMessageId,
    input.moment.callId
      ? input.moment.turnId
        ? `agent_tool_turn:${encodeURIComponent(input.moment.turnId)}/${encodeURIComponent(input.moment.callId)}`
        : `agent_tool_${input.moment.callId}`
      : undefined,
  ].filter((id): id is string => Boolean(id));
  return {
    anchor: {
      agentId: input.agentId,
      workspaceId: metadata.workspaceId ?? undefined,
      chatName: metadata.chatName ?? undefined,
      agentTitle: metadata.agentTitle ?? undefined,
      provider: metadata.provider,
      role: input.moment.role ?? "other",
      excerpt: summarize(input.moment.excerpt) || "Bookmarked moment",
      timestamp: input.moment.timestamp ?? new Date().toISOString(),
      domIds: [...new Set(fallbackIds)],
      messageId: input.moment.messageId,
      clientMessageId: input.moment.clientMessageId,
      callId: input.moment.callId,
      turnId: input.moment.turnId,
      epoch: input.moment.epoch,
      seqStart: input.moment.seqStart,
      promptSeq: input.moment.promptSeq ?? input.moment.seqStart,
    },
    copy: momentCopy(input.moment, { userRequest }),
    source: momentCopySource(input.moment, userRequest),
    meta: metadata,
  };
}

function findMatchingEntry(entries: TimelineEntry[], moment: MomentInput): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry && isBookmarkable(entry) && entryMatchesMoment(entry, moment)) return index;
  }
  return -1;
}
