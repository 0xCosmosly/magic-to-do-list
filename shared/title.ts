import type { ChatTodo, TodoAnchor } from "./todos";

type TitleAnchor = Pick<TodoAnchor, "chatName" | "agentTitle">;

export function chatNameForAnchor(anchor: TitleAnchor): string | undefined {
  const name = anchor.chatName?.trim() || anchor.agentTitle?.trim();
  return name || undefined;
}

/** Adds `Chat name - ` unless the title already carries the chat name as a leading label. */
export function addChatNamePrefix(title: string, chatName: string): string {
  const trimmed = title.trim();
  const chat = chatName.trim();
  if (!trimmed || !chat) return title;
  const lowerTitle = trimmed.toLowerCase();
  const lowerChat = chat.toLowerCase();
  if (lowerTitle.startsWith(lowerChat)) {
    const remainder = trimmed.slice(chat.length);
    if (remainder === "") return title;
    // Already carries a label separator such as "Harness Sync - …" or "Harness Sync: …".
    if (/^\s*[-–—:·|]\s+/.test(remainder)) return title;
    // Starts with the chat name followed by a space ("Harness Sync icon update"):
    // normalize it to the canonical "Harness Sync - Icon update" label format.
    if (/^\s+/.test(remainder)) {
      const topic = remainder.trim();
      if (topic) {
        const normalizedTopic =
          topic[0] === topic[0].toLowerCase()
            ? `${topic[0].toUpperCase()}${topic.slice(1)}`
            : topic;
        const normalized = `${chat} - ${normalizedTopic}`;
        return normalized.length <= 240 ? normalized : normalized.slice(0, 240);
      }
      return title;
    }
  }
  const combined = `${chat} - ${trimmed}`;
  return combined.length <= 240 ? combined : combined.slice(0, 240);
}

/** Removes only the exact canonical `Chat name - ` prefix this plugin adds. */
export function stripLeadingChatNamePrefix(title: string, chatName: string): string {
  const trimmed = title.trim();
  const chat = chatName.trim();
  if (!trimmed || !chat) return title;
  const prefix = `${chat} - `;
  if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = trimmed.slice(prefix.length).trim();
    if (rest) return rest;
  }
  return title;
}

/** True when the title already leads with the chat name as a label or prefix. */
export function titleHasChatName(title: string, anchor: TitleAnchor): boolean {
  const chat = chatNameForAnchor(anchor);
  if (!chat) return false;
  const trimmed = title.trim();
  if (!trimmed.toLowerCase().startsWith(chat.toLowerCase())) return false;
  const remainder = trimmed.slice(chat.length);
  return remainder === "" || /^\s*[-–—:·|]\s+/.test(remainder) || /^\s+/.test(remainder);
}

export type TodoChatTitleParts = {
  chatName: string;
  topic: string;
};

/**
 * Splits a title that carries a chat-name label into the label and the actual
 * todo topic, so the UI can style the chat name as a separate chip. Only splits
 * when the chat-name setting is on and a non-empty topic remains.
 */
export function splitTodoChatName(
  title: string,
  anchor: TitleAnchor,
  useChatNameInTitle: boolean,
): TodoChatTitleParts | null {
  if (!useChatNameInTitle) return null;
  const chatName = chatNameForAnchor(anchor);
  if (!chatName) return null;
  const trimmed = title.trim();
  if (!trimmed.toLowerCase().startsWith(chatName.toLowerCase())) return null;
  const remainder = trimmed.slice(chatName.length);
  if (!remainder) return null;
  const labeled = /^\s*[-–—:·|]\s+(.+)$/.exec(remainder);
  const topic = labeled?.[1]?.trim() || (/^\s+(.+)$/.exec(remainder)?.[1]?.trim() ?? "");
  if (!topic) return null;
  return { chatName, topic };
}

export function formatTodoTitle(
  baseTitle: string,
  anchor: TitleAnchor,
  useChatNameInTitle: boolean,
): string {
  if (!useChatNameInTitle) return baseTitle;
  const chatName = chatNameForAnchor(anchor);
  return chatName ? addChatNamePrefix(baseTitle, chatName) : baseTitle;
}

export function baseTitleOf(todo: Pick<ChatTodo, "title" | "baseTitle">): string {
  return todo.baseTitle ?? todo.title;
}

export function displayedTodoTitle(
  todo: Pick<ChatTodo, "title" | "baseTitle" | "anchor">,
  useChatNameInTitle: boolean,
): string {
  if (useChatNameInTitle) {
    return formatTodoTitle(baseTitleOf(todo), todo.anchor, true);
  }
  return todo.baseTitle ?? todo.title;
}

/**
 * Title fields to persist for a todo. When the setting is on, `title` is the
 * rewritten display title and `baseTitle` keeps the un-prefixed topic so the
 * item can switch cleanly when the setting is turned off.
 */
export function titleFieldsForSetting(
  baseTitle: string,
  anchor: TitleAnchor,
  useChatNameInTitle: boolean,
): { title: string; baseTitle?: string } {
  const base = baseTitle.trim() || baseTitle;
  if (!useChatNameInTitle) return { title: base };
  return { title: formatTodoTitle(base, anchor, true), baseTitle: base };
}
