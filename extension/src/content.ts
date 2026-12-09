import {
  cleanReplyContextLines,
  estimateXPostLength,
  hasTranslatableText,
  isLikelyChinesePost,
  normalizeForCompare,
  stripZeroWidthForWrite,
} from './shared/prompt';
import { loadSettings } from './shared/storage';
import { DM_SEL, XCHAT_HOST_SEL } from './shared/shadow';
import { ensureShadowStyle, scheduleDmScan } from './dm-reader';
import type {
  BridgeAckDetail,
  BridgeWriteDetail,
  BridgeWriteMode,
  SceneKind,
  TranslatePortEvent,
  TranslatePortRequest,
} from './shared/types';

document.documentElement.dataset.xtrContent = '1';

const EDITOR_SEL =
  'form textarea, [role="textbox"][contenteditable="true"], [role="textbox"][contenteditable="plaintext-only"], [data-testid^="tweetTextarea_"][contenteditable="true"], [data-testid^="tweetTextarea_"] [contenteditable="true"]';
const LEGACY_SEND_SEL = '[data-testid="tweetButton"],[data-testid="tweetButtonInline"]';
const SUBMIT_LABEL_RE = /^(发帖|发布|全部发帖|回复|回覆|發帖|發佈|全部發帖|post|post all|reply)$/i;
const REPLY_LABEL_RE = /^(回复|回覆|reply)$/i;

// —— DM（X Chat Shadow DOM）——
// 发送能力识别：textarea 存在即可（实测发送按钮在 textarea 为空时不在 DOM）。
const DM_EDITOR_SEL = `${DM_SEL.composerForm} textarea`;

/** 深度收集 open shadow root：document 起递归收集所有 shadowRoot。 */
function collectShadowRoots(): ShadowRoot[] {
  const roots: ShadowRoot[] = [];
  const walk = (el: Element): void => {
    if (el.shadowRoot) {
      roots.push(el.shadowRoot);
    }
    for (const child of el.children) {
      walk(child);
    }
  };
  if (document.body) {
    walk(document.body);
  }
  return roots;
}

/** 深度 querySelectorAll：主文档 + 全部 open shadow root。 */
function querySelectorAllDeep<T extends Element = Element>(selector: string): T[] {
  const out: T[] = Array.from(document.querySelectorAll<T>(selector));
  for (const root of collectShadowRoots()) {
    for (const el of root.querySelectorAll<T>(selector)) {
      if (!out.includes(el)) {
        out.push(el);
      }
    }
  }
  return out;
}

/** 深度定位单个元素（主文档 + open shadow root）。 */
function querySelectorDeep<T extends Element = Element>(selector: string): T | null {
  const direct = document.querySelector<T>(selector);
  if (direct) {
    return direct;
  }
  for (const root of collectShadowRoots()) {
    const el = root.querySelector<T>(selector);
    if (el) {
      return el;
    }
  }
  return null;
}

/** 场景判定：DM composer（shadow root 内）→ dm-compose；其余 → tweet。 */
function sceneOfEditor(ed: HTMLElement): SceneKind {
  return Boolean(ed.closest(DM_SEL.composerForm)) ? 'dm-compose' : 'tweet';
}

interface EditorSession {
  backupKey: string;
  state: 'idle' | 'streaming' | 'translated';
  originalText: string;
  translatedText: string;
  userModifiedTranslated: boolean;
  userEditedDuringStream: boolean;
  isProgrammaticWrite: boolean;
  activePort: chrome.runtime.Port | null;
  activeRequestId: string | null;
  bar: HTMLElement | null;
  lastStreamRenderAt: number;
  streamTimer: number | null;
  streamAccumulated: string;
  pendingStreamText: string | null;
}

const sessions = new WeakMap<HTMLElement, EditorSession>();
const mountedBars = new Set<HTMLElement>();
const barOwner = new WeakMap<HTMLElement, HTMLElement>();
const pendingBridgeAcks = new Map<string, (ack: BridgeAckDetail) => void>();

let seq = 0;
let shortcutEnabled = true;
let cachedIsPremium = false;
let toastEl: HTMLElement | null = null;
let toastTimer: number | null = null;

