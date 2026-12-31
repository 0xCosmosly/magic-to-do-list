import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TodoTag } from "../shared/todos";
import type { TodoCopy, TodoCopySource } from "./copy";

export type SummaryAgentConfig = {
  provider?: string;
  model?: string | null;
  modeId?: string | null;
  cwd?: string | null;
  agentTitle?: string | null;
};

const SUMMARY_TIMEOUT_MS = 20_000;
const MAX_SOURCE_CHARS = 4000;
const MAX_REQUEST_CHARS = 2000;
const HELPER_TOOL_POLICY = {
  preapproved: [],
  unmatched: "deny" as const,
  denyMessage: "Do not use any tools. Reply with only the requested JSON object.",
};

const SYSTEM_PROMPT = [
  "You label bookmarked chat entries as short comeback todos.",
  "A title is a compact noun-phrase label naming the topic of the user's last request. Never start a title with a verb, and never prefix it with the chat name (the app adds the chat name itself when that option is on). A summary is a short imperative next step when there is something to do, or a short reference phrase when the prompt is complete. A tag is either Complete (the user's prompt is complete — for example the agent reports it is done — and no further action is required from the user; optional ideas the user did not ask for do not make it Review) or Review (there is something for the user to look at). Never choose Action Needed: that tag is assigned live only while Paseo is waiting on the user mid-task.",
  "Reply with only a valid JSON object and no prose, markdown, or code fences.",
  "Do not use any tools.",
].join(" ");

function promptFor(source: TodoCopySource, agentTitle?: string | null): string {
  const content = source.content.trim().slice(0, MAX_SOURCE_CHARS);
  const request = (
    source.userRequest?.trim() ||
    (source.role === "user" ? source.content.trim() : "")
  ).slice(0, MAX_REQUEST_CHARS);
  const chat = agentTitle?.trim() ? `Chat title: ${agentTitle.trim()}\n` : "";
  return [
    "Create a todo entry for this saved chat bookmark.",
    "",
    `Bookmark kind: ${source.kind}`,
    ...(chat ? [chat.trimEnd()] : []),
    "User's last request (summarize this as the title):",
    '"""',
    request || "(not available; infer the task from the bookmarked content)",
    '"""',
    "",
    "Bookmarked chat content (use this to frame what to do when coming back):",
    '"""',
    content || "(no text content)",
    '"""',
    "",
    "Return ONLY a JSON object with exactly these keys:",
    '{"title": "...", "summary": "...", "tag": "..."}',
    "",
    "Examples:",
    '{"title":"Mac cleanup","summary":"Cleanup finished and verified","tag":"Complete"}',
    '{"title":"Mac permissions","summary":"Review blockers and how to proceed","tag":"Review"}',
    "",
    "Rules:",
    "- title: 2 to 6 words, sentence case, a compact noun-phrase topic label naming the user's last request or goal, not the agent's actions. Do not start the title with a verb. Do not add a chat-name prefix like \"Chat name - Topic\"; the app adds the chat name itself when that option is on. Write \"Mac permissions\", not \"Fix Mac permissions\"; write \"Migration plan\", not \"Review migration plan\"; write \"Harness Sync icon update\", not \"Update Harness Sync icon\". Not a sentence. Never copy the request verbatim. No trailing period.",
    "- summary: 3 to 10 words. For Review, an imperative phrase describing the one thing to do next when returning to this bookmarked entry (prefer a verb like Review, Check, Decide, Test, Confirm, or Follow up, like \"Review blockers and how to proceed\"). For Complete, a short reference phrase describing the finished result, like \"Cleanup finished and verified\". Base it on the bookmarked content and user's request. Do not narrate every step or list multiple steps. No trailing period, no markdown.",
    "- tag: exactly one of \"Complete\" or \"Review\". Use \"Complete\" when the user's prompt is complete and there is no further action required from the user — for example the agent reports the request is done, finished, or completed, or reports the requested work finished and nothing further is required. Optional ideas or follow-ups the user did not ask for do not make it Review. Use \"Review\" when there is something for the user to look at: work to inspect, verify, or choose from, or a result or decision that is part of the request. Never use \"Action Needed\"; that tag is assigned live only while Paseo is waiting on the user.",
    "- The summary should make sense on its own in a todo list, e.g. what the user needs to inspect, unblock, verify, or decide next, or what was completed.",
    "- Never use the word \"moment\" in the title or summary; say \"chat\" or \"bookmark\" instead.",
    "- If no user request is available, infer the task goal from the bookmarked content and write the title from that goal.",
    "- Keep raw commands, file paths, and code out of the title and summary unless essential.",
  ].join("\n");
}

