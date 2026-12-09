/**
 * DM 接收方向（dm-read）：悬停对方消息出现「译」按钮，点击展开译文浮层。
 *
 * 架构约束（实测 2026-12-08）：消息行位于 xchatEmbedRoute 的 open shadow root 内，
 * 文档级 CSS 穿不透 shadow boundary，因此按钮样式以 <style> 注入该 shadow root；
 * 译文浮层挂在 document.body 上（fixed 定位），沿用 content.css 命名约定。
 * 本模块只读消息文本，绝不注入任何发送行为。
 */
import {
  DM_BUBBLE_CLASS,
  DM_ROW_ANCHOR_ATTR,
  DM_SEL,
  XCHAT_HOST_SEL,
  dmMessageTextOf,
  dmRowCacheKey,
  dmRowDirection,
  isTranslatableIncoming,
  shouldFetchTranslation,
  type ElementLike,
} from './shared/shadow';
import { hasTranslatableText, stripZeroWidthForWrite } from './shared/prompt';
import type { SceneKind, TranslatePortEvent, TranslatePortRequest } from './shared/types';

/** 注入 DM shadow root 的完整样式（发稿条 + 预览浮层 + 接收「译」按钮，shadow boundary 内无法使用 content.css）。 */
const DM_CSS = `
.xtr-bar {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-right: 8px;
  flex-shrink: 0;
  position: relative;
  z-index: 20;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", Roboto, Helvetica, Arial, sans-serif;
}
.xtr-bar--dm {
  display: flex;
  margin: 0 0 6px 2px;
}
.xtr-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border-radius: 9999px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.2;
  padding: 5px 11px;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  transition: background-color 140ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 140ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 100ms cubic-bezier(0.22, 1, 0.36, 1);
}
.xtr-btn:active {
  transform: translateY(0.5px);
}
.xtr-btn--primary {
  border: 1px solid rgba(56, 189, 248, 0.42);
  background: rgba(29, 155, 240, 0.13);
  color: #1d9bf0;
}
.xtr-btn--primary:hover {
  background: rgba(29, 155, 240, 0.22);
  border-color: rgba(56, 189, 248, 0.65);
}
.xtr-btn--primary[data-loading="true"] {
  border-color: rgba(56, 189, 248, 0.52);
  background: rgba(15, 20, 26, 0.72);
  color: #38bdf8;
}
.xtr-btn--primary[data-loading="true"]::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #38bdf8;
  box-shadow: 0 0 6px #38bdf8;
  animation: xtr-pulse 1.1s ease-in-out infinite;
}
@keyframes xtr-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.4;
    transform: scale(0.8);
  }
}
.xtr-btn--secondary {
  border: 1px solid rgba(128, 138, 150, 0.35);
  background: rgba(128, 138, 150, 0.12);
  color: currentColor;
}
.xtr-btn--secondary:hover {
  background: rgba(128, 138, 150, 0.22);
}
.xtr-btn--ghost {
  border: 1px solid rgba(56, 189, 248, 0.35);
  background: transparent;
  color: #1d9bf0;
}
.xtr-btn--ghost:hover {
  background: rgba(29, 155, 240, 0.12);
}
.xtr-restore-wrap {
  position: relative;
  display: inline-flex;
}
.xtr-preview-pop {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  width: max-content;
  max-width: 280px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(12, 14, 18, 0.96);
  color: #eef1f5;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 10px 26px rgba(0, 0, 0, 0.45);
  font-size: 12px;
  line-height: 1.45;
  pointer-events: none;
  opacity: 0;
  transform: translateY(4px);
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
  z-index: 2147483646;
}
.xtr-restore-wrap:hover .xtr-preview-pop,
.xtr-restore-wrap:focus-within .xtr-preview-pop {
  opacity: 1;
  transform: translateY(0);
}
.xtr-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 4px;
  font-size: 11px;
  font-weight: 600;
  color: #8b95a4;
}
.xtr-preview-kbd {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 3px;
  background: #1a1e26;
  color: #eef1f5;
  border: 1px solid rgba(255, 255, 255, 0.14);
}
.xtr-preview-body {
  word-break: break-word;
  white-space: pre-wrap;
}
.xtr-dm-btn {
  appearance: none;
  position: absolute;
  top: 50%;
  left: calc(100% + 8px);
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 9999px;
  border: 1px solid rgba(29, 155, 240, 0.58);
  background: rgba(29, 155, 240, 0.22);
  color: #1d9bf0;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  padding: 0;
  opacity: 0;
  pointer-events: none;
  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1),
    left 120ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 140ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
  z-index: 20;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", Roboto, Helvetica, Arial, sans-serif;
}
.xtr-dm-btn--edge {
  left: auto;
  right: 12px;
}
.xtr-dm-btn--visible {
  opacity: 1;
  pointer-events: auto;
}
.xtr-dm-btn:hover {
  background: rgba(29, 155, 240, 0.28);
  border-color: rgba(56, 189, 248, 0.72);
}
.xtr-dm-btn[data-loading="true"]::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #38bdf8;
  box-shadow: 0 0 6px #38bdf8;
}
@media (prefers-reduced-motion: reduce) {
  .xtr-btn,
  .xtr-preview-pop,
  .xtr-dm-btn,
  .xtr-btn--primary[data-loading="true"]::before {
    animation: none !important;
    transition-duration: 0.01ms !important;
  }
}
`;

