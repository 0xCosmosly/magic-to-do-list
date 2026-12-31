import { Platform } from "react-native";

// This plugin typechecks without the DOM library. Declare only what this module uses.
type Bag = Record<string, unknown>;
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type StyleLike = {
  [key: string]: unknown;
  cssText: string;
  position: string;
  display: string;
  zIndex: string;
  alignItems: string;
  gap: string;
  height: string;
  padding: string;
  borderRadius: string;
  border: string;
  background: string;
  color: string;
  font: string;
  cursor: string;
  boxShadow: string;
  opacity: string;
  transition: string;
  top: string;
  left: string;
  backgroundColor: string;
  outline: string;
  outlineOffset: string;
  pointerEvents: string;
  setProperty(key: string, value: string): void;
};
type EventLike = {
  target: ElementLike | null;
  relatedTarget?: ElementLike | null;
  key?: string;
  stopPropagation(): void;
  preventDefault(): void;
};
type ElementLike = {
  [key: string]: unknown;
  parentElement: ElementLike | null;
  firstElementChild: ElementLike | null;
  nextElementSibling?: ElementLike | null;
  style: StyleLike;
  textContent: string | null;
  innerText?: string;
  className: string;
  id: string;
  isConnected?: boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelector(selector: string): ElementLike | null;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
  getClientRects(): ArrayLike<Rect>;
  getBoundingClientRect(): Rect;
  closest(selector: string): ElementLike | null;
  matches(selector: string): boolean;
  contains(node: ElementLike): boolean;
  appendChild(child: ElementLike): unknown;
  remove(): void;
  click(): void;
  scrollIntoView(options?: { block?: string; behavior?: string }): void;
  addEventListener(type: string, listener: (event: EventLike) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: EventLike) => void, capture?: boolean): void;
};
type DocumentLike = {
  body: ElementLike;
  activeElement: ElementLike | null;
  createElement(tag: string): ElementLike;
  querySelector(selector: string): ElementLike | null;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
  addEventListener(type: string, listener: (event: EventLike) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: EventLike) => void, capture?: boolean): void;
};
type WindowLike = {
  setTimeout(handler: () => void, timeout?: number): number;
  clearTimeout(handle: number): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(handle: number): void;
  addEventListener(type: string, listener: (event: EventLike) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: EventLike) => void, capture?: boolean): void;
};
type Fiber = {
  return?: Fiber;
  alternate?: Fiber;
  child?: Fiber;
  sibling?: Fiber;
  memoizedProps?: unknown;
  memoizedState?: unknown;
  updateQueue?: unknown;
};

declare const document: DocumentLike;
declare const window: WindowLike;

const bag = (value: unknown): Bag => (value !== null && typeof value === "object" ? (value as Bag) : {});

export type StagedProviderSwitchInfo = {
  provider: string;
  model?: string | null;
  modeId?: string | null;
};

type HookLike = { memoizedState?: unknown; next?: HookLike };

function stagedDraftOf(value: unknown): StagedProviderSwitchInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Bag;
  if (typeof obj.provider !== "string" || !obj.provider.trim()) return null;
  if (
    !("model" in obj) ||
    !("modeId" in obj) ||
    !("thinkingOptionId" in obj) ||
    !("options" in obj)
  ) {
    return null;
  }
  if (obj.model !== null && obj.model !== undefined && typeof obj.model !== "string") return null;
  if (obj.modeId !== null && obj.modeId !== undefined && typeof obj.modeId !== "string") return null;
  return {
    provider: obj.provider,
    model: typeof obj.model === "string" ? obj.model : null,
    modeId: typeof obj.modeId === "string" ? obj.modeId : null,
  };
}

function findStagedInValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): StagedProviderSwitchInfo | null {
  if (depth > 3 || !value || typeof value !== "object") return null;
  const direct = stagedDraftOf(value);
  if (direct) return direct;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStagedInValue(item, depth + 1, seen);
      if (found) return found;
    }
    return null;
  }
  const obj = value as Bag;
  if ("value" in obj) return findStagedInValue(obj.value, depth + 1, seen);
  return null;
}