function cleanField(value: string): string {
  return value
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text) return null;
  let candidate = text;
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidate = text.slice(first, last + 1);
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeTodoTag(value: unknown): TodoTag {
  if (typeof value !== "string") return "review";
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (
    normalized === "complete" ||
    normalized === "completed" ||
    normalized === "done" ||
    normalized === "finished"
  ) {
    return "complete";
  }
  // Review for Review/Review Needed and anything else; Action Needed is never
  // chosen by the helper because it is derived live from Paseo prompts.
  return "review";
}

function copyFromRecord(record: Record<string, unknown>): TodoCopy | null {
  const titleRaw = typeof record.title === "string" ? record.title : "";
  const summaryRaw = typeof record.summary === "string" ? record.summary : "";
  let title = cleanField(titleRaw).replace(/\.+$/, "");
  let summary = cleanField(summaryRaw).replace(/\.+$/, "");
  if (!title || !summary) return null;
  if (title.length > 80) title = `${title.slice(0, 77).trimEnd()}…`;
  if (summary.length > 200) summary = `${summary.slice(0, 197).trimEnd()}…`;
  return { title, summary, tag: normalizeTodoTag(record.tag) };
}

export function parseSummaryJson(raw: string): TodoCopy | null {
  const record = parseJsonRecord(raw);
  return record ? copyFromRecord(record) : null;
}

export const AUTO_ADD_THRESHOLD = 70;

const AUTO_SYSTEM_PROMPT = [
  "You review a finished agent chat turn and decide whether it deserves an automatic comeback todo.",
  "A title is a compact noun-phrase label naming the topic of the user's request. Never start a title with a verb, and never prefix it with the chat name (the app adds the chat name itself when that option is on). A summary is a short imperative next step when there is something to do, or a short reference phrase when the prompt is complete. A tag is either Complete (the user's prompt is complete — for example the agent reports it is done — and no further action is required from the user; optional ideas the user did not ask for do not make it Review) or Review (there is something for the user to look at). Never choose Action Needed: that tag is assigned live only while Paseo is waiting on the user mid-task.",
  "Reply with only a valid JSON object and no prose, markdown, or code fences.",
  "Do not use any tools.",
].join(" ");

export type AutoTodoSource = {
  userRequest?: string;
  finalReply?: string;
  toolCalls: string[];
  chatName?: string | null;
  agentTitle?: string | null;
};

export type AutoTodoDecision = {
  score: number;
  copy: TodoCopy;
};

export function parseAutoTodoJson(raw: string): AutoTodoDecision | null {
  const record = parseJsonRecord(raw);
  if (!record) return null;
  const rawScore =
    typeof record.score === "number"
      ? record.score
      : typeof record.score === "string" && record.score.trim()
        ? Number(record.score)
        : NaN;
  if (!Number.isFinite(rawScore)) return null;
  const score = Math.max(0, Math.min(100, rawScore));
  const copy = copyFromRecord(record);
  if (!copy) return null;
  return { score, copy };
}