function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now()}_${seq}`;
}

function showToast(message: string, tone: 'info' | 'error' = 'info', durationMs = 3200): void {
  if (!toastEl || !toastEl.isConnected) {
    toastEl = document.createElement('div');
    toastEl.setAttribute('data-xtr', 'toast');
    toastEl.className = 'xtr-toast';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.classList.add('xtr-toast--visible');
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastEl?.classList.remove('xtr-toast--visible');
  }, durationMs);
}

document.addEventListener('xtr:ack', (event) => {
  const customEvent = event as CustomEvent<string>;
  try {
    const ack = JSON.parse(customEvent.detail) as BridgeAckDetail;
    const resolver = pendingBridgeAcks.get(ack.rid);
    if (resolver) {
      pendingBridgeAcks.delete(ack.rid);
      resolver(ack);
    }
  } catch {
    // Ignore malformed ack
  }
});

function writeViaBridge(
  ed: HTMLElement,
  session: EditorSession,
  mode: BridgeWriteMode,
  text: string,
  backupIfMissing = false,
): Promise<BridgeAckDetail> {
  const rid = nextId('rid');
  ed.setAttribute('data-xtr-ed', rid);

  return new Promise<BridgeAckDetail>((resolve) => {
    const timeout = window.setTimeout(() => {
      if (pendingBridgeAcks.delete(rid)) {
        ed.removeAttribute('data-xtr-ed');
        resolve({ rid, ok: false, err: '页面编辑器响应超时' });
      }
    }, 2000);

    pendingBridgeAcks.set(rid, (ack) => {
      window.clearTimeout(timeout);
      resolve(ack);
    });

    const detail: BridgeWriteDetail = {
      rid,
      backupKey: session.backupKey,
      mode,
      text,
      backupIfMissing,
    };

    // Bridge executes DOM writes and InputEvent dispatch synchronously within dispatchEvent.
    session.isProgrammaticWrite = true;
    try {
      document.dispatchEvent(new CustomEvent('xtr:write', { detail: JSON.stringify(detail) }));
    } finally {
      session.isProgrammaticWrite = false;
    }
  });
}

function clearBackup(backupKey: string): void {
  document.dispatchEvent(new CustomEvent('xtr:clear-backup', { detail: JSON.stringify({ backupKey }) }));
}

function readEditorText(ed: HTMLElement): string {
  if (ed instanceof HTMLTextAreaElement) {
    return stripZeroWidthForWrite(ed.value);
  }
  const blocks = ed.querySelectorAll('[data-block="true"]');
  if (blocks.length > 0) {
    const text = Array.from(blocks)
      .map((b) => b.textContent ?? '')
      .join('\n');
    return stripZeroWidthForWrite(text);
  }
  return stripZeroWidthForWrite(ed.textContent ?? '');
}

function findSubmitButton(container: ParentNode): HTMLButtonElement | null {
  const legacy = container.querySelector<HTMLButtonElement>(LEGACY_SEND_SEL);
  if (legacy) {
    return legacy;
  }
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
    (b) => !b.closest('[data-xtr]'),
  );
  for (let i = buttons.length - 1; i >= 0; i--) {
    const label = (buttons[i].textContent ?? '').trim();
    if (SUBMIT_LABEL_RE.test(label)) {
      return buttons[i];
    }
  }
  return null;
}

function isTweetEditor(el: HTMLElement): boolean {
  if (el instanceof HTMLTextAreaElement) {
    if (el.disabled || el.readOnly || el.closest('[role="search"]')) {
      return false;
    }
    // 新版 DM composer：shadow root 内 dm-composer-form 下的 textarea，直接放行
    if (el.closest(DM_SEL.composerForm)) {
      return true;
    }
    const form = el.closest('form');
    return Boolean(form && findSubmitButton(form));
  }
  if (!el.isContentEditable) {
    return false;
  }
  if (el.closest('[data-testid="dmComposerTextInput"], [data-testid="SearchBox_Search_Input"]')) {
    return false;
  }
  let cur: HTMLElement | null = el;
  while (cur && cur !== document.documentElement) {
    if (/^tweetTextarea_\d+$/.test(cur.dataset.testid ?? '')) {
      return true;
    }
    cur = cur.parentElement;
  }
  const comp = composerOf(el);
  return Boolean(comp && findSubmitButton(comp));
}

function editorsIn(container: ParentNode): HTMLElement[] {
  const candidates: HTMLElement[] = [];
  for (const el of container.querySelectorAll<HTMLElement>(EDITOR_SEL)) {
    if (!candidates.includes(el) && isTweetEditor(el)) {
      candidates.push(el);
    }
  }
  // DM 新架构：补扫 open shadow root 里的 DM composer textarea
  if (container === document) {
    for (const el of querySelectorAllDeep<HTMLElement>(DM_EDITOR_SEL)) {
      if (!candidates.includes(el) && isTweetEditor(el)) {
        candidates.push(el);
      }
    }
  }
  return candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
}

function composerOf(ed: HTMLElement): HTMLElement | null {
  // DM 新架构：dm-composer-form 本身就是 composer 容器（无需 legacy 发送按钮）
  const dmForm = ed.closest<HTMLElement>(DM_SEL.composerForm);
  if (dmForm) {
    return dmForm;
  }
  const form = ed.closest<HTMLElement>('form');
  if (form && findSubmitButton(form)) {
    return form;
  }
  for (let cur: HTMLElement | null = ed.parentElement; cur && cur !== document.documentElement; cur = cur.parentElement) {
    if (cur.querySelector(LEGACY_SEND_SEL) || cur.querySelector('[data-testid="toolBar"]')) {
      return cur;
    }
  }
  return null;
}

function sendButtonOf(ed: HTMLElement): HTMLButtonElement | null {
  const comp = composerOf(ed);
  return comp ? findSubmitButton(comp) : null;
}

function extractReplyContextInfo(ed: HTMLElement): {
  context: string;
  isOriginalChinese: boolean;
  contextKind: 'reply' | 'quote';
} {
  if (sceneOfEditor(ed) === 'dm-compose') {
    return { context: '', isOriginalChinese: false, contextKind: 'reply' };
  }
  const sendBtn = sendButtonOf(ed);
  const comp = composerOf(ed);
  if (!sendBtn || !comp) {
    return { context: '', isOriginalChinese: false, contextKind: 'reply' };
  }

  const isReply = REPLY_LABEL_RE.test((sendBtn.textContent ?? '').trim());
  const dialog = comp.closest<HTMLElement>('[role="dialog"]');

  if (!isReply) {
    // Quote Post modal: extract quoted post card inside the dialog/form (not the editor itself).
    const quoteRoot = dialog ?? comp;
    const quotedTweetEl = Array.from(quoteRoot.querySelectorAll<HTMLElement>('[data-testid="tweetText"]')).find(
      (el) => !ed.contains(el) && !el.contains(ed),
    );
    if (quotedTweetEl) {
      const text = stripZeroWidthForWrite(quotedTweetEl.innerText || quotedTweetEl.textContent || '')
        .trim()
        .slice(0, 800);
      return {
        context: text,
        isOriginalChinese: Boolean(text) && isLikelyChinesePost(text),
        contextKind: 'quote',
      };
    }

    if (!dialog) {
      return { context: '', isOriginalChinese: false, contextKind: 'quote' };
    }

    const qLines: string[] = [];
    const qWalker = document.createTreeWalker(quoteRoot, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || ed.contains(parent) || parent.contains(ed)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('[data-xtr], svg, script, style, button')) {
          return NodeFilter.FILTER_REJECT;
        }
        // Quoted card sits after the composer input inside the modal
        if (!(ed.compareDocumentPosition(parent) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          return NodeFilter.FILTER_REJECT;
        }
        return (node.nodeValue ?? '').trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let qNode: Node | null;
    while ((qNode = qWalker.nextNode())) {
      if (qNode.nodeValue) {
        qLines.push(qNode.nodeValue);
      }
    }
    const cleanedQuote = cleanReplyContextLines(qLines);
    return {
      context: cleanedQuote.context,
      isOriginalChinese:
        !cleanedQuote.wasAutoTranslated && Boolean(cleanedQuote.context) && isLikelyChinesePost(cleanedQuote.context),
      contextKind: 'quote',
    };
  }

  const scope = dialog ?? document.querySelector<HTMLElement>('main');
  if (!scope) {
    return { context: '', isOriginalChinese: false, contextKind: 'reply' };
  }

  // Legacy Draft.js selector first
  const legacyTweets = Array.from(scope.querySelectorAll<HTMLElement>('[data-testid="tweetText"]')).filter(
    (el) => !comp.contains(el) && Boolean(el.compareDocumentPosition(comp) & Node.DOCUMENT_POSITION_FOLLOWING),
  );
  if (legacyTweets.length > 0) {
    const target = legacyTweets[legacyTweets.length - 1];
    const text = stripZeroWidthForWrite(target.innerText || target.textContent || '').trim().slice(0, 800);
    return { context: text, isOriginalChinese: isLikelyChinesePost(text), contextKind: 'reply' };
  }

  // For inline reply outside a modal, restrict scope to the nearest preceding <article> to avoid scooping feed tweets
  let walkRoot: HTMLElement | null = dialog;
  if (!walkRoot) {
    const precedingArticles = Array.from(scope.querySelectorAll<HTMLElement>('article')).filter(
      (el) => !comp.contains(el) && Boolean(el.compareDocumentPosition(comp) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    walkRoot = precedingArticles[precedingArticles.length - 1] ?? null;
  }
  if (!walkRoot) {
    return { context: '', isOriginalChinese: false, contextKind: 'reply' };
  }

  // New XDS modal/inline reply layout: collect readable text nodes preceding `comp`
  const lines: string[] = [];
  const walker = document.createTreeWalker(walkRoot, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || comp.contains(parent)) {
        return NodeFilter.FILTER_REJECT;
      }
      if (parent.closest('[data-xtr], svg, script, style')) {
        return NodeFilter.FILTER_REJECT;
      }
      // Only keep text appearing before the composer form
      if (!(parent.compareDocumentPosition(comp) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        return NodeFilter.FILTER_REJECT;
      }
      // Skip modal header close/draft button text
      if (parent.closest('button') && !parent.closest('article')) {
        const btnText = (parent.textContent ?? '').trim();
        if (btnText === '草稿' || btnText === 'Drafts' || btnText === '显示原文' || btnText === 'Show original') {
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_REJECT;
      }
      return (node.nodeValue ?? '').trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });

  let curNode: Node | null;
  while ((curNode = walker.nextNode())) {
    if (curNode.nodeValue) {
      lines.push(curNode.nodeValue);
    }
  }

  const { context, wasAutoTranslated } = cleanReplyContextLines(lines);
  return {
    context,
    isOriginalChinese: !wasAutoTranslated && Boolean(context) && isLikelyChinesePost(context),
    contextKind: 'reply',
  };
}

function isSendEnabled(btn: HTMLButtonElement | null): boolean {
  if (!btn) {
    return false;
  }
  return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
}

async function waitForEditorMatch(ed: HTMLElement, expected: string, timeoutMs = 1500): Promise<boolean> {
  const target = normalizeForCompare(expected);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (normalizeForCompare(readEditorText(ed)) === target) {
      return true;
    }
    await new Promise((r) => window.setTimeout(r, 40));
  }
  return normalizeForCompare(readEditorText(ed)) === target;
}

async function copyFallback(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function getOrCreateSession(ed: HTMLElement): EditorSession {
  const existing = sessions.get(ed);
  if (existing) {
    return existing;
  }
  const session: EditorSession = {
    backupKey: nextId('bak'),
    state: 'idle',
    originalText: '',
    translatedText: '',
    userModifiedTranslated: false,
    userEditedDuringStream: false,
    isProgrammaticWrite: false,
    activePort: null,
    activeRequestId: null,
    bar: null,
    lastStreamRenderAt: 0,
    streamTimer: null,
    streamAccumulated: '',
    pendingStreamText: null,
  };
  sessions.set(ed, session);

  const handleUserEdit = () => {
    if (session.isProgrammaticWrite) {
      return;
    }
    if (session.state === 'streaming') {
      session.userEditedDuringStream = true;
      cancelStreaming(ed, session, '检测到手动输入，已中止转换');
    } else if (session.state === 'translated') {
      const current = readEditorText(ed);
      if (!hasTranslatableText(current)) {
        session.state = 'idle';
        session.originalText = '';
        session.translatedText = '';
        session.userModifiedTranslated = false;
        clearBackup(session.backupKey);
        renderBar(ed, session);
      } else {
        const modified = normalizeForCompare(current) !== normalizeForCompare(session.translatedText);
        if (modified !== session.userModifiedTranslated) {
          session.userModifiedTranslated = modified;
          renderBar(ed, session);
        }
      }
    }
  };

  ed.addEventListener('beforeinput', handleUserEdit);
  ed.addEventListener('input', handleUserEdit);
  return session;
}

function cancelStreaming(ed: HTMLElement, session: EditorSession, notice?: string): void {
  if (session.streamTimer !== null) {
    window.clearTimeout(session.streamTimer);
    session.streamTimer = null;
  }
  session.pendingStreamText = null;
  session.streamAccumulated = '';
  if (session.activePort && session.activeRequestId) {
    const cancelMsg: TranslatePortRequest = {
      type: 'cancel',
      requestId: session.activeRequestId,
    };
    try {
      session.activePort.postMessage(cancelMsg);
      session.activePort.disconnect();
    } catch {
      // Port already disconnected
    }
  }
  session.activePort = null;
  session.activeRequestId = null;
  session.state = session.originalText ? 'translated' : 'idle';
  renderBar(ed, session);
  if (notice) {
    showToast(notice, 'info');
  }
}

function flushStreamWrite(ed: HTMLElement, session: EditorSession): void {
  if (session.state !== 'streaming' || session.userEditedDuringStream || !session.pendingStreamText) {
    return;
  }
  const textToWrite = session.pendingStreamText;
  session.pendingStreamText = null;
  session.lastStreamRenderAt = Date.now();
  void writeViaBridge(ed, session, 'stream', textToWrite, false);
}

function scheduleStreamWrite(ed: HTMLElement, session: EditorSession, text: string): void {
  session.pendingStreamText = text;
  const elapsed = Date.now() - session.lastStreamRenderAt;
  if (elapsed >= 70) {
    if (session.streamTimer !== null) {
      window.clearTimeout(session.streamTimer);
      session.streamTimer = null;
    }
    flushStreamWrite(ed, session);
    return;
  }
  if (session.streamTimer === null) {
    session.streamTimer = window.setTimeout(() => {
      session.streamTimer = null;
      flushStreamWrite(ed, session);
    }, 70 - elapsed);
  }
}

async function startTranslation(ed: HTMLElement, fromRegenerate = false): Promise<void> {
  const session = getOrCreateSession(ed);

  if (session.state === 'streaming') {
    cancelStreaming(ed, session, '已取消转换');
    return;
  }

  const currentText = readEditorText(ed);
  const isPolish = Boolean(fromRegenerate && session.userModifiedTranslated && hasTranslatableText(currentText));
  const isRegenerate = Boolean(fromRegenerate && !isPolish && session.originalText);
  const previousTranslation = isRegenerate ? session.translatedText : '';
  const sourceText = isPolish
    ? currentText
    : fromRegenerate && session.originalText
      ? session.originalText
      : currentText;

  if (!hasTranslatableText(sourceText)) {
    showToast('请先输入要转换的草稿内容', 'info', 2200);
    return;
  }

  const replyInfo = extractReplyContextInfo(ed);
  if (!fromRegenerate && replyInfo.isOriginalChinese) {
    showToast('对方原帖为中文，已为你按需转为英文（可随时点还原）', 'info', 2800);
  }

  if (!fromRegenerate) {
    session.originalText = sourceText;
  }
  session.userModifiedTranslated = false;
  session.userEditedDuringStream = false;
  session.streamAccumulated = '';
  session.state = 'streaming';
  renderBar(ed, session);

  // Save Draft.js ContentState snapshot without mutating the editor until deltas arrive
  const backupAck = await writeViaBridge(ed, session, 'backup', sourceText, true);
  if (!backupAck.ok && !backupAck.usedFallback) {
    session.state = 'idle';
    renderBar(ed, session);
    showToast(backupAck.err ?? '无法读取编辑器状态', 'error');
    return;
  }

  let port: chrome.runtime.Port;
  const requestId = nextId('req');
  try {
    port = chrome.runtime.connect({ name: 'sayonx-stream' });
  } catch (err) {
    session.state = 'idle';
    session.activePort = null;
    session.activeRequestId = null;
    renderBar(ed, session);
    const msg = err instanceof Error ? err.message : String(err);
    const friendly = msg.includes('Extension context invalidated')
      ? '扩展刚更新过，请按 F5 刷新当前 X 页面后再试'
      : `无法连接扩展后台：${msg}`;
    showToast(friendly, 'error', 4800);
    return;
  }

  session.activePort = port;
  session.activeRequestId = requestId;

  port.onMessage.addListener(async (msg: TranslatePortEvent) => {
    if (msg.requestId !== requestId || session.userEditedDuringStream) {
      return;
    }

    if (msg.type === 'delta') {
      session.streamAccumulated = stripZeroWidthForWrite(session.streamAccumulated + msg.text);
      scheduleStreamWrite(ed, session, session.streamAccumulated);
      return;
    }

    if (msg.type === 'done') {
      if (session.streamTimer !== null) {
        window.clearTimeout(session.streamTimer);
        session.streamTimer = null;
      }
      session.pendingStreamText = null;
      session.streamAccumulated = '';
      session.activePort = null;
      session.activeRequestId = null;
      try {
        port.disconnect();
      } catch {
        // Ignore
      }

      const finalText = stripZeroWidthForWrite(msg.text);
      session.translatedText = finalText;
      session.userModifiedTranslated = false;

      const commitAck = await writeViaBridge(ed, session, 'commit', finalText, false);
      const matched = commitAck.ok && (await waitForEditorMatch(ed, finalText));

      if (!matched) {
        await copyFallback(finalText);
        // Try restoring original Chinese if partial stream stayed in editor
        await writeViaBridge(ed, session, 'restore', session.originalText, false);
        session.state = 'idle';
        renderBar(ed, session);
        showToast('未能自动填入输入框，已将英文译文复制到剪贴板', 'error', 4200);
        return;
      }

      session.state = 'translated';
      renderBar(ed, session);

      const sendBtn = sendButtonOf(ed);
      const weightedLen = estimateXPostLength(finalText);
      const isDmCompose = sceneOfEditor(ed) === 'dm-compose';
      const overBy = !cachedIsPremium && !isDmCompose && weightedLen > 280 ? weightedLen - 280 : 0;
      const prefix = msg.notice ? `${msg.notice}；` : '';
      if (overBy > 0) {
        showToast(`${prefix}已填入，当前超出 280 字上限 ${overBy} 字（可点重写或手动精简）`, 'info', 4500);
      } else if (sendBtn && !isSendEnabled(sendBtn)) {
        showToast(`${prefix}英文已填入，发送按钮当前不可用，请检查后手动发送`, 'info', 4200);
      } else if (msg.notice) {
        showToast(msg.notice, 'info', 3800);
      }
      return;
    }

    if (msg.type === 'error') {
      if (session.streamTimer !== null) {
        window.clearTimeout(session.streamTimer);
        session.streamTimer = null;
      }
      session.pendingStreamText = null;
      session.streamAccumulated = '';
      session.activePort = null;
      session.activeRequestId = null;
      try {
        port.disconnect();
      } catch {
        // Ignore
      }
      // Restore original Chinese if stream errored partway
      if (session.originalText) {
        await writeViaBridge(ed, session, 'restore', session.originalText, false);
      }
      session.state = 'idle';
      renderBar(ed, session);
      showToast(msg.message || '转换失败，请稍后重试', 'error', 4500);
    }
  });

  port.onDisconnect.addListener(() => {
    if (session.activeRequestId === requestId && session.state === 'streaming') {
      session.activePort = null;
      session.activeRequestId = null;
      session.state = 'idle';
      renderBar(ed, session);
      showToast('后台连接意外断开，请重试', 'error');
    }
  });

  const req: TranslatePortRequest = {
    type: 'translate',
    requestId,
    text: sourceText,
    replyContext: replyInfo.context || undefined,
    contextKind: replyInfo.context ? replyInfo.contextKind : undefined,
    isPolish: isPolish || undefined,
    isRegenerate: isRegenerate || undefined,
    previousTranslation: previousTranslation || undefined,
    scene: sceneOfEditor(ed),
  };
  try {
    port.postMessage(req);
  } catch (err) {
    session.activePort = null;
    session.activeRequestId = null;
    session.state = 'idle';
    renderBar(ed, session);
    const msg = err instanceof Error ? err.message : String(err);
    const friendly = msg.includes('Extension context invalidated')
      ? '扩展刚更新过，请按 F5 刷新当前 X 页面后再试'
      : `发送翻译请求失败：${msg}`;
    showToast(friendly, 'error', 4800);
  }
}

async function restoreOriginal(ed: HTMLElement): Promise<void> {
  const session = getOrCreateSession(ed);
  if (!session.originalText) {
    return;
  }
  const ack = await writeViaBridge(ed, session, 'restore', session.originalText, false);
  if (!ack.ok) {
    await copyFallback(session.originalText);
    showToast('还原写入失败，已将原中文复制到剪贴板', 'error');
    return;
  }
  session.state = 'idle';
  session.translatedText = '';
  session.userModifiedTranslated = false;
  renderBar(ed, session);
}

function renderBar(ed: HTMLElement, session: EditorSession): void {
  const bar = session.bar;
  if (!bar) {
    return;
  }

  bar.replaceChildren();

  const primaryBtn = document.createElement('button');
  primaryBtn.type = 'button';
  primaryBtn.className = 'xtr-btn xtr-btn--primary';

  if (session.state === 'streaming') {
    primaryBtn.textContent = '生成中 · 取消';
    primaryBtn.dataset.loading = 'true';
    primaryBtn.title = '点击取消当前转换';
    primaryBtn.addEventListener('mousedown', (e) => e.preventDefault());
    primaryBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      cancelStreaming(ed, session, '已取消转换');
    });
    bar.appendChild(primaryBtn);
    return;
  }

  if (session.state === 'translated') {
    const restoreWrap = document.createElement('div');
    restoreWrap.className = 'xtr-restore-wrap';

    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'xtr-btn xtr-btn--secondary';
    restoreBtn.textContent = '还原中文';
    restoreBtn.addEventListener('mousedown', (e) => e.preventDefault());
    restoreBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void restoreOriginal(ed);
    });

    const previewPop = document.createElement('div');
    previewPop.className = 'xtr-preview-pop';
    previewPop.setAttribute('role', 'tooltip');

    const popHead = document.createElement('div');
    popHead.className = 'xtr-preview-head';
    const headLabel = document.createElement('span');
    headLabel.textContent = '原中文草稿';
    popHead.appendChild(headLabel);
    if (shortcutEnabled) {
      const kbd = document.createElement('span');
      kbd.className = 'xtr-preview-kbd';
      kbd.textContent = 'Alt+R';
      popHead.appendChild(kbd);
    }

    const popBody = document.createElement('div');
    popBody.className = 'xtr-preview-body';
    const trimmedOrig = session.originalText.trim();
    popBody.textContent = trimmedOrig.length > 140 ? `${trimmedOrig.slice(0, 140)}…` : trimmedOrig;

    previewPop.append(popHead, popBody);
    restoreWrap.append(restoreBtn, previewPop);

    const regenBtn = document.createElement('button');
    regenBtn.type = 'button';
    regenBtn.className = 'xtr-btn xtr-btn--ghost';
    regenBtn.textContent = session.userModifiedTranslated ? '润色当前' : '重写';
    regenBtn.title = session.userModifiedTranslated
      ? '基于你手动修改后的英文继续润色'
      : '按原中文重新生成一版英文';
    regenBtn.addEventListener('mousedown', (e) => e.preventDefault());
    regenBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void startTranslation(ed, true);
    });

    bar.append(restoreWrap, regenBtn);
    return;
  }

  primaryBtn.textContent = '译';
  primaryBtn.title = shortcutEnabled ? '转为地道英文 (Alt+T)' : '转为地道英文';
  primaryBtn.addEventListener('mousedown', (e) => e.preventDefault());
  primaryBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void startTranslation(ed, false);
  });
  bar.appendChild(primaryBtn);
}

function findToolbarInsertion(
  comp: HTMLElement,
  ed: HTMLElement,
  sendBtn: HTMLButtonElement | null,
): { container: HTMLElement; before: HTMLElement | null; isToolbar: boolean } | null {
  const legacyToolbar = comp.querySelector<HTMLElement>('[data-testid="toolBar"]');
  if (legacyToolbar && sendBtn && legacyToolbar.contains(sendBtn)) {
    let rightGroup: HTMLElement | null = sendBtn;
    while (rightGroup && rightGroup.parentElement !== legacyToolbar) {
      rightGroup = rightGroup.parentElement;
    }
    if (rightGroup) {
      return { container: legacyToolbar, before: rightGroup, isToolbar: true };
    }
  }

  if (sendBtn) {
    let outermostRow: HTMLElement | null = null;
    for (let cur = sendBtn.parentElement; cur && cur !== comp.parentElement; cur = cur.parentElement) {
      if (cur.contains(ed)) {
        break;
      }
      const style = window.getComputedStyle(cur);
      const isFlexRow =
        (style.display === 'flex' || style.display === 'inline-flex') && style.flexDirection === 'row';
      if (isFlexRow && cur.querySelectorAll('button').length >= 2) {
        outermostRow = cur;
      }
      if (cur === comp) {
        break;
      }
    }
    if (outermostRow) {
      let rightGroup: HTMLElement | null = sendBtn;
      while (rightGroup && rightGroup.parentElement !== outermostRow) {
        rightGroup = rightGroup.parentElement;
      }
      if (rightGroup) {
        const rightStyle = window.getComputedStyle(rightGroup);
        if (
          rightGroup !== sendBtn &&
          (rightStyle.display === 'flex' || rightStyle.display === 'inline-flex') &&
          rightStyle.flexDirection === 'row'
        ) {
          return { container: rightGroup, before: rightGroup.firstElementChild as HTMLElement | null, isToolbar: false };
        }
        return { container: outermostRow, before: rightGroup, isToolbar: true };
      }
    }
    if (sendBtn.parentElement) {
      return { container: sendBtn.parentElement, before: sendBtn, isToolbar: false };
    }
  }

  if (legacyToolbar) {
    return { container: legacyToolbar, before: null, isToolbar: true };
  }
  return null;
}

function mountBarForEditor(ed: HTMLElement): void {
  const session = getOrCreateSession(ed);
  if (session.bar && session.bar.isConnected) {
    return;
  }

  const comp = composerOf(ed);
  const allEditors = comp ? editorsIn(comp) : [ed];
  const sendBtn = comp ? findSubmitButton(comp) : null;

  const bar = document.createElement('div');
  bar.setAttribute('data-xtr', 'bar');
  bar.className = 'xtr-bar';
  session.bar = bar;
  mountedBars.add(bar);
  barOwner.set(bar, ed);
  renderBar(ed, session);

  // DM 新架构：挂在 composer 输入容器上方，独立于 legacy 工具栏推断，并向 shadow root 注入样式
  const dmForm = ed.closest<HTMLElement>(DM_SEL.composerForm);
  if (dmForm) {
    const rootNode = dmForm.getRootNode();
    if (rootNode instanceof ShadowRoot) {
      ensureShadowStyle(rootNode);
    }
    bar.classList.add('xtr-bar--dm');
    const inputContainer = dmForm.querySelector<HTMLElement>('[data-testid="dm-composer-input-container"]');
    if (inputContainer) {
      inputContainer.parentElement?.insertBefore(bar, inputContainer);
      return;
    }
    dmForm.insertBefore(bar, dmForm.firstElementChild);
    return;
  }

  if (comp && allEditors.length === 1) {
    const slot = findToolbarInsertion(comp, ed, sendBtn);
    if (slot) {
      if (slot.isToolbar) {
        bar.classList.add('xtr-bar--toolbar');
      }
      if (slot.before) {
        slot.container.insertBefore(bar, slot.before);
      } else {
        slot.container.appendChild(bar);
      }
      return;
    }
  }

  const draftRoot =
    ed.closest<HTMLElement>('.DraftEditor-root') ??
    ed.closest<HTMLElement>('[data-testid^="tweetTextarea_"]') ??
    ed.parentElement;
  const hostBlock = draftRoot?.parentElement ?? ed.parentElement;
  if (hostBlock) {
    bar.classList.add('xtr-bar--inline');
    hostBlock.appendChild(bar);
  }
}

function scanComposers(): void {
  for (const bar of mountedBars) {
    const owner = barOwner.get(bar);
    if (!owner || !owner.isConnected || !bar.isConnected) {
      if (owner) {
        const ownerSession = sessions.get(owner);
        if (ownerSession) {
          clearBackup(ownerSession.backupKey);
        }
      }
      bar.remove();
      mountedBars.delete(bar);
    }
  }

  const editors = editorsIn(document);
  for (const ed of editors) {
    mountBarForEditor(ed);
    const existing = sessions.get(ed);
    if (
      existing &&
      sceneOfEditor(ed) === 'dm-compose' &&
      existing.state === 'translated' &&
      !existing.isProgrammaticWrite &&
      !hasTranslatableText(readEditorText(ed))
    ) {
      existing.state = 'idle';
      existing.originalText = '';
      existing.translatedText = '';
      existing.userModifiedTranslated = false;
      clearBackup(existing.backupKey);
      renderBar(ed, existing);
    }
  }

  // DM 接收方向：扫描对方消息挂「译」按钮（内部自带节流与生命周期管理）
  scheduleDmScan();
}

let scanTimer: number | null = null;
function scheduleScan(): void {
  if (scanTimer !== null) {
    return;
  }
  scanTimer = window.setTimeout(() => {
    scanTimer = null;
    scanComposers();
  }, 50);
}

function hasRelevantElementMutation(list: NodeList): boolean {
  for (const node of list) {
    if (node.nodeType === Node.ELEMENT_NODE && !(node as HTMLElement).closest?.('[data-xtr], .xtr-dm-btn')) {
      return true;
    }
  }
  return false;
}

const observer = new MutationObserver((mutations) => {
  for (const m of mutations) {
    const target = m.target as HTMLElement | null;
    if (target && target.closest?.('[data-xtr], .xtr-dm-btn')) {
      continue;
    }
    if (hasRelevantElementMutation(m.addedNodes) || hasRelevantElementMutation(m.removedNodes)) {
      scheduleScan();
      break;
    }
  }
});

/** 观察入口：document.body 常驻；xchatEmbedRoute 出现后补观察其 shadowRoot；灰度变体（无宿主）观察 scroller 所在根。 */
const observedShadowRoots = new WeakSet<ShadowRoot>();
let observedFallbackRoot: Document | null = null;
function observeXchatShadow(): void {
  const host = document.querySelector(XCHAT_HOST_SEL);
  if (host?.shadowRoot) {
    const root = host.shadowRoot;
    if (!observedShadowRoots.has(root)) {
      observedShadowRoots.add(root);
      const mo = new MutationObserver((mutations) => {
        for (const m of mutations) {
          const target = m.target as HTMLElement | null;
          if (target && target.closest?.('[data-xtr], .xtr-dm-btn')) {
            continue;
          }
          if (hasRelevantElementMutation(m.addedNodes) || hasRelevantElementMutation(m.removedNodes)) {
            scheduleScan();
            break;
          }
        }
      });
      mo.observe(root, { childList: true, subtree: true });
      scheduleScan();
    }
    return;
  }

  // 灰度变体：页面无 xchatEmbedRoute 宿主，DM 消息行在 document 层（或其 open shadow root）。
  // document.body 常驻 observer 已覆盖 document 层变化；此处仅在 scroller 已出现且尚未
  // 触发过扫描时补一次（首次进入私信页时 body observer 可能因目标在 shadow root 内而漏报）。
  if (!observedFallbackRoot) {
    const scroller = document.querySelector(DM_SEL.messageScroller) ?? querySelectorDeep(DM_SEL.messageScroller);
    if (scroller) {
      observedFallbackRoot = document;
      scheduleScan();
    }
  }
}

setInterval(observeXchatShadow, 1500);

document.addEventListener(
  'submit',
  (e) => {
    const form = e.target as HTMLElement | null;
    if (!form) {
      return;
    }
    for (const ed of editorsIn(form)) {
      const s = sessions.get(ed);
      if (s) {
        clearBackup(s.backupKey);
      }
    }
  },
  true,
);

function deepActiveElement(): HTMLElement | null {
  let active = document.activeElement as HTMLElement | null;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement as HTMLElement | null;
  }
  return active;
}

window.addEventListener(
  'keydown',
  (e) => {
    if (!shortcutEnabled || e.isComposing) {
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {
      return;
    }
    if (e.code !== 'KeyT' && e.code !== 'KeyR') {
      return;
    }
    const active = deepActiveElement();
    const ed = active?.closest<HTMLElement>(`${EDITOR_SEL}, ${DM_EDITOR_SEL}`);
    if (!ed || !isTweetEditor(ed)) {
      return;
    }
    const currentSession = getOrCreateSession(ed);
    if (e.code === 'KeyR') {
      if (currentSession.state === 'translated' && currentSession.originalText) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void restoreOriginal(ed);
      }
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    void startTranslation(ed, currentSession.state === 'translated');
  },
  true,
);

void loadSettings().then((s) => {
  shortcutEnabled = s.shortcutEnabled;
  cachedIsPremium = s.isPremium;
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') {
    return;
  }
  const updated = changes['sayonx_settings_v1']?.newValue as
    | { shortcutEnabled?: boolean; isPremium?: boolean }
    | undefined;
  if (!updated) {
    return;
  }
  if (typeof updated.isPremium === 'boolean') {
    cachedIsPremium = updated.isPremium;
  }
  if (typeof updated.shortcutEnabled === 'boolean') {
    shortcutEnabled = updated.shortcutEnabled;
    scanComposers();
  }
});

function startObserving(): void {
  if (!document.body) {
    window.addEventListener('DOMContentLoaded', startObserving, { once: true });
    return;
  }
  observer.observe(document.body, { childList: true, subtree: true });
  scanComposers();
}

startObserving();
