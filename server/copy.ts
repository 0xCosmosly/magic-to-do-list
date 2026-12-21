import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { MomentInput, TodoRole, TodoTag } from "../shared/todos";

export type TodoCopy = {
  title: string;
  summary: string;
  tag?: TodoTag;
};

export type TodoCopySource = {
  role: TodoRole;
  kind: string;
  content: string;
  toolName?: string;
  /** The user request that led to this moment, used to frame the title. */
  userRequest?: string;
};

export type CopyContext = {
  userRequest?: string;
};

function requestTitle(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const body = proseText(raw);
  if (!body) return undefined;
  return makeTitle(body) || undefined;
}

function withRequestTitle(copy: TodoCopy, userRequest?: string): TodoCopy {
  const title = requestTitle(userRequest);
  return title && title !== copy.title ? { ...copy, title } : copy;
}

const MAX_TITLE = 72;
const MAX_SUMMARY = 220;

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Plain prose with code fences, markdown markers, and URLs removed. */
export function proseText(raw: string): string {
  const withoutCode = raw
    .replace(/```[^\n]*\n[\s\S]*?```/g, " ")
    .replace(/```[\s\S]*$/g, " ");
  return collapse(
    withoutCode
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
      .replace(/^[ \t]*[-*+][ \t]+/gm, "")
      .replace(/^[ \t]*>[ \t]*/gm, "")
      .replace(/[*_~]+/g, "")
      .replace(/\|/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

function truncateAtWord(value: string, max: number): string {
  const text = collapse(value);
  if (text.length <= max) return text;
  const slice = text.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > Math.floor(max * 0.55) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function firstSentence(value: string): string {
  const match = value.match(/^[\s\S]*?[.!?](?=\s|$)/);
  return (match ? match[0] : value).trim();
}

function condense(value: string, max: number): string {
  const text = collapse(value);
  if (text.length <= max) return text;
  const sentences = text.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g)?.map((part) => part.trim());
  if (!sentences || sentences.length === 0) return truncateAtWord(text, max);
  let output = "";
  for (const sentence of sentences) {
    const candidate = output ? `${output} ${sentence}` : sentence;
    if (candidate.length > max) {
      if (!output) return truncateAtWord(sentence, max);
      break;
    }
    output = candidate;
  }
  return output || truncateAtWord(text, max);
}

function stripLeadIns(value: string): string {
  let text = value.trim();
  for (let index = 0; index < 3; index += 1) {
    const next = text
      .replace(/^(?:please|ok(?:ay)?|so|also|now|hey|hi|alright)[,\s]+/i, "")
      .replace(/^(?:can|could|would|will) you(?: please)?\s+/i, "")
      .replace(/^(?:i(?:'d| would)? (?:like|want|need)(?: you)? to)\s+/i, "")
      .replace(/^help me(?: to)?\s+/i, "");
    if (next === text) break;
    text = next;
  }
  return text;
}

function stripAssistantLeadIns(value: string): string {
  return value
    .replace(/^(?:sure|certainly|done|okay|ok|great)[!.,:\s]+/i, "")
    .trim();
}

function withPeriod(value: string): string {
  const text = value.trim();
  if (!text) return "";
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function sentenceCase(value: string): string {
  const text = value.trim().replace(/\.$/, "");
  if (!text) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function makeTitle(value: string, options: { stripAssistant?: boolean } = {}): string {
  const cleaned = options.stripAssistant ? stripAssistantLeadIns(value) : stripLeadIns(value);
  const sentence = firstSentence(cleaned || value);
  return sentenceCase(truncateAtWord(sentence, MAX_TITLE));
}

function userCopy(raw: string): TodoCopy {
  const body = proseText(raw);
  if (!body) {
    const hasImage = /!\[/.test(raw) || /<img\b/i.test(raw);
    return {
      title: hasImage ? "Shared image" : "Bookmarked message",
      summary: hasImage
        ? "Come back to this image and decide what you need from it."
        : "Come back to this message and follow up on it.",
    };
  }
  return {
    title: makeTitle(body) || "Bookmarked request",
    summary: "Come back to this request and check the response.",
  };
}

function assistantCopy(raw: string): TodoCopy {
  const body = proseText(raw);
  if (!body) {
    return {
      title: "Agent reply",
      summary: "Review the agent's reply and decide what to do next.",
    };
  }
  return {
    title: makeTitle(body, { stripAssistant: true }) || "Agent reply",
    summary: "Review the agent's reply and decide what to do next.",
  };
}

function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function projectName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function clipPath(path: string, max = 48): string {
  const clean = collapse(path);
  if (clean.length <= max) return clean;
  const base = baseName(clean);
  if (base.length >= max - 4) return `…/${truncateAtWord(base, max - 2)}`;
  return `…/${clean.slice(clean.length - (max - 2))}`;
}

function quote(value: string, max = 40): string {
  return `"${truncateAtWord(value, max)}"`;
}

function stripEnvPrefix(value: string): string {
  return value.replace(
    /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/,
    "",
  );
}

function stripCdPrefixes(command: string): string {
  let rest = command.trim();
  for (let index = 0; index < 5; index += 1) {
    const match = rest.match(
      /^(?:(?:cd|pushd)\s+(?:"[^"]*"|'[^']*'|\S+)|(?:export|set)\s+[^&;]+)\s*(?:&&|;)\s*/,
    );
    if (!match) break;
    rest = rest.slice(match[0].length).trim();
  }
  return rest;
}

function tokenize(segment: string): string[] {
  const matches = segment.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) ?? [];
  return matches.map((token) => token.replace(/^(['"])([\s\S]*)\1$/, "$2"));
}

type CommandPhrase =
  | { kind: "search"; query: string }
  | { kind: "inspect"; target: string }
  | { kind: "script"; language: string }
  | { kind: "command"; label: string };

function detectScriptLanguage(firstLine: string): string | undefined {
  const command = stripEnvPrefix(stripCdPrefixes(firstLine));
  const lower = command.toLowerCase();
  if (/^(?:python|python3|python3\.\d+)\b/.test(lower)) return "Python";
  if (/^(?:node|bun|deno|tsx|ts-node)\b/.test(lower)) return "Node";
  if (/^(?:swift)\b/.test(lower)) return "Swift";
  if (/^(?:ruby|perl|php)\b/.test(lower)) return "Ruby";
  if (/^(?:bash|sh|zsh)\b/.test(lower)) return "shell";
  return undefined;
}

function explainSegment(segment: string): CommandPhrase | undefined {
  const clean = stripEnvPrefix(segment.trim());
  if (!clean) return undefined;
  const tokens = tokenize(clean);
  if (tokens.length === 0) return undefined;
  const command = (tokens[0].split("/").pop() ?? tokens[0]).toLowerCase();
  const args = tokens.slice(1);
  if (command === "cd" || command === "pushd" || command === "export" || command === "set") {
    return undefined;
  }
  if (
    (command === "npm" || command === "pnpm" || command === "yarn" || command === "bun") &&
    args[0]
  ) {
    const label =
      args[0] === "run" && args[1] ? `${command} run ${args[1]}` : `${command} ${args[0]}`;
    return { kind: "command", label };
  }
  if (command === "git" && args[0]) {
    const sub = args.slice(1).find((arg) => !arg.startsWith("-"));
    return { kind: "command", label: `git ${args[0]}${sub ? ` ${baseName(sub)}` : ""}` };
  }
  if (["rg", "grep", "ag", "ack", "egrep", "fgrep"].includes(command)) {
    const query = args.find((arg) => !arg.startsWith("-"));
    return { kind: "search", query: query ?? "text" };
  }
  if (["cat", "head", "tail", "sed", "awk", "ls", "find", "wc", "stat"].includes(command)) {
    const positional = args.filter((arg) => !arg.startsWith("-") && !/^\d+$/.test(arg));
    const target = positional[positional.length - 1];
    return { kind: "inspect", target: target ? baseName(target) : "files" };
  }
  if (["python", "python3", "node", "bun", "deno", "swift", "ruby", "perl"].includes(command)) {
    const language =
      command.startsWith("python") ? "Python" : command === "swift" ? "Swift" : command === "ruby" || command === "perl" ? "Ruby" : "Node";
    return { kind: "script", language };
  }
  const meaningful = [command, ...args.filter((arg) => !arg.startsWith("-"))].slice(0, 3);
  return { kind: "command", label: meaningful.join(" ") };
}

function shellCopy(command: string, cwd?: string): TodoCopy {
  const where = cwd ? ` in ${projectName(cwd)}` : "";
  const rest = stripCdPrefixes(command);
  if (!rest) {
    return {
      title: "Shell command",
      summary: "Review the shell command result and decide what to do next.",
    };
  }
  const firstLine = rest.split(/\r?\n/)[0]?.trim() ?? "";
  const isScript = rest.includes("\n") || /<<-?\s*["']?\w+/.test(firstLine);
  if (isScript) {
    const language = detectScriptLanguage(firstLine) ?? "shell";
    return {
      title: `${language} script`,
      summary: `Check the ${language} script output${where} before continuing.`,
    };
  }
  const segments = rest
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  let phrase: CommandPhrase | undefined;
  let index = 0;
  while (!phrase && index < segments.length) {
    phrase = explainSegment(segments[index]!);
    index += 1;
  }
  if (!phrase) {
    return {
      title: "Shell command",
      summary: "Review the shell command output and decide what to do next.",
    };
  }
  const suffix = segments.length - index > 0 ? " and the remaining steps" : "";
  if (phrase.kind === "search") {
    return {
      title: `Search: ${quote(phrase.query, 48)}`,
      summary: `Review what the search for ${quote(phrase.query, 60)} found${where}${suffix}.`,
    };
  }
  if (phrase.kind === "inspect") {
    return {
      title: truncateAtWord(phrase.target, 60),
      summary: `Review ${phrase.target}${where} and decide what to do next${suffix}.`,
    };
  }
  if (phrase.kind === "script") {
    return {
      title: `${phrase.language} script`,
      summary: `Check the ${phrase.language} script output${where} before continuing${suffix}.`,
    };
  }
  const label = truncateAtWord(phrase.label, 60);
  return {
    title: label,
    summary: `Check the result of ${quote(label, 80)}${where} and decide what to do next${suffix}.`,
  };
}

function toolCopy(
  name: string,
  detail: ToolCallDetail | undefined,
  rawText: string,
): TodoCopy {
  if (!detail) {
    const body = proseText(rawText);
    return {
      title: body ? makeTitle(body) : name || "Tool result",
      summary: `Review what ${name || "the tool"} returned and decide what to do next.`,
    };
  }
  switch (detail.type) {
    case "shell":
      return shellCopy(detail.command ?? "", detail.cwd);
    case "read": {
      const file = clipPath(detail.filePath);
      return {
        title: truncateAtWord(baseName(detail.filePath), 60),
        summary: `Review what the agent found in ${file}.`,
      };
    }
    case "edit": {
      const file = clipPath(detail.filePath);
      return {
        title: `${truncateAtWord(baseName(detail.filePath), 60)} changes`,
        summary: `Review the changes to ${file}.`,
      };
    }
    case "write": {
      const file = clipPath(detail.filePath);
      return {
        title: `New ${truncateAtWord(baseName(detail.filePath), 60)}`,
        summary: `Review the new content in ${file}.`,
      };
    }
    case "search": {
      const query = truncateAtWord(detail.query || "matching items", 60);
      const isWeb =
        detail.toolName === "web_search" || /web_search/i.test(name);
      return {
        title: `${isWeb ? "Web search" : "Search"}: ${quote(query, 48)}`,
        summary: isWeb
          ? `Review the web results for ${quote(query, 80)}.`
          : `Review the codebase results for ${quote(query, 80)}.`,
      };
    }
    case "fetch": {
      let label = detail.url;
      try {
        const url = new URL(detail.url);
        label = `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
      } catch {
        // Keep the original URL when it is not parseable.
      }
      return {
        title: truncateAtWord(label, 60),
        summary: `Review the information fetched from ${truncateAtWord(label, 80)}.`,
      };
    }
    case "worktree_setup":
      return {
        title: `${truncateAtWord(detail.branchName, 48)} worktree`,
        summary: `Review the ${detail.branchName} worktree setup.`,
      };
    case "sub_agent": {
      const description = detail.description?.trim();
      return {
        title: description
          ? `Subagent: ${truncateAtWord(description, 50)}`
          : "Subagent",
        summary: description
          ? `Review the subagent's findings on ${truncateAtWord(description, 120)}.`
          : "Review the subagent's findings.",
      };
    }
    case "plain_text": {
      const body = proseText(detail.text ?? detail.label ?? rawText);
      return {
        title: makeTitle(detail.label ? proseText(detail.label) : body) || `${name || "Tool"} output`,
        summary: `Review the output from ${name || "the tool"} and decide what to do next.`,
      };
    }
    case "plan": {
      const body = proseText(detail.text);
      return {
        title: body ? makeTitle(body) : "Proposed plan",
        summary: "Review the proposed plan and decide what to do next.",
      };
    }
    case "unknown":
    default: {
      const body = proseText(rawText);
      const cleanedBody = body.replace(/^.*?\s—\s/, "");
      const fallback = cleanedBody && cleanedBody !== body ? cleanedBody : body;
      if (!fallback || /^tool call$/i.test(fallback)) {
        return {
          title: name || "Tool result",
          summary: `Review the ${name || "tool"} result and decide what to do next.`,
        };
      }
      return {
        title: makeTitle(fallback),
        summary: `Review the ${name || "tool"} result and decide what to do next.`,
      };
    }
  }
}