const STYLE_ID = 'xtr-dm-style';

interface DmOverlayState {
  row: HTMLElement;
  cacheKey: string | null;
  port: chrome.runtime.Port | null;
  requestId: string | null;
  streaming: boolean;
}

let seq = 0;
let overlay: HTMLElement | null = null;
let overlayState: DmOverlayState | null = null;
let closeTimer: number | null = null;
const translationCache = new Map<string, string>();
const styledRoots = new WeakSet<ShadowRoot>();
const observedScrollers = new WeakSet<Element>();
const rowSyncers = new WeakMap<HTMLElement, () => void>();

function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now()}_${seq}`;
}

/** 向 shadow root 注入 SayOnX 样式（幂等，供 DM 发稿条与接收「译」按钮共用）。 */
export function ensureShadowStyle(root: ShadowRoot): void {
  if (styledRoots.has(root) || root.getElementById(STYLE_ID)) {
    styledRoots.add(root);
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = DM_CSS;
  root.appendChild(style);
  styledRoots.add(root);
}

/** 消息文本元素向上找带 justify-* 方向标记的行。 */
function rowOfMessageText(textEl: Element): HTMLElement | null {
  const rowByAttr = textEl.closest instanceof Function ? textEl.closest<HTMLElement>(DM_SEL.messageRow) : null;
  if (rowByAttr) {
    return rowByAttr;
  }
  const scroller = textEl.closest instanceof Function ? textEl.closest(DM_SEL.messageScroller) : null;
  let cur: Element | null = textEl;
  while (cur && (!scroller || cur !== scroller)) {
    if (cur.classList.contains('justify-start') || cur.classList.contains('justify-end')) {
      return cur as HTMLElement;
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * 消息扫描上下文定位。
 *
 * 两套 X Chat 结构（灰度放量，2026-12-09 实测）：
 * - 老结构：整个 DM 应用挂在 `[data-testid="xchatEmbedRoute"]` 的 open shadow root 内
 *   （Windows 实测）；scroller 在该 shadow root 内查找。
 * - 灰度变体：页面无任何 xchat testid 宿主，DM 直接渲染在文档流附近，但消息区
 *   仍可能包在一个无标记的 open shadow root 里（Mac 实测，宿主为普通 div）；
 *   scroller 需深搜（document + 递归 open shadow root），再由 scroller 反查所属根。
 * 两套结构的消息行标记（data-dm-message-row / justify-start / message-text-*）完全一致。
 */
export interface DmScanContext {
  /** 消息行查询根：老结构为 xchat shadow root，变体为 scroller 所在 shadow root 或 document。 */
  root: Document | ShadowRoot;
  scroller: HTMLElement;
}

function resolveScanContext(): DmScanContext | null {
  const host = document.querySelector<HTMLElement>(XCHAT_HOST_SEL);
  const hostRoot = host?.shadowRoot ?? null;
  if (hostRoot) {
    const scroller = hostRoot.querySelector<HTMLElement>(DM_SEL.messageScroller);
    // 老结构：scroller 未就绪时等待下次扫描，不回退（避免误入半渲染状态）
    return scroller ? { root: hostRoot, scroller } : null;
  }

  // 灰度变体：深搜 scroller（document 直接命中或任意 open shadow root 内）
  const scroller = findScrollerDeep();
  if (!scroller) {
    return null;
  }
  const node = scroller.getRootNode();
  const root = node instanceof ShadowRoot ? node : document;
  return { root, scroller };
}

/** 深搜 dm-message-scroller：主文档优先，再递归所有 open shadow root。 */
function findScrollerDeep(): HTMLElement | null {
  const direct = document.querySelector<HTMLElement>(DM_SEL.messageScroller);
  if (direct) {
    return direct;
  }
  const walk = (el: Element): HTMLElement | null => {
    if (el.shadowRoot) {
      const found = el.shadowRoot.querySelector<HTMLElement>(DM_SEL.messageScroller);
      if (found) {
        return found;
      }
      for (const child of el.shadowRoot.children) {
        const r = walk(child);
        if (r) {
          return r;
        }
      }
    }
    for (const child of el.children) {
      const r = walk(child);
      if (r) {
        return r;
      }
    }
    return null;
  };
  return document.body ? walk(document.body) : null;
}

/** 收集 shadow root 内所有可翻译的对方消息行。 */
function collectTheirRows(root: Document | ShadowRoot): HTMLElement[] {
  const rows: HTMLElement[] = [];
  const rowCandidates = Array.from(root.querySelectorAll<HTMLElement>(DM_SEL.messageRow));
  // 灰度变体下 scroller 所在 shadow root 可能不含全部行（行可能挂在 document 层），两处都收
  if (root === document) {
    for (const scrollerRow of document.querySelectorAll<HTMLElement>(DM_SEL.messageRow)) {
      if (!rowCandidates.includes(scrollerRow)) {
        rowCandidates.push(scrollerRow);
      }
    }
  }
  if (rowCandidates.length > 0) {
    for (const row of rowCandidates) {
      if (row.hasAttribute(DM_ROW_ANCHOR_ATTR)) {
        continue;
      }
      if (dmRowDirection(row as ElementLike) !== 'theirs') {
        continue;
      }
      if (!isTranslatableIncoming(dmMessageTextOf(row as ElementLike))) {
        continue;
      }
      rows.push(row);
    }
    return rows;
  }

  for (const textEl of root.querySelectorAll(`${DM_SEL.messageTextContainer}, [class*="message-text-"]`)) {
    const row = rowOfMessageText(textEl);
    if (!row || row.hasAttribute(DM_ROW_ANCHOR_ATTR) || rows.includes(row)) {
      continue;
    }
    if (dmRowDirection(row as ElementLike) !== 'theirs') {
      continue;
    }
    if (!isTranslatableIncoming(dmMessageTextOf(row as ElementLike))) {
      continue;
    }
    rows.push(row);
  }
  if (root === document) {
    for (const textEl of document.querySelectorAll(`${DM_SEL.messageTextContainer}, [class*="message-text-"]`)) {
      const row = rowOfMessageText(textEl);
      if (!row || row.hasAttribute(DM_ROW_ANCHOR_ATTR) || rows.includes(row)) {
        continue;
      }
      if (dmRowDirection(row as ElementLike) !== 'theirs') {
        continue;
      }
      if (!isTranslatableIncoming(dmMessageTextOf(row as ElementLike))) {
        continue;
      }
      rows.push(row);
    }
  }
  return rows;
}

function hideButton(row: HTMLElement): void {
  const btn = row.querySelector<HTMLElement>('.xtr-dm-btn');
  btn?.classList.remove('xtr-dm-btn--visible');
}

function positionOverlay(row: HTMLElement): void {
  if (!overlay) {
    return;
  }
  const anchor = row.querySelector<HTMLElement>(DM_SEL.messageFocusTarget) ?? row;
  const rect = anchor.getBoundingClientRect();
  const popWidth = Math.min(360, Math.max(240, window.innerWidth - rect.left - 24));
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - popWidth - 12));
  let top = rect.bottom + 8;
  overlay.style.maxWidth = `${popWidth}px`;
  overlay.style.left = `${left}px`;
  // 先挂载拿到高度再决定上/下
  const height = overlay.offsetHeight || 120;
  if (top + height > window.innerHeight - 12) {
    top = Math.max(12, rect.top - height - 8);
  }
  overlay.style.top = `${top}px`;
}

function closeOverlay(): void {
  if (closeTimer !== null) {
    window.clearTimeout(closeTimer);
    closeTimer = null;
  }
  if (overlayState?.port) {
    if (overlayState.requestId) {
      const cancel: TranslatePortRequest = { type: 'cancel', requestId: overlayState.requestId };
      try {
        overlayState.port.postMessage(cancel);
      } catch {
        // port already gone
      }
    }
    try {
      overlayState.port.disconnect();
    } catch {
      // already disconnected
    }
  }
  overlay?.remove();
  overlay = null;
  if (overlayState) {
    hideButton(overlayState.row);
  }
  overlayState = null;
}

function renderOverlayBody(body: HTMLElement, text: string, state: 'loading' | 'streaming' | 'done'): void {
  body.textContent = text;
  body.dataset.state = state;
}

function openOverlay(row: HTMLElement): void {
  closeOverlay();

  const pop = document.createElement('div');
  pop.className = 'xtr-dm-pop';
  pop.setAttribute('data-xtr', 'dm-pop');

  const head = document.createElement('div');
  head.className = 'xtr-dm-pop-head';
  const label = document.createElement('span');
  label.textContent = '对方消息译文';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'xtr-dm-pop-close';
  closeBtn.textContent = '×';
  closeBtn.title = '关闭译文';
  closeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeOverlay();
  });
  head.append(label, closeBtn);

  const body = document.createElement('div');
  body.className = 'xtr-dm-pop-body';

  pop.append(head, body);
  document.body.appendChild(pop);
  overlay = pop;

  const cacheKey = dmRowCacheKey(row as ElementLike);
  const cached = cacheKey ? translationCache.get(cacheKey) : undefined;
  overlayState = { row, cacheKey, port: null, requestId: null, streaming: false };

  if (cached) {
    renderOverlayBody(body, cached, 'done');
    positionOverlay(row);
    return;
  }

  renderOverlayBody(body, '翻译中…', 'loading');
  positionOverlay(row);

  const sourceText = dmMessageTextOf(row as ElementLike);
  if (!isTranslatableIncoming(sourceText)) {
    renderOverlayBody(body, '（该消息没有可翻译的文本）', 'done');
    return;
  }
  const text = stripZeroWidthForWrite(sourceText as string);

  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connect({ name: 'sayonx-stream' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    renderOverlayBody(body, msg.includes('Extension context invalidated') ? '扩展刚更新过，请刷新页面后再试' : `无法连接扩展后台：${msg}`, 'done');
    return;
  }

  const requestId = nextId('dmreq');
  overlayState.port = port;
  overlayState.requestId = requestId;
  overlayState.streaming = true;

  let accumulated = '';
  port.onMessage.addListener((msg: TranslatePortEvent) => {
    if (msg.requestId !== requestId || !overlayState) {
      return;
    }
    if (msg.type === 'delta') {
      accumulated = stripZeroWidthForWrite(accumulated + msg.text);
      renderOverlayBody(body, accumulated, 'streaming');
      positionOverlay(row);
      return;
    }
    if (msg.type === 'done') {
      const finalText = stripZeroWidthForWrite(msg.text);
      if (overlayState.cacheKey && finalText) {
        translationCache.set(overlayState.cacheKey, finalText);
      }
      renderOverlayBody(body, finalText, 'done');
      overlayState.streaming = false;
      overlayState.requestId = null;
      try {
        port.disconnect();
      } catch {
        // ignore
      }
      positionOverlay(row);
      return;
    }
    if (msg.type === 'error') {
      renderOverlayBody(body, msg.message || '转换失败，请稍后重试', 'done');
      overlayState.streaming = false;
      overlayState.requestId = null;
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    }
  });
  port.onDisconnect.addListener(() => {
    if (overlayState?.requestId === requestId) {
      renderOverlayBody(body, '后台连接断开，请重试', 'done');
      overlayState.streaming = false;
      overlayState.requestId = null;
    }
  });

  const req: TranslatePortRequest = {
    type: 'translate',
    requestId,
    text,
    scene: 'dm-read' satisfies SceneKind,
  };
  try {
    port.postMessage(req);
  } catch {
    renderOverlayBody(body, '发送翻译请求失败，请重试', 'done');
  }
}

/** 「译」按钮样式注入落点：shadow root 内注入 <style>，document 层复用全局 DM_CSS <style>。 */
function ensureRootStyle(root: Document | ShadowRoot): void {
  if (root instanceof ShadowRoot) {
    ensureShadowStyle(root);
    return;
  }
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = DM_CSS;
    document.head.appendChild(style);
  }
}

function attachRow(row: HTMLElement, hostRoot: Document | ShadowRoot): void {
  ensureRootStyle(hostRoot);
  row.setAttribute(DM_ROW_ANCHOR_ATTR, '1');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-xtr', 'dm-btn');
  btn.className = 'xtr-dm-btn';
  btn.textContent = '译';
  btn.title = '翻译对方消息';

  const anchorHost =
    row.querySelector<HTMLElement>(DM_SEL.messageFocusTarget) ??
    row.querySelector<HTMLElement>(`.${DM_BUBBLE_CLASS}`) ??
    row;
  if (anchorHost === row) {
    btn.classList.add('xtr-dm-btn--edge');
  }
  if (window.getComputedStyle(anchorHost).position === 'static') {
    anchorHost.style.position = 'relative';
  }
  anchorHost.appendChild(btn);

  /** 将「译」按钮避开 X 自带的悬停操作栏（♡+ / 回复 / 更多），排在其右侧。 */
  const syncBtnOffset = () => {
    if (anchorHost === row) {
      return;
    }
    const hostRect = anchorHost.getBoundingClientRect();
    if (hostRect.width <= 0) {
      return;
    }
    let maxRight = hostRect.right;
    for (const siblingBtn of row.querySelectorAll<HTMLElement>('button, [role="button"]')) {
      if (siblingBtn === btn || siblingBtn.closest('[data-xtr]')) {
        continue;
      }
      const r = siblingBtn.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.right > maxRight) {
        maxRight = r.right;
      }
    }
    if (maxRight > hostRect.right + 4) {
      btn.style.left = `${Math.ceil(maxRight - hostRect.left + 8)}px`;
    } else {
      btn.style.left = '';
    }
  };
  rowSyncers.set(row, syncBtnOffset);

  let offsetTimer: number | null = null;
  const show = () => {
    if (!overlayState || overlayState.row !== row) {
      btn.classList.add('xtr-dm-btn--visible');
    }
    syncBtnOffset();
    if (offsetTimer !== null) {
      window.clearTimeout(offsetTimer);
    }
    offsetTimer = window.setTimeout(() => {
      offsetTimer = null;
      syncBtnOffset();
    }, 35);
  };
  const hide = () => {
    if (offsetTimer !== null) {
      window.clearTimeout(offsetTimer);
      offsetTimer = null;
    }
    if (!overlayState || overlayState.row !== row) {
      btn.classList.remove('xtr-dm-btn--visible');
    }
  };

  row.addEventListener('mouseenter', show);
  row.addEventListener('mouseleave', hide);
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (overlayState?.row === row) {
      closeOverlay();
      return;
    }
    btn.classList.add('xtr-dm-btn--visible');
    openOverlay(row);
  });
}

function isXtrNode(node: Node): boolean {
  return node instanceof Element && (node.matches('[data-xtr], .xtr-dm-btn') || Boolean(node.closest('[data-xtr]')));
}

function hasMessageRowMutation(mutations: MutationRecord[]): boolean {
  for (const m of mutations) {
    if (m.target instanceof Element && m.target.closest('[data-xtr], .xtr-dm-btn')) {
      continue;
    }
    for (const node of m.addedNodes) {
      if (isXtrNode(node)) {
        continue;
      }
      if (node instanceof Element && (node.matches(DM_SEL.messageRow) || node.querySelector(DM_SEL.messageRow))) {
        return true;
      }
    }
    for (const node of m.removedNodes) {
      if (isXtrNode(node)) {
        continue;
      }
      if (node instanceof Element && (node.matches(DM_SEL.messageRow) || node.querySelector(DM_SEL.messageRow))) {
        return true;
      }
    }
  }
  return false;
}

function hasNonXtrMutation(mutations: MutationRecord[]): boolean {
  for (const m of mutations) {
    if (m.target instanceof Element && m.target.closest('[data-xtr], .xtr-dm-btn')) {
      continue;
    }
    for (const node of m.addedNodes) {
      if (node.nodeType === Node.ELEMENT_NODE && !isXtrNode(node)) {
        return true;
      }
    }
    for (const node of m.removedNodes) {
      if (node.nodeType === Node.ELEMENT_NODE && !isXtrNode(node)) {
        return true;
      }
    }
  }
  return false;
}

/** 扫描当前打开会话的对方消息并挂「译」按钮；维护浮层生命周期。 */
export function scanDmRows(): void {
  // 浮层锚点行已离开文档（切换会话/虚拟滚动回收）→ 立即关闭不留孤儿 DOM
  if (overlayState && !overlayState.row.isConnected) {
    closeOverlay();
  }

  const ctx = resolveScanContext();
  if (!ctx) {
    return;
  }
  const { root, scroller } = ctx;

  // 会话切换：scroller 节点被替换时关闭旧浮层
  if (overlayState && !overlayState.row.closest(DM_SEL.messageScroller)) {
    closeOverlay();
  }

  if (!observedScrollers.has(scroller)) {
    observedScrollers.add(scroller);
    // 聊天滚动 → 收起浮层；新消息行到达/移出 → 收起浮层（忽略悬停工具条与 SayOnX 自身节点）
    scroller.addEventListener(
      'scroll',
      () => {
        if (overlayState) {
          closeOverlay();
        }
      },
      { passive: true },
    );
    const mo = new MutationObserver((mutations) => {
      if (overlayState && !overlayState.streaming && hasMessageRowMutation(mutations)) {
        closeOverlay();
      }
      const touchedRows = new Set<HTMLElement>();
      for (const m of mutations) {
        const el = m.target instanceof Element ? m.target : null;
        if (!el || el.closest('[data-xtr], .xtr-dm-btn')) {
          continue;
        }
        const row = el.closest<HTMLElement>(`[${DM_ROW_ANCHOR_ATTR}]`);
        if (row) {
          touchedRows.add(row);
        }
      }
      for (const row of touchedRows) {
        if (row.querySelector('.xtr-dm-btn--visible')) {
          rowSyncers.get(row)?.();
        }
      }
      if (hasNonXtrMutation(mutations)) {
        scheduleScanDmRows();
      }
    });
    mo.observe(scroller, { childList: true, subtree: true });
  }

  for (const row of collectTheirRows(root)) {
    attachRow(row, root);
  }
}

let scanTimer: number | null = null;function scheduleScanDmRows(): void {
  if (scanTimer !== null) {
    return;
  }
  scanTimer = window.setTimeout(() => {
    scanTimer = null;
    scanDmRows();
  }, 80);
}

export function scheduleDmScan(): void {
  scheduleScanDmRows();
}
