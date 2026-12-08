/**
 * X 新版私信（x.com/i/chat，端到端加密版）架构适配层。
 *
 * 实测（2026-12-08）：整个 DM 应用挂在 `[data-testid="xchatEmbedRoute"]` 的
 * open shadow root 下，浮层挂在 `xchatEmbedOverlays` 的 shadow root；普通
 * document 级 querySelector 穿不透，需要显式进入 shadow root 查询。
 * 所有选择器集中在本文件顶部，X 改版时一处维护。
 */

/** X Chat 应用与浮层的挂载点。 */
export const XCHAT_HOST_SEL = '[data-testid="xchatEmbedRoute"]';
export const XCHAT_OVERLAY_HOST_SEL = '[data-testid="xchatEmbedOverlays"]';

/** DM 容器层级（实测全表，均位于 xchatEmbedRoute shadow root 内）。 */
export const DM_SEL = {
  composerForm: '[data-testid="dm-composer-form"]',
  composerTextarea: '[data-testid="dm-composer-textarea"]',
  conversationPanel: '[data-testid="dm-conversation-panel"]',
  messageScroller: '[data-testid="dm-message-scroller"]',
  messageList: '[data-testid="dm-message-list"]',
  messageRow: '[data-dm-message-row]',
  messageFocusTarget: '[data-dm-message-focus-target]',
  messageTextContainer: '[data-testid^="message-text-"]',
  messageTextNode: '[data-message-text]',
} as const;

/** 消息行方向标记（实测：行 class 含 justify-end=己方 / justify-start=对方）。 */
export type DmRowDirection = 'mine' | 'theirs';

/** 消息文本节点类名前缀与 testid 前缀（实测：新版为 data-testid="message-text-<uuid>"）。 */
export const DM_MSG_TEXT_CLASS_PREFIX = 'message-text-';
export const DM_MSG_TEXT_TESTID_PREFIX = 'message-text-';

/** 气泡圆角类（实测：消息文本外层含 rounded-chat-bubble）。 */
export const DM_BUBBLE_CLASS = 'rounded-chat-bubble';

/** 内容 script 侧消息行吸附锚点属性。 */
export const DM_ROW_ANCHOR_ATTR = 'data-xtr-dm-row';

export interface ElementLike {
  classList: { contains(token: string): boolean; value: string };
  closest(selector: string): ElementLike | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): ElementLike | null;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
  textContent?: string | null;
}

export interface TextNodeLike {
  textContent: string | null;
  parentElement: ElementLike | null;
}

/**
 * 由消息行元素判定方向：优先看 class 中的 justify-end/justify-start，
 * 兜底用 computed justifyContent（结构类型以便单测，不依赖 window）。
 */
export function dmRowDirection(row: ElementLike, justifyContentOf?: (el: ElementLike) => string): DmRowDirection | null {
  const cls = row.classList.value || '';
  if (/\bjustify-end\b/.test(cls)) {
    return 'mine';
  }
  if (/\bjustify-start\b/.test(cls)) {
    return 'theirs';
  }
  const computed = justifyContentOf?.(row);
  if (computed === 'flex-end') {
    return 'mine';
  }
  if (computed === 'flex-start') {
    return 'theirs';
  }
  return null;
}

/**
 * 在 shadow root 内定位消息文本节点：
 * 1. 优先 `[data-testid^="message-text-"]`（2026-12-08 X Chat 实测结构，内含 `[data-message-text]`）；
 * 2. 兼容 `[data-message-text]` 与旧版 `.message-text-*` 类节点；
 * 3. 兜底取 `.rounded-chat-bubble` 直接文本（避开引用回复 `.rounded-chat`）。
 * 找不到返回 null（图片/贴纸等非文本消息）。
 */