function rawTextOfItem(item: AgentTimelineItem): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.text;
    case "tool_call": {
      const detail = (item.detail ?? {}) as unknown as Record<string, unknown>;
      const parts = [item.name];
      for (const key of ["description", "command", "filePath", "path", "query"]) {
        const value = detail[key];
        if (typeof value === "string" && value.trim()) parts.push(value.trim());
      }
      return parts.join(" — ");
    }
    default:
      return "";
  }
}

export function entryCopy(item: AgentTimelineItem, context: CopyContext = {}): TodoCopy {
  let copy: TodoCopy;
  switch (item.type) {
    case "user_message":
      copy = userCopy(item.text);
      break;
    case "assistant_message":
      copy = assistantCopy(item.text);
      break;
    case "tool_call":
      copy = toolCopy(item.name, item.detail, rawTextOfItem(item));
      break;
    default: {
      const body = proseText(rawTextOfItem(item));
      copy = body
        ? {
            title: makeTitle(body) || "Bookmarked chat",
            summary: "Review this chat and decide what to do next.",
          }
        : { title: "Bookmarked chat", summary: "Review this chat and decide what to do next." };
    }
  }
  return withRequestTitle(copy, context.userRequest);
}

export function momentCopy(moment: MomentInput, context: CopyContext = {}): TodoCopy {
  const role = moment.role;
  let copy: TodoCopy;
  if (role === "user") {
    copy = userCopy(moment.excerpt);
  } else if (role === "assistant") {
    copy = assistantCopy(moment.excerpt);
  } else if (role === "tool") {
    const raw = collapse(moment.excerpt);
    const match = raw.match(/^([A-Za-z0-9_.:/-]+)\s+—\s+([\s\S]+)$/);
    if (match) {
      copy = toolCopy(match[1]!, undefined, raw);
    } else {
      const body = proseText(raw);
      copy =
        !body || /^tool call$/i.test(body) || /^bookmarked moment$/i.test(body)
          ? {
              title: "Tool call",
              summary: "Review the tool result and decide what to do next.",
            }
          : {
              title: makeTitle(body),
              summary: "Review the tool result and decide what to do next.",
            };
    }
  } else {
    const body = proseText(moment.excerpt);
    copy = body
      ? {
          title: makeTitle(body),
          summary: "Review this chat and decide what to do next.",
        }
      : { title: "Bookmarked chat", summary: "Review this chat and decide what to do next." };
  }
  const userRequest = context.userRequest ?? (role === "user" ? moment.excerpt : undefined);
  return withRequestTitle(copy, userRequest);
}