function clipForPrompt(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function autoPromptFor(source: AutoTodoSource): string {
  const request = clipForPrompt(source.userRequest ?? "", MAX_REQUEST_CHARS);
  const reply = clipForPrompt(source.finalReply ?? "", 3000);
  const tools = source.toolCalls.slice(0, 24).map((line) => `- ${clipForPrompt(line, 180)}`);
  const chatName = source.chatName?.trim() || source.agentTitle?.trim() || "";
  return [
    "Decide whether this finished agent turn deserves an automatic todo item.",
    ...(chatName ? ["", `Chat: ${chatName}`] : []),
    "",
    "User's request:",
    '"""',
    request || "(not available)",
    '"""',
    "",
    "Final agent reply:",
    '"""',
    reply || "(no text reply)",
    '"""',
    "",
    "Actions taken during the turn:",
    ...(tools.length > 0 ? tools : ["(no tool calls)"]),
    "",
    "Score the turn from 0 to 100 for whether the user would want a todo linking back to it:",
    "- 0-30: casual chat, greetings, thanks, acknowledgements, trivial quick answers, status checks, or small talk with nothing to act on.",
    "- 31-59: minor or simple requests that are fully resolved and need no follow-up.",
    "- 60-79: real work or a useful outcome worth returning to: code, file, or configuration changes, research with findings, a plan or recommendation, or a meaningful answer with a clear next step.",
    "- 80-100: significant multi-step work, open blockers, unresolved follow-ups, or decisions the user needs to review.",
    `- Only turns scoring ${AUTO_ADD_THRESHOLD} or higher are added. When unsure, score below ${AUTO_ADD_THRESHOLD}.`,
    "",
    "Return ONLY a JSON object with exactly these keys:",
    '{"score": 72, "title": "Mac cleanup", "summary": "Cleanup finished and verified", "tag": "Complete"}',
    "",
    "Examples:",
    '{"score": 72, "title": "Mac cleanup", "summary": "Cleanup finished and verified", "tag": "Complete"}',
    '{"score": 72, "title": "Mac permissions", "summary": "Review completed changes and test results", "tag": "Review"}',
    "",
    "Rules:",
    "- score: an integer from 0 to 100 using the scale above.",
    '- title: 2 to 6 words, sentence case, a compact noun-phrase topic label naming the user\'s request or goal, not the agent\'s actions. Do not start the title with a verb. Do not add a chat-name prefix like "Chat name - Topic"; the app adds the chat name itself when that option is on. Write "Mac permissions", not "Fix Mac permissions"; write "Migration plan", not "Review migration plan"; write "Harness Sync icon update", not "Update Harness Sync icon". Not a sentence. Never copy the request verbatim. No trailing period.',
    '- summary: 3 to 10 words. For Review, an imperative phrase describing the one thing to do next when returning to this finished turn (prefer a verb like Review, Check, Decide, Test, Confirm, or Follow up, like "Review completed changes and test results"). For Complete, a short reference phrase describing the finished result, like "Cleanup finished and verified". Base it on what the agent did or what remains. Do not narrate every step or list multiple steps. No trailing period, no markdown.',
    '- tag: exactly one of "Complete" or "Review". Use "Complete" when the user\'s prompt is complete and there is no further action required from the user — for example the agent reports the request is done, finished, or completed, or reports the requested work finished and nothing further is required. Optional ideas or follow-ups the user did not ask for do not make it Review. Use "Review" when there is something for the user to look at in the finished turn: work to inspect, verify, or choose from, or a result or decision that is part of the request. Never use "Action Needed"; that tag is assigned live only while Paseo is waiting on the user.',
    "- The summary should make sense on its own in a todo list, e.g. what the user needs to inspect, verify, decide, or finish next, or what was completed.",
    '- Never use the word "moment" in the title or summary; say "chat" or "turn" instead.',
    "- Keep raw commands, file paths, and code out of the title and summary unless essential.",
  ].join("\n");
}

export async function evaluateAutoTodo(
  context: PluginHandlerContext,
  config: SummaryAgentConfig,
  source: AutoTodoSource,
): Promise<AutoTodoDecision> {
  const providerName = config.provider?.trim();
  if (!providerName) {
    throw new Error("No provider is available to evaluate this finished turn.");
  }
  const provider =
    config.model && !providerName.includes("/")
      ? `${providerName}/${config.model}`
      : providerName;
  const cwd = config.cwd?.trim() || process.cwd();
  let helper: Awaited<ReturnType<PluginHandlerContext["paseo"]["agents"]["create"]>> | undefined;
  try {
    helper = await context.paseo.agents.create({
      config: {
        provider,
        ...(config.modeId ? { modeId: config.modeId } : {}),
        systemPrompt: AUTO_SYSTEM_PROMPT,
        toolPolicy: HELPER_TOOL_POLICY,
      },
      cwd,
      background: true,
      title: "Magic To-Do List auto-add",
      prompt: autoPromptFor(source),
    });
    const result = await helper.waitForFinish(SUMMARY_TIMEOUT_MS);
    if (result.status !== "idle") {
      throw new Error(result.error ?? `Auto-add helper ended with status ${result.status}`);
    }
    const raw = await finalAssistantText(helper, result.lastMessage);
    const parsed = parseAutoTodoJson(raw);
    if (!parsed) {
      throw new Error("Auto-add helper did not return a usable JSON decision.");
    }
    return parsed;
  } finally {
    if (helper) {
      try {
        await helper.archive();
      } catch (error) {
        console.error("[chat-todos] could not archive auto-add helper:", error);
      }
    }
  }
}

async function finalAssistantText(
  handle: ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>,
  fallback: string | null,
): Promise<string> {
  if (fallback?.trim()) return fallback;
  try {
    const page = await handle.timeline.refetch({ direction: "tail", limit: 10 });
    const entries = page.entries as Array<{ item?: { type?: string; text?: string } }>;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const item = entries[index]?.item;
      if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
        return item.text;
      }
    }
  } catch (error) {
    console.error("[chat-todos] could not read summary helper output:", error);
  }
  return fallback ?? "";
}