export function dmMessageTextOf(row: ElementLike): string | null {
  const testIdNodes: ElementLike[] = Array.from(row.querySelectorAll(DM_SEL.messageTextContainer));
  if (testIdNodes.length > 0) {
    const parts: string[] = [];
    for (const container of testIdNodes) {
      const innerNodes: ElementLike[] = Array.from(container.querySelectorAll(DM_SEL.messageTextNode));
      if (innerNodes.length > 0) {
        for (const inner of innerNodes) {
          const text = (inner.textContent ?? '').trim();
          if (text) {
            parts.push(text);
          }
        }
      } else {
        const text = (container.textContent ?? '').trim();
        if (text) {
          parts.push(text);
        }
      }
    }
    if (parts.length > 0) {
      return parts.join('\n');
    }
  }

  const directTextNodes: ElementLike[] = Array.from(row.querySelectorAll(DM_SEL.messageTextNode));
  if (directTextNodes.length > 0) {
    const parts = directTextNodes.map((n) => (n.textContent ?? '').trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts.join('\n');
    }
  }

  const classNodes: ElementLike[] = Array.from(row.querySelectorAll('[class*="message-text-"]'));
  const parts: string[] = [];
  for (const node of classNodes) {
    const cls = node.classList.value || '';
    if (!cls.split(/\s+/).some((c) => c.startsWith(DM_MSG_TEXT_CLASS_PREFIX))) {
      continue;
    }
    const text = (node.textContent ?? '').trim();
    if (text) {
      parts.push(text);
    }
  }
  if (parts.length > 0) {
    return parts.join('\n');
  }

  const bubble = row.querySelector(`.${DM_BUBBLE_CLASS}`);
  const fallback = (bubble?.textContent ?? '').trim();
  return fallback || null;
}

/**
 * 请求文案是否值得翻译（接收方向）：非空且含可转写文本。
 * 与发稿方向不同，接收方向不做中文预判——X DM 对方可能发任何语言。
 */
export function isTranslatableIncoming(text: string | null): boolean {
  if (!text) {
    return false;
  }
  return text.replace(/[\u200B\uFEFF]/g, '').trim().length > 0;
}

/** 缓存键：优先取行级 `data-dm-message-row` / `message-<uuid>`，兜底 `message-text-<uuid>` 或溢出按钮。 */
export function dmRowCacheKey(row: ElementLike): string | null {
  const rowUuid = row.getAttribute('data-dm-message-row')?.trim();
  if (rowUuid) {
    return rowUuid;
  }

  const rowTid = row.getAttribute('data-testid')?.trim() ?? '';
  if (rowTid.startsWith('message-') && rowTid.length > 'message-'.length) {
    return rowTid.slice('message-'.length);
  }

  const testIdNode = row.querySelector(DM_SEL.messageTextContainer);
  const msgTid = testIdNode?.getAttribute('data-testid')?.trim() ?? '';
  if (msgTid.startsWith(DM_MSG_TEXT_TESTID_PREFIX) && msgTid.length > DM_MSG_TEXT_TESTID_PREFIX.length) {
    return msgTid.slice(DM_MSG_TEXT_TESTID_PREFIX.length);
  }

  const textNodes: ElementLike[] = Array.from(row.querySelectorAll('[class*="message-text-"]'));
  for (const node of textNodes) {
    const match = (node.classList.value || '').match(/message-text-([\w-]+)$/);
    if (match) {
      return match[1];
    }
  }
  const overflow = row.querySelector('[data-testid^="message-overflow-button-"]');
  const tid = overflow?.getAttribute('data-testid') ?? '';
  if (tid.startsWith('message-overflow-button-')) {
    return tid.slice('message-overflow-button-'.length);
  }
  return null;
}

/** 纯逻辑：缓存去重判定——同 key 已缓存则复用，不再请求。 */
export function shouldFetchTranslation(
  cache: Map<string, string>,
  key: string | null,
  text: string,
): boolean {
  if (key && cache.has(key)) {
    return false;
  }
  return isTranslatableIncoming(text);
}