function findStagedInFiberChain(fiber: Fiber | undefined): StagedProviderSwitchInfo | null {
  for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
    let hook = fiber.memoizedState as HookLike | undefined;
    for (let count = 0; hook && typeof hook === "object" && count < 400; count += 1) {
      const found = findStagedInValue(hook.memoizedState);
      if (found) return found;
      hook = hook.next;
    }
  }
  return null;
}

/**
 * Reads Paseo's staged provider-switch store through the composer banner's
 * React fiber so an add can use the pending target provider while the chat
 * still reports its previous provider. Off the web this returns null.
 */
export function detectStagedProviderSwitch(agentId: string): StagedProviderSwitchInfo | null {
  if (Platform.OS !== "web") return null;
  const banners = document.querySelectorAll('[data-testid="staged-provider-switch-banner"]');
  let fallback: StagedProviderSwitchInfo | null = null;
  let matches = 0;
  for (let index = 0; index < banners.length; index += 1) {
    const banner = banners[index];
    if (!banner || banner.getClientRects().length === 0) continue;
    const fiber = fiberOf(banner);
    if (!fiber) continue;
    const candidate = findStagedInFiberChain(fiber);
    if (!candidate) continue;
    matches += 1;
    const owner = contextOf(banner).agentId;
    if (owner === agentId) return candidate;
    if (!owner) fallback = candidate;
  }
  return matches === 1 ? fallback : null;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

function readableText(value: string): string {
  return value
    .replace(/^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/gm, " ")
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(^|\n)\s*[#>*]+\s*/g, " ")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function summarize(value: string, max = 320): string {
  const clean = readableText(value);
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

function fiberOf(element: ElementLike): Fiber | undefined {
  const key = Object.keys(element).find(
    (name) => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"),
  );
  return key ? (element[key] as Fiber) : undefined;
}

function ancestorProps(fiber: Fiber | undefined): Bag[] {
  const result: Bag[] = [];
  for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
    result.push(bag(fiber.memoizedProps));
  }
  return result;
}

type ChatContext = { agentId?: string; workspaceId?: string; serverId?: string };

function contextFrom(propsList: Bag[]): ChatContext {
  let agentId: string | undefined;
  let workspaceId: string | undefined;
  let serverId: string | undefined;
  for (const props of propsList) {
    serverId ??= text(props.serverId);
    workspaceId ??= text(props.workspaceId) ?? text(bag(props.workspace).id);
    agentId ??= text(props.agentId) ?? text(bag(props.agent).id);
  }
  return { agentId, workspaceId, serverId };
}

const contextOf = (element: ElementLike): ChatContext => contextFrom(ancestorProps(fiberOf(element)));

function jumpFnFromValue(value: unknown, depth = 0): ((seq: number) => void) | undefined {
  if (depth > 2 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length && index < 400; index += 1) {
      const found = jumpFnFromValue(value[index], depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const obj = value as Bag;
  if (
    typeof obj.jumpToPrompt === "function" &&
    typeof obj.reportReadingPosition === "function" &&
    Array.isArray(obj.prompts)
  ) {
    return obj.jumpToPrompt as (seq: number) => void;
  }
  if (typeof obj.onJumpToPrompt === "function") {
    return obj.onJumpToPrompt as (seq: number) => void;
  }
  return undefined;
}

function jumpFnFromHooks(fiber: Fiber): ((seq: number) => void) | undefined {
  let hook = fiber.memoizedState as HookLike | undefined;
  for (let count = 0; hook && typeof hook === "object" && count < 400; count += 1) {
    const found = jumpFnFromValue(hook.memoizedState);
    if (found) return found;
    hook = hook.next;
  }
  return undefined;
}

/**
 * React Compiler stores `useMemoCache` slots on `fiber.updateQueue.memoCache`
 * (not in `memoizedState` hooks), so `useChatOutline`'s returned
 * `{ prompts, activePrompt, jumpToPrompt, reportReadingPosition }` object shows
 * up there. Every compiled component that calls `useChatOutline` has the
 * handler here even though no hook state exposes it.
 */
function jumpFnFromMemoCache(fiber: Fiber): ((seq: number) => void) | undefined {
  const visit = (candidate: Fiber | undefined): ((seq: number) => void) | undefined => {
    const queue = bag(candidate?.updateQueue);
    const cache = bag(queue.memoCache);
    const data = cache.data;
    if (!Array.isArray(data)) return undefined;
    for (let bucket = 0; bucket < data.length && bucket < 200; bucket += 1) {
      const slots = data[bucket];
      if (!Array.isArray(slots)) continue;
      for (let index = 0; index < slots.length && index < 400; index += 1) {
        const found = jumpFnFromValue(slots[index]);
        if (found) return found;
      }
    }
    return undefined;
  };
  return visit(fiber) ?? visit(fiber.alternate);
}

function jumpFnFromFiber(fiber: Fiber): ((seq: number) => void) | undefined {
  const fromProps = bag(fiber.memoizedProps).onJumpToPrompt;
  if (typeof fromProps === "function") return fromProps as (seq: number) => void;
  return jumpFnFromMemoCache(fiber) ?? jumpFnFromHooks(fiber);
}

function outlineJump(scroll: ElementLike, expectedAgentId: string): ((seq: number) => void) | undefined {
  let prev = fiberOf(scroll);
  let root = prev?.return;
  // First walk the ancestor chain directly and check React hooks (including
  // React Compiler memo-cache arrays) for `useChatOutline`'s return object:
  // `{ prompts, activePrompt, jumpToPrompt, reportReadingPosition }`. This
  // works even when `ChatOutlineRail` is not rendered (e.g. narrow window or
  // rail inset 0).
  for (let depth = 0; root && depth < 35; depth += 1, root = root.return) {
    const fromFiber = jumpFnFromFiber(root);
    if (fromFiber) {
      const owner = contextFrom(ancestorProps(root));
      if (!owner.agentId || owner.agentId === expectedAgentId) {
        return fromFiber;
      }
    }
  }
  // Fallback: scan sibling subtrees for a mounted `ChatOutlineRail` prop while
  // skipping `prev` (the large virtualized message list).
  prev = fiberOf(scroll);
  root = prev?.return;
  for (let depth = 0; root && depth < 35; depth += 1, prev = root, root = root.return) {
    const queue: Fiber[] = [];
    for (let child = root.child; child; child = child.sibling) {
      if (child !== prev) queue.push(child);
    }
    for (let index = 0; index < queue.length && index < 600; index += 1) {
      const node = queue[index];
      if (!node) continue;
      const fromNode = jumpFnFromFiber(node);
      if (fromNode) {
        const owner = contextFrom(ancestorProps(node));
        if (!owner.agentId || owner.agentId === expectedAgentId) {
          return fromNode;
        }
      }
      for (let child = node.child; child; child = child.sibling) {
        if (child !== prev) queue.push(child);
      }
    }
  }
  return undefined;
}

function visibleScrolls(): ElementLike[] {
  const result: ElementLike[] = [];
  const nodes = document.querySelectorAll('[data-testid="agent-chat-scroll"]');
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node && node.getClientRects().length > 0 && node.getBoundingClientRect().width > 0) {
      result.push(node);
    }
  }
  return result;
}

function visibleRow(element: ElementLike | null): boolean {
  return Boolean(element && element.getBoundingClientRect().height > 0);
}

function liveSeqFromItems(items: unknown, wanted: Set<string>): number | undefined {
  if (!Array.isArray(items)) return undefined;
  for (let index = 0; index < items.length; index += 1) {
    const item = bag(items[index]);
    const id = text(item.id) ?? "";
    const sourceId = text(bag(item.source).id) ?? "";
    if (!wanted.has(id) && !wanted.has(sourceId)) continue;
    const seq = bag(item.timelineCursor).seq;
    if (typeof seq === "number" && Number.isFinite(seq)) return seq;
  }
  return undefined;
}

/**
 * Paseo sets `timelineCursor.seq` to the row's `seqEnd` (while `anchorSeq` is
 * `seqStart`), and a saved todo's `seqStart`/`seqEnd` can lag behind the final
 * `seqEnd` (especially for tool calls). Reading the loaded item's live
 * `timelineCursor.seq` lets `jumpToPrompt` match and scroll/expand it exactly.
 */
function findLoadedSeq(scroll: ElementLike, ids: readonly string[]): number | undefined {
  if (ids.length === 0) return undefined;
  const wanted = new Set(ids);
  const sampleRow = scroll.querySelector("[data-history-row-id]");
  if (sampleRow) {
    let fiber = fiberOf(sampleRow);
    for (let depth = 0; fiber && depth < 10; depth += 1, fiber = fiber.return) {
      const seq = liveSeqFromItems(bag(fiber.memoizedProps).items, wanted);
      if (seq !== undefined) return seq;
    }
  }
  let fiber = fiberOf(scroll);
  for (let depth = 0; fiber && depth < 25; depth += 1, fiber = fiber.return) {
    const props = bag(fiber.memoizedProps);
    const seq =
      liveSeqFromItems(props.head, wanted) ??
      liveSeqFromItems(props.tail, wanted) ??
      liveSeqFromItems(props.items, wanted);
    if (seq !== undefined) return seq;
  }
  return undefined;
}

function findRow(scroll: ElementLike, ids: readonly string[]): ElementLike | null {
  if (ids.length === 0) return null;
  const rows = scroll.querySelectorAll("[data-history-row-id][data-message-id]");
  const wanted = new Set(ids);
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row) continue;
    const id = row.getAttribute("data-message-id");
    if (id && wanted.has(id) && visibleRow(row)) return row;
  }
  return null;
}