function safeJson(value: unknown, max = 700): string {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text ? truncateAtWord(text, max) : "";
  } catch {
    return "";
  }
}

function toolPromptContent(
  name: string,
  detail: ToolCallDetail | undefined,
  rawText: string,
): string {
  if (!detail) return `Tool: ${name}\n${rawText}`;
  switch (detail.type) {
    case "shell": {
      const cwd = detail.cwd ? `\nWorking directory: ${detail.cwd}` : "";
      return `Tool: ${name} (shell)${cwd}\nCommand:\n${detail.command ?? ""}`;
    }
    case "read":
      return `Tool: ${name} (read)\nFile: ${detail.filePath}`;
    case "edit": {
      const preview = detail.newString ? `\nNew text preview:\n${detail.newString}` : "";
      return `Tool: ${name} (edit)\nFile: ${detail.filePath}${preview}`;
    }
    case "write": {
      const preview = detail.content ? `\nContent preview:\n${detail.content}` : "";
      return `Tool: ${name} (write)\nFile: ${detail.filePath}${preview}`;
    }
    case "search":
      return `Tool: ${name} (search${detail.toolName ? `, ${detail.toolName}` : ""})\nQuery: ${detail.query}`;
    case "fetch":
      return `Tool: ${name} (fetch)\nURL: ${detail.url}${detail.prompt ? `\nRequest: ${detail.prompt}` : ""}`;
    case "worktree_setup":
      return `Tool: ${name} (worktree setup)\nBranch: ${detail.branchName}\nPath: ${detail.worktreePath}`;
    case "sub_agent":
      return `Tool: ${name} (subagent${detail.subAgentType ? `, ${detail.subAgentType}` : ""})\n${detail.description ?? detail.log ?? rawText}`;
    case "plain_text":
      return `Tool: ${name}\n${detail.label ? `${detail.label}\n` : ""}${detail.text ?? ""}`;
    case "plan":
      return `Tool: ${name} (plan)\n${detail.text}`;
    case "unknown":
    default: {
      const input = safeJson(detail.input);
      const output = safeJson(detail.output);
      return `Tool: ${name}\n${rawText}${input ? `\nInput: ${input}` : ""}${output ? `\nOutput: ${output}` : ""}`;
    }
  }
}