const ADDRESSAL_SYSTEM_PROMPT = [
  "You decide whether a user's new message in a chat addresses any existing open todo items from that same chat.",
  "A todo is addressed when the user's message is relevant to that todo's task, ongoing work area, or project — including feedback, corrections, follow-up questions, answers to the agent's questions, next steps, or broader requests that encompass or affect the same feature, UI, or project.",
  "A todo is not addressed only when the user clearly switches to an unrelated subject or sends a generic greeting with no connection to that todo.",
  "Reply with only a valid JSON object and no prose, markdown, or code fences.",
  "Do not use any tools.",
].join(" ");

export type AddressalCandidate = {
  id: string;
  title: string;
  summary?: string | null;
  tag?: TodoTag;
  excerpt?: string | null;
};

export type AddressalSource = {
  userMessage: string;
  chatName?: string | null;
  candidates: AddressalCandidate[];
};

function addressalPromptFor(source: AddressalSource): string {
  const message = clipForPrompt(source.userMessage, MAX_REQUEST_CHARS);
  const chatName = source.chatName?.trim() || "";
  const lines: string[] = [
    "Decide which existing open todos are addressed by the user's new message.",
  ];
  if (chatName) lines.push("", `Chat: ${chatName}`);
  lines.push("", "Existing open todo(s):");
  source.candidates.forEach((candidate, index) => {
    lines.push(`${index + 1}. id: ${candidate.id}`);
    lines.push(`   title: ${clipForPrompt(candidate.title, 160)}`);
    if (candidate.summary?.trim()) lines.push(`   summary: ${clipForPrompt(candidate.summary, 300)}`);
    if (candidate.excerpt?.trim()) lines.push(`   context: ${clipForPrompt(candidate.excerpt, 240)}`);
    if (candidate.tag) lines.push(`   tag: ${candidate.tag}`);
  });
  lines.push(
    "",
    "User's new message:",
    '"""',
    message || "(empty)",
    '"""',
    "",
    "Rules:",
    "- Mark addressed true when the new message is relevant to that todo's task or directly responds to the agent's work on it: feedback, a correction, an answer to the agent's question, a follow-up on the same task, a request to continue, refine, or change that work, a broader request covering the same project/feature/UI (for example asking to restyle or polish everything in the same app after a UI todo), or accepting/acknowledging that work.",
    "- Mark addressed false only when the message clearly changes to an unrelated subject, starts unrelated work on a different topic, or is a generic greeting with no connection to that todo.",
    "- Judge each todo independently.",
    "",
    "Return ONLY a JSON object with exactly this shape, including every todo id exactly once:",
    '{"results":[{"id":"<id>","addressed":true},{"id":"<id>","addressed":false}]}',
  );
  return lines.join("\n");
}

export function parseAddressalJson(raw: string, candidateIds: string[]): Set<string> {
  const record = parseJsonRecord(raw);
  if (!record) throw new Error("Auto-clear helper did not return valid JSON.");
  const allowed = new Set(candidateIds);
  const addressed = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && allowed.has(value)) addressed.add(value);
  };
  const boolValue = (value: unknown): boolean | null => {
    if (value === true || value === false) return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    }
    return null;
  };
  if (Array.isArray(record.results)) {
    for (const entry of record.results) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (boolValue(item.addressed) === true) add(item.id);
    }
    return addressed;
  }
  if (Array.isArray(record.addressed)) {
    for (const id of record.addressed) add(id);
    return addressed;
  }
  const map =
    record.decisions && typeof record.decisions === "object" && !Array.isArray(record.decisions)
      ? (record.decisions as Record<string, unknown>)
      : record;
  let sawDecision = false;
  for (const [id, value] of Object.entries(map)) {
    if (!allowed.has(id)) continue;
    const decision = boolValue(value);
    if (decision === null) continue;
    sawDecision = true;
    if (decision) addressed.add(id);
  }
  if (!sawDecision) throw new Error("Auto-clear helper returned no usable addressal results.");
  return addressed;
}