export type RevealMomentOptions = {
  ids: readonly string[];
  agentId: string;
  role?: "user" | "assistant" | "tool" | "other";
  turnId?: string;
  seq?: number;
  promptSeq?: number;
  backgroundColor: string;
  borderColor: string;
};

function toolCallBody(row: ElementLike): ElementLike | null {
  const badge = row.querySelector('[data-testid="tool-call-badge"]');
  const button = badge?.querySelector("button");
  const header = button?.parentElement;
  const body = header?.nextElementSibling ?? null;
  return body && body.getBoundingClientRect().height > 16 ? body : null;
}

function expandToolCall(row: ElementLike): boolean {
  const badge = row.querySelector('[data-testid="tool-call-badge"]');
  const button = badge?.querySelector("button");
  if (!badge || !button || toolCallBody(row)) return false;
  try {
    button.click();
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks the visible message box inside Paseo's virtualized history row.
 * The row wrapper carries the virtualizer's bottom gap, and the assistant
 * message wrapper has top padding, so outlining the row draws the highlight
 * above/outside the actual chatbox. For user messages the rounded chat bubble
 * is the first child of the column that also holds the trailing time/actions;
 * for assistant messages the inner content wrapper tightly bounds the reply.
 * Tool calls are process rows: once expanded, highlight their terminal/text
 * body instead of the collapsed Shell header.
 */
function messageHighlightTarget(row: ElementLike): ElementLike {
  if (row.querySelector('[data-testid="tool-call-badge"]')) {
    return toolCallBody(row) ?? row.firstElementChild ?? row;
  }
  const userMessage = row.querySelector('[data-testid="user-message"]');
  if (userMessage) {
    const trailing = userMessage.querySelector('[data-testid="user-message-trailing-row"]');
    const bubble = trailing?.parentElement?.firstElementChild ?? null;
    return bubble ?? userMessage;
  }
  const assistantMessage = row.querySelector('[data-testid="assistant-message"]');
  if (assistantMessage) return assistantMessage.firstElementChild ?? assistantMessage;
  return row.firstElementChild ?? row;
}

function highlightRow(win: WindowLike, row: ElementLike, options: RevealMomentOptions) {
  const target = messageHighlightTarget(row);
  const previous = {
    transition: target.style.transition,
    outline: target.style.outline,
    outlineOffset: target.style.outlineOffset,
  };
  const fadeMs = 500;
  // Keep a comfortable gap between the message box and the ring so the outline
  // never crowds the text. `outline` + `outline-offset` draws the ring outside
  // the box without shifting layout and follows its border radius. No fill,
  // glow, or shadow is added so the highlight stays crisp and native to Paseo.
  target.style.transition = "none";
  target.style.outline = `2px solid ${options.borderColor}`;
  target.style.outlineOffset = "5px";
  // Commit the visible ring before arming the color transition so the fade-out
  // reliably starts from full color.
  target.getBoundingClientRect();
  win.setTimeout(() => {
    // Fade `outline-color` to transparent while keeping the same ring geometry
    // so the outline dissolves smoothly instead of vanishing in one frame.
    target.style.transition = `outline-color ${fadeMs}ms ease-out`;
    target.style.outline = "2px solid transparent";
    win.setTimeout(() => {
      target.style.transition = "none";
      target.style.outline = previous.outline;
      target.style.outlineOffset = previous.outlineOffset;
      target.getBoundingClientRect();
      target.style.transition = previous.transition;
    }, fadeMs + 50);
  }, 1800);
}

function expandToolGroups(scroll: ElementLike, options: RevealMomentOptions): boolean {
  const summaries = scroll.querySelectorAll('[data-testid="turn-summary"]');
  let acted = false;
  for (let index = 0; index < summaries.length; index += 1) {
    const summary = summaries[index];
    if (!summary || summary.getClientRects().length === 0) continue;
    const propsList = ancestorProps(fiberOf(summary));
    const holder = propsList
      .map((props) => bag(props.turn ?? props.item))
      .find(
        (candidate) =>
          typeof candidate.hostId === "string" &&
          typeof candidate.expanded === "boolean" &&
          (options.turnId
            ? candidate.turnId === options.turnId ||
              (typeof candidate.timelineCursor === "object" &&
                candidate.timelineCursor !== null &&
                typeof bag(candidate.timelineCursor).seq === "number" &&
                options.seq !== undefined &&
                (bag(candidate.timelineCursor).seq as number) <= options.seq)
            : true),
      );
    if (!holder || holder.expanded !== false) continue;
    const hostId = holder.hostId as string;
    const toggle = propsList.find((props) => typeof props.onExpandedChange === "function")
      ?.onExpandedChange as ((hostId: string, expanded: boolean) => void) | undefined;
    try {
      if (toggle) toggle(hostId, true);
      else summary.click();
      acted = true;
    } catch {
      try {
        summary.click();
        acted = true;
      } catch {
        // Retried against fresh DOM nodes on the next pass.
      }
    }
  }
  return acted;
}

function triggerOutlineJump(scroll: ElementLike, seq: number | undefined, promptSeq: number | undefined): boolean {
  const target = seq ?? promptSeq;
  const expectedAgent = contextOf(scroll).agentId ?? "";
  const jump = outlineJump(scroll, expectedAgent);
  if (jump && target !== undefined) {
    try {
      // Load the history window around the bookmarked seq itself. A prompt
      // tick can be far away when a single turn contains many steps.
      jump(target);
      return true;
    } catch {
      // Fall through to the visible outline tick below.
    }
  }
  if (promptSeq !== undefined) {
    const tick = document.querySelector(`[data-testid="chat-outline-tick-${promptSeq}"]`);
    if (tick && tick.getClientRects().length > 0) {
      tick.click();
      return true;
    }
  }
  return false;
}

const wait = (win: WindowLike, ms: number) =>
  new Promise<void>((resolve) => {
    win.setTimeout(resolve, ms);
  });

/**
 * Scrolls to a bookmarked chat moment and briefly highlights it. Paseo's web
 * chat is virtualized, so a row outside the loaded window is requested from
 * the host's own outline jump first. Off the web this is a no-op; opening the
 * chat is the fallback.
 */
export async function revealMoment(options: RevealMomentOptions): Promise<boolean> {
  if (Platform.OS !== "web" || options.ids.length === 0) return false;
  const deadline = Date.now() + 15000;
  let nextOutline = 0;
  let nextExpand = 0;
  let jumpAttempts = 0;
  let lastJumpedSeq: number | undefined;

  while (Date.now() < deadline) {
    const scrolls = visibleScrolls();
    const matching = scrolls.filter((scroll) => contextOf(scroll).agentId === options.agentId);
    // Avoid jumping or expanding a different chat's scroll container while Paseo
    // is still transitioning to options.agentId.
    const scroll =
      matching[0] ?? scrolls.find((candidate) => !contextOf(candidate).agentId) ?? null;
    if (scroll) {
      let row = findRow(scroll, options.ids);
      if (!row && options.role === "tool" && Date.now() >= nextExpand) {
        expandToolGroups(scroll, options);
        nextExpand = Date.now() + 600;
        row = findRow(scroll, options.ids);
      }
      const liveSeq = !row ? findLoadedSeq(scroll, options.ids) : undefined;
      // As soon as Paseo has loaded the target row with its real live
      // `timelineCursor.seq` (which may be `seqEnd` rather than `seqStart`),
      // jump straight to that exact seq even if an earlier jump is cooling down.
      const discoveredLiveSeq = liveSeq !== undefined && liveSeq !== lastJumpedSeq;
      if (!row && (discoveredLiveSeq || Date.now() >= nextOutline)) {
        const targetSeq =
          liveSeq ??
          (jumpAttempts >= 2 && options.promptSeq !== undefined ? options.promptSeq : options.seq);
        if (triggerOutlineJump(scroll, targetSeq, options.promptSeq)) {
          lastJumpedSeq = targetSeq;
          jumpAttempts += 1;
          nextOutline = Date.now() + (jumpAttempts === 1 ? 3500 : 4000);
        } else {
          nextOutline = Date.now() + 300;
        }
        row = findRow(scroll, options.ids);
      }
      if (row) {
        if (options.role === "tool" && expandToolCall(row)) {
          const expandDeadline = Date.now() + 500;
          while (Date.now() < expandDeadline) {
            await wait(window, 60);
            const updated = findRow(scroll, options.ids);
            if (updated) row = updated;
            if (toolCallBody(row)) break;
          }
        }
        // Bring the highlighted message to the top of the chat viewport so the
        // bookmarked moment is the first thing you read.
        row.scrollIntoView({ block: "start", behavior: "auto" });
        highlightRow(window, row, options);
        return true;
      }
    }
    await wait(window, 120);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Explorer tab interaction + right-click "Always on Top" menu item
// ---------------------------------------------------------------------------

type MenuNode = ElementLike & {
  cloneNode(deep?: boolean): MenuNode;
  insertBefore(node: MenuNode, reference: MenuNode | null): MenuNode;
  innerHTML: string;
  parentElement: MenuNode | null;
  querySelector(selector: string): MenuNode | null;
  querySelectorAll(selector: string): ArrayLike<MenuNode>;
  children: ArrayLike<MenuNode>;
  click(): void;
  focus(): void;
};

function isEnabledMenuItem(node: MenuNode | null): node is MenuNode {
  if (!node) return false;
  return (
    node.getAttribute("data-menu-disabled") !== "true" &&
    node.getAttribute("aria-disabled") !== "true"
  );
}

function computedBackground(node: ElementLike): string {
  const getStyle = (
    window as unknown as {
      getComputedStyle?: (element: ElementLike) => { backgroundColor?: string } | null;
    }
  ).getComputedStyle;
  if (typeof getStyle !== "function") return "";
  try {
    return getStyle.call(window, node)?.backgroundColor ?? "";
  } catch {
    return "";
  }
}

function isVisibleBackground(color: string): boolean {
  const value = color.trim().toLowerCase();
  if (!value || value === "transparent") return false;
  if (value === "rgba(0, 0, 0, 0)" || value === "rgba(0,0,0,0)") return false;
  return true;
}

let lastExplorerTabClickAt = 0;

/** True when the user manually clicked an Explorer sidebar tab very recently. */
export function explorerTabClickedRecently(withinMs: number): boolean {
  return Date.now() - lastExplorerTabClickAt <= withinMs;
}

function explorerTabButton(target: ElementLike | null): ElementLike | null {
  if (!target || typeof target.closest !== "function") return null;
  const button = target.closest('button[data-testid^="workspace-tab-"]');
  if (!button) return null;
  if (!button.closest('[data-testid="workspace-explorer-sidebar"]')) return null;
  return button;
}

function isMagicTodoTabButton(button: ElementLike): boolean {
  const label = (button.getAttribute("aria-label") ?? "").trim();
  const testid = button.getAttribute("data-testid") ?? "";
  return label === "Magic To-Do List" || testid.includes("_chat-todos_");
}

function closeVisibleMenu(): void {
  const backdrops = document.querySelectorAll('button[aria-label="Menu backdrop"]');
  for (let index = 0; index < backdrops.length; index += 1) {
    const backdrop = backdrops[index] as unknown as MenuNode | null;
    if (!backdrop) continue;
    const rect = backdrop.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      backdrop.click();
      return;
    }
  }
}

function injectAlwaysOnTopMenuItem(
  isEnabled: () => boolean,
  onToggle: () => void,
): boolean {
  const surfaces = document.querySelectorAll('[data-menu-surface="true"]');
  for (let index = surfaces.length - 1; index >= 0; index -= 1) {
    const surface = surfaces[index] as unknown as MenuNode | null;
    if (!surface) continue;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const testid = surface.getAttribute("data-testid") ?? "";
    if (!testid.startsWith("workspace-tab-context-")) continue;
    if (surface.querySelector("[data-chat-todos-always-on-top]")) return true;
    const items = surface.querySelectorAll('[role="menuitem"]');
    if (items.length === 0) continue;
    const first = items[0] as unknown as MenuNode | null;
    if (!first) continue;

    // Never clone the first item as a style template: "Close to the left" can
    // be disabled (when Todo is the leftmost tab) or focused, which made the
    // injected row look greyed out. Clone an enabled, plain native item such
    // as "Close" instead, then reproduce Paseo's hover/focus highlight.
    let source: MenuNode | null = null;
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const candidate = items[itemIndex] as unknown as MenuNode | null;
      if (isEnabledMenuItem(candidate)) {
        source = candidate;
        break;
      }
    }
    if (!source) continue;

    const clone = source.cloneNode(true);
    clone.setAttribute("data-chat-todos-always-on-top", "true");
    clone.setAttribute("data-testid", "workspace-tab-context-magic-todo-always-on-top");
    clone.setAttribute("data-menu-disabled", "false");
    clone.removeAttribute("aria-disabled");
    // Delay keyboard-menu participation until native initial focus has landed,
    // so we can read Paseo's real focused-row highlight color for this theme.
    clone.setAttribute("data-menu-item", "false");
    clone.style.backgroundColor = "transparent";

    const descendants = clone.querySelectorAll("*");
    for (let childIndex = 0; childIndex < descendants.length; childIndex += 1) {
      const node = descendants[childIndex] as unknown as MenuNode | null;
      if (
        node &&
        node.children.length === 0 &&
        (node.textContent ?? "").trim().length > 0
      ) {
        node.textContent = isEnabled() ? "Always on Top ✓" : "Always on Top";
        break;
      }
    }
    const svg = clone.querySelector("svg");
    if (svg) {
      svg.setAttribute("class", "lucide lucide-pin");
      svg.innerHTML =
        '<path fill="none" d="M12 17v5"/>' +
        '<path fill="none" d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>';
    }

    let hoverColor = "";
    let pointerInside = false;
    let focused = false;
    const syncHighlight = () => {
      clone.style.backgroundColor =
        (pointerInside || focused) && hoverColor ? hoverColor : "transparent";
    };
    clone.addEventListener("pointerenter", () => {
      pointerInside = true;
      syncHighlight();
    });
    clone.addEventListener("pointerleave", () => {
      pointerInside = false;
      syncHighlight();
    });
    clone.addEventListener("focus", () => {
      focused = true;
      syncHighlight();
    });
    clone.addEventListener("blur", () => {
      focused = false;
      syncHighlight();
    });
    clone.addEventListener("click", (event) => {
      event.stopPropagation();
      onToggle();
      closeVisibleMenu();
    });

    const list = first.parentElement;
    if (list) list.insertBefore(clone, first);
    else surface.insertBefore(clone, first);

    const schedule = (callback: () => void) => {
      const raf = window.requestAnimationFrame;
      if (typeof raf === "function") raf.call(window, callback);
      else window.setTimeout(callback, 16);
    };
    let tries = 0;
    const finalize = () => {
      if (clone.isConnected === false) return;
      const active = document.activeElement;
      const activeIsSibling =
        active !== null &&
        active !== clone &&
        active.getAttribute("role") === "menuitem" &&
        surface.contains(active) &&
        isEnabledMenuItem(active as MenuNode);
      if (activeIsSibling && active) {
        const bg = computedBackground(active);
        if (isVisibleBackground(bg)) hoverColor = bg;
      }
      if (!hoverColor && tries < 4) {
        tries += 1;
        schedule(finalize);
        return;
      }
      if (!hoverColor) {
        for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
          const candidate = items[itemIndex] as unknown as MenuNode | null;
          if (!isEnabledMenuItem(candidate) || candidate === clone) continue;
          const bg = computedBackground(candidate);
          if (isVisibleBackground(bg)) {
            hoverColor = bg;
            break;
          }
        }
      }
      clone.setAttribute("data-menu-item", "true");
      syncHighlight();
      // Match Paseo's initial keyboard focus on the first enabled menu item.
      if (activeIsSibling && document.activeElement !== clone) {
        try {
          clone.focus();
        } catch {
          /* focus is best-effort */
        }
      }
    };
    schedule(finalize);
    return true;
  }
  return false;
}

/**
 * Web/desktop hook: tracks manual Explorer tab clicks (to let a clicked tab
 * peek briefly before Todo returns) and appends "Always on Top" to the native
 * right-click menu of the Magic To-Do List Explorer tab.
 */
export function installAlwaysOnTopTabMenu(options: {
  isEnabled: () => boolean;
  onToggle: () => void;
}): () => void {
  if (Platform.OS !== "web") return () => {};
  const onClick = (event: EventLike) => {
    if (explorerTabButton(event.target)) lastExplorerTabClickAt = Date.now();
  };
  const onContextMenu = (event: EventLike) => {
    const button = explorerTabButton(event.target);
    if (!button || !isMagicTodoTabButton(button)) return;
    let attempts = 0;
    const tryInject = () => {
      attempts += 1;
      if (injectAlwaysOnTopMenuItem(options.isEnabled, options.onToggle)) return;
      if (attempts < 10) window.setTimeout(tryInject, 20);
    };
    window.setTimeout(tryInject, 0);
  };
  document.addEventListener("click", onClick, true);
  document.addEventListener("contextmenu", onContextMenu, true);
  return () => {
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("contextmenu", onContextMenu, true);
  };
}