function roleOfItem(item: AgentTimelineItem): TodoRole {
  if (item.type === "user_message") return "user";
  if (item.type === "assistant_message") return "assistant";
  if (item.type === "tool_call") return "tool";
  return "other";
}

export function itemCopySource(
  item: AgentTimelineItem,
  userRequest?: string,
): TodoCopySource {
  const role = roleOfItem(item);
  const request =
    userRequest?.trim() || (item.type === "user_message" ? item.text : undefined);
  if (item.type === "user_message") {
    return { role, kind: "User message", content: item.text, userRequest: request };
  }
  if (item.type === "assistant_message") {
    return { role, kind: "Agent reply", content: item.text, userRequest: request };
  }
  if (item.type === "tool_call") {
    return {
      role,
      kind: `Tool call (${item.name})`,
      toolName: item.name,
      content: toolPromptContent(item.name, item.detail, rawTextOfItem(item)),
      userRequest: request,
    };
  }
  return {
    role,
    kind: role === "other" ? "Chat entry" : role,
    content: rawTextOfItem(item) || "Bookmarked chat",
    userRequest: request,
  };
}

export function momentCopySource(
  moment: MomentInput,
  userRequest?: string,
): TodoCopySource {
  const role = moment.role ?? "other";
  const request =
    userRequest?.trim() || (role === "user" ? moment.excerpt : undefined);
  const kind =
    role === "user"
      ? "User message"
      : role === "assistant"
        ? "Agent reply"
        : role === "tool"
          ? "Tool call"
          : "Chat entry";
  const raw = collapse(moment.excerpt);
  const match = role === "tool" ? raw.match(/^([A-Za-z0-9_.:/-]+)\s+—\s+([\s\S]+)$/) : null;
  if (match) {
    return {
      role,
      kind: `Tool call (${match[1]})`,
      toolName: match[1],
      content: `Tool: ${match[1]}\n${match[2]}`,
      userRequest: request,
    };
  }
  return { role, kind, content: moment.excerpt, userRequest: request };
}

export function legacyCopySource(anchor: {
  role: TodoRole;
  excerpt: string;
}): TodoCopySource {
  return momentCopySource({
    role: anchor.role,
    excerpt: anchor.excerpt,
  });
}