export async function evaluateTodoAddressal(
  context: PluginHandlerContext,
  config: SummaryAgentConfig,
  source: AddressalSource,
): Promise<Set<string>> {
  if (source.candidates.length === 0) return new Set();
  const providerName = config.provider?.trim();
  if (!providerName) {
    throw new Error("No provider is available to check whether the todo was addressed.");
  }
  const provider =
    config.model && !providerName.includes("/")
      ? `${providerName}/${config.model}`
      : providerName;
  const cwd = config.cwd?.trim() || process.cwd();
  let helper: Awaited<ReturnType<PluginHandlerContext["paseo"]["agents"]["create"]>> | undefined;
  try {
    helper = await context.paseo.agents.create({
      config: {
        provider,
        ...(config.modeId ? { modeId: config.modeId } : {}),
        systemPrompt: ADDRESSAL_SYSTEM_PROMPT,
        toolPolicy: HELPER_TOOL_POLICY,
      },
      cwd,
      background: true,
      title: "Magic To-Do List auto-clear",
      prompt: addressalPromptFor(source),
    });
    const result = await helper.waitForFinish(SUMMARY_TIMEOUT_MS);
    if (result.status !== "idle") {
      throw new Error(result.error ?? `Auto-clear helper ended with status ${result.status}`);
    }
    const raw = await finalAssistantText(helper, result.lastMessage);
    return parseAddressalJson(
      raw,
      source.candidates.map((candidate) => candidate.id),
    );
  } finally {
    if (helper) {
      try {
        await helper.archive();
      } catch (error) {
        console.error("[chat-todos] could not archive auto-clear helper:", error);
      }
    }
  }
}

const CLEANUP_SYSTEM_PROMPT = [
  "You review existing open todo items in a chat against the user messages that came after each todo, and decide which todos the user has already addressed.",
  "A todo is already addressed when a later user message is relevant to that todo's task, ongoing work area, or project — including feedback, corrections, answers, follow-ups, decisions, broader requests that encompass or affect the same feature, UI, or project, or confirming/acknowledging that work.",
  "A todo is not addressed only when all later user messages are clearly about an unrelated subject or different work.",
  "Reply with only a valid JSON object and no prose, markdown, or code fences.",
  "Do not use any tools.",
].join(" ");

export type CleanupTodoSource = {
  chatName?: string | null;
  candidates: AddressalCandidate[];
  userMessages: string[];
};

function cleanupPromptFor(source: CleanupTodoSource): string {
  const chatName = source.chatName?.trim() || "";
  const lines: string[] = [];
  if (chatName) lines.push(`Chat: ${chatName}`, "");
  lines.push("Open todo(s):");
  source.candidates.forEach((candidate, index) => {
    lines.push(`${index + 1}. id: ${candidate.id}`);
    lines.push(`   title: ${clipForPrompt(candidate.title, 160)}`);
    if (candidate.summary?.trim()) lines.push(`   summary: ${clipForPrompt(candidate.summary, 300)}`);
    if (candidate.excerpt?.trim()) lines.push(`   context: ${clipForPrompt(candidate.excerpt, 240)}`);
    if (candidate.tag) lines.push(`   tag: ${candidate.tag}`);
  });
  lines.push("", "User messages that came after the todo(s), oldest to newest:");
  source.userMessages.forEach((message, index) => {
    lines.push(`${index + 1}. """${clipForPrompt(message, 1200)}"""`);
  });
  lines.push(
    "",
    "Rules:",
    "- For each todo, mark addressed true if any later user message is relevant to that todo's task or directly responds to the agent's work on it, including feedback, corrections, answers, follow-ups on the same task, broader requests covering the same project/feature/UI, decisions, or confirming/acknowledging that work.",
    "- Mark addressed false only if the later user messages are clearly about an unrelated subject or different work, with no connection to that todo.",
    "- Judge each todo independently.",
    "",
    "Return ONLY a JSON object with exactly this shape, including every todo id exactly once:",
    '{"results":[{"id":"<id>","addressed":true},{"id":"<id>","addressed":false}]}',
  );
  return lines.join("\n");
}

export async function evaluateTodoCleanup(
  context: PluginHandlerContext,
  config: SummaryAgentConfig,
  source: CleanupTodoSource,
): Promise<Set<string>> {
  if (source.candidates.length === 0) return new Set();
  const providerName = config.provider?.trim();
  if (!providerName) {
    throw new Error("No provider is available to check whether todos were already addressed.");
  }
  const provider =
    config.model && !providerName.includes("/")
      ? `${providerName}/${config.model}`
      : providerName;
  const cwd = config.cwd?.trim() || process.cwd();
  let helper: Awaited<ReturnType<PluginHandlerContext["paseo"]["agents"]["create"]>> | undefined;
  try {
    helper = await context.paseo.agents.create({
      config: {
        provider,
        ...(config.modeId ? { modeId: config.modeId } : {}),
        systemPrompt: CLEANUP_SYSTEM_PROMPT,
        toolPolicy: HELPER_TOOL_POLICY,
      },
      cwd,
      background: true,
      title: "Magic To-Do List cleanup",
      prompt: cleanupPromptFor(source),
    });
    const result = await helper.waitForFinish(SUMMARY_TIMEOUT_MS);
    if (result.status !== "idle") {
      throw new Error(result.error ?? `Cleanup helper ended with status ${result.status}`);
    }
    const raw = await finalAssistantText(helper, result.lastMessage);
    return parseAddressalJson(
      raw,
      source.candidates.map((candidate) => candidate.id),
    );
  } finally {
    if (helper) {
      try {
        await helper.archive();
      } catch (error) {
        console.error("[chat-todos] could not archive cleanup helper:", error);
      }
    }
  }
}

export async function generateTodoCopy(
  context: PluginHandlerContext,
  config: SummaryAgentConfig,
  source: TodoCopySource,
  fallback: TodoCopy,
): Promise<TodoCopy> {
  const providerName = config.provider?.trim();
  if (!providerName) return fallback;
  const provider =
    config.model && !providerName.includes("/")
      ? `${providerName}/${config.model}`
      : providerName;
  const cwd = config.cwd?.trim() || process.cwd();
  let helper: Awaited<ReturnType<PluginHandlerContext["paseo"]["agents"]["create"]>> | undefined;
  try {
    helper = await context.paseo.agents.create({
      config: {
        provider,
        ...(config.modeId ? { modeId: config.modeId } : {}),
        systemPrompt: SYSTEM_PROMPT,
        toolPolicy: HELPER_TOOL_POLICY,
      },
      cwd,
      background: true,
      title: "Magic To-Do List summary",
      prompt: promptFor(source, config.agentTitle),
    });
    const result = await helper.waitForFinish(SUMMARY_TIMEOUT_MS);
    if (result.status !== "idle") {
      throw new Error(result.error ?? `Summary helper ended with status ${result.status}`);
    }
    const raw = await finalAssistantText(helper, result.lastMessage);
    const parsed = parseSummaryJson(raw);
    if (!parsed) {
      throw new Error("Summary helper did not return a usable JSON title and summary.");
    }
    return parsed;
  } catch (error) {
    console.error("[chat-todos] AI summary failed:", error);
    throw error;
  } finally {
    if (helper) {
      try {
        await helper.archive();
      } catch (error) {
        console.error("[chat-todos] could not archive summary helper:", error);
      }
    }
  }
}

const IMPORTANCE_SYSTEM_PROMPT = [
  "You review the user's open todo list and rank every item by overall importance, from most important to least important.",
  "A todo is a short comeback item with a title, summary, status tag, and chat name. Decide which items matter most overall across all listed todos, using your own judgment rather than a fixed rule.",
  "Consider urgency and consequences if ignored, whether the user is blocked or needs to make a decision, the scope and impact of the work, commitments or open loops, and whether an item is already essentially complete or low value.",
  "The tag is a signal, not the only factor: Action Needed means the agent is currently blocked waiting on the user, Review means there is something for the user to inspect or decide, and Complete means the prompt is finished with no further action. Weigh all the information in each item.",
  "The todos may come from different chats; rank them together globally rather than grouping by chat or assuming they are related.",
  "Reply with only a valid JSON object and no prose, markdown, or code fences. Do not use any tools.",
].join(" ");

export type ImportanceCandidate = {
  id: string;
  title: string;
  summary?: string | null;
  tag?: TodoTag;
  chatName?: string | null;
  note?: string | null;
  origin?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

function importancePromptFor(candidates: ImportanceCandidate[]): string {
  const lines: string[] = [
    "Rank all of these open todos by overall importance, most important first.",
    "",
  ];
  candidates.forEach((candidate, index) => {
    lines.push(`${index + 1}. id: ${candidate.id}`);
    lines.push(`   title: ${clipForPrompt(candidate.title, 160)}`);
    if (candidate.summary?.trim()) lines.push(`   summary: ${clipForPrompt(candidate.summary, 300)}`);
    if (candidate.tag) lines.push(`   tag: ${candidate.tag}`);
    const chatName = candidate.chatName?.trim();
    if (chatName) lines.push(`   chat: ${clipForPrompt(chatName, 120)}`);
    if (candidate.origin) lines.push(`   origin: ${candidate.origin}`);
    if (candidate.createdAt) lines.push(`   created: ${candidate.createdAt}`);
    if (candidate.updatedAt) lines.push(`   updated: ${candidate.updatedAt}`);
    if (candidate.note?.trim()) lines.push(`   note: ${clipForPrompt(candidate.note, 400)}`);
  });
  lines.push(
    "",
    "Rules:",
    "- Rank the entire list globally. Most important first, least important last.",
    "- Use your judgment based on what the user most needs to notice, unblock, decide, or act on, considering urgency, consequences, impact, open loops, and current status.",
    "- Every todo id must appear exactly once in the output order.",
    "",
    "Return ONLY a JSON object with exactly this shape:",
    '{"order":["<id>","<id>"]}',
  );
  return lines.join("\n");
}

export function parseImportanceOrderJson(raw: string, candidateIds: string[]): string[] {
  const record = parseJsonRecord(raw);
  if (!record) throw new Error("Importance helper did not return valid JSON.");
  const rawOrder = Array.isArray(record.order)
    ? record.order
    : Array.isArray(record.ids)
      ? record.ids
      : null;
  if (!rawOrder) throw new Error("Importance helper returned no usable order.");
  const allowed = new Set(candidateIds);
  const seen = new Set<string>();
  const order: string[] = [];
  for (const entry of rawOrder) {
    if (typeof entry !== "string" || !allowed.has(entry) || seen.has(entry)) continue;
    seen.add(entry);
    order.push(entry);
  }
  if (order.length === 0) throw new Error("Importance helper returned no usable order.");
  for (const id of candidateIds) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}

export async function rankTodosByImportance(
  context: PluginHandlerContext,
  config: SummaryAgentConfig,
  candidates: ImportanceCandidate[],
): Promise<string[]> {
  if (candidates.length <= 1) return candidates.map((candidate) => candidate.id);
  const providerName = config.provider?.trim();
  if (!providerName) {
    throw new Error("No provider is available to rank todos by importance.");
  }
  const provider =
    config.model && !providerName.includes("/")
      ? `${providerName}/${config.model}`
      : providerName;
  const cwd = config.cwd?.trim() || process.cwd();
  let helper: Awaited<ReturnType<PluginHandlerContext["paseo"]["agents"]["create"]>> | undefined;
  try {
    helper = await context.paseo.agents.create({
      config: {
        provider,
        ...(config.modeId ? { modeId: config.modeId } : {}),
        systemPrompt: IMPORTANCE_SYSTEM_PROMPT,
        toolPolicy: HELPER_TOOL_POLICY,
      },
      cwd,
      background: true,
      title: "Magic To-Do List importance",
      prompt: importancePromptFor(candidates),
    });
    const result = await helper.waitForFinish(SUMMARY_TIMEOUT_MS);
    if (result.status !== "idle") {
      throw new Error(result.error ?? `Importance helper ended with status ${result.status}`);
    }
    const raw = await finalAssistantText(helper, result.lastMessage);
    return parseImportanceOrderJson(
      raw,
      candidates.map((candidate) => candidate.id),
    );
  } finally {
    if (helper) {
      try {
        await helper.archive();
      } catch (error) {
        console.error("[chat-todos] could not archive importance helper:", error);
      }
    }
  }
}
