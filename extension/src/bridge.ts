import { stripZeroWidthForWrite } from './shared/prompt';
import type { BridgeAckDetail, BridgeClearDetail, BridgeWriteDetail } from './shared/types';

interface DraftProps {
  editorState: {
    constructor: {
      push: (es: unknown, cs: unknown, changeType: string) => unknown;
      set?: (es: unknown, put: Record<string, unknown>) => unknown;
      moveFocusToEnd: (es: unknown) => unknown;
    };
    getCurrentContent: () => {
      constructor: {
        createFromText: (text: string) => unknown;
      };
    };
  };
  onChange: (nextState: unknown) => void;
}

document.documentElement.dataset.xtrBridge = '1';

const MAX_BACKUPS = 30;
const contentBackups = new Map<string, unknown>();

function emitAck(detail: BridgeAckDetail): void {
  document.dispatchEvent(new CustomEvent('xtr:ack', { detail: JSON.stringify(detail) }));
}

function saveBackup(key: string, backupValue: unknown): void {
  if (contentBackups.has(key)) {
    return;
  }
  if (contentBackups.size >= MAX_BACKUPS) {
    const oldestKey = contentBackups.keys().next().value;
    if (oldestKey !== undefined) {
      contentBackups.delete(oldestKey);
    }
  }
  contentBackups.set(key, backupValue);
}

function findDraftPropsOnNode(node: HTMLElement | null): DraftProps | null {
  if (!node) {
    return null;
  }
  const fiberKey = Object.keys(node).find(
    (k) => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'),
  );
  if (!fiberKey) {
    return null;
  }
  let fiber = (node as unknown as Record<string, unknown>)[fiberKey] as
    | { memoizedProps?: Record<string, unknown>; return?: unknown }
    | undefined;

  for (let i = 0; fiber && i < 60; i++) {
    const mp = fiber.memoizedProps;
    if (mp && mp.editorState && typeof mp.onChange === 'function') {
      return mp as unknown as DraftProps;
    }
    fiber = fiber.return as typeof fiber;
  }
  return null;
}

function findDraftProps(ed: HTMLElement): DraftProps | null {
  return (
    findDraftPropsOnNode(ed) ??
    findDraftPropsOnNode(ed.parentElement) ??
    findDraftPropsOnNode(ed.closest<HTMLElement>('.DraftEditor-root')) ??
    findDraftPropsOnNode(ed.closest<HTMLElement>('[data-testid^="tweetTextarea_"]'))
  );
}

function writeNativeTextarea(ta: HTMLTextAreaElement, req: BridgeWriteDetail, cleanText: string): boolean {
  if (req.backupIfMissing) {
    saveBackup(req.backupKey, ta.value);
  }

  let targetText = cleanText;
  if (req.mode === 'backup') {
    return true;
  }
  if (req.mode === 'restore') {
    const saved = contentBackups.get(req.backupKey);
    targetText = typeof saved === 'string' ? saved : cleanText;
    contentBackups.delete(req.backupKey);
  }

  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  if (descriptor?.set) {
    descriptor.set.call(ta, targetText);
  } else {
    ta.value = targetText;
  }

  ta.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: targetText,
    }),
  );

  if (req.mode === 'commit' || req.mode === 'restore') {
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    ta.focus();
    const len = targetText.length;
    ta.setSelectionRange(len, len);
  }
  return true;
}

/** 在 open shadow root 中查找带 data-xtr-ed 的编辑器（DM 新架构在 shadow root 内）。 */
function queryEdDeep(rid: string): HTMLElement | null {
  const sel = `[data-xtr-ed="${CSS.escape(rid)}"]`;
  const walk = (el: Element): HTMLElement | null => {
    if (el.shadowRoot) {
      const hit = el.shadowRoot.querySelector<HTMLElement>(sel);
      if (hit) {
        return hit;
      }
      for (const child of el.shadowRoot.children) {
        const deep = walk(child);
        if (deep) {
          return deep;
        }
      }
    }
    for (const child of el.children) {
      const deep = walk(child);
      if (deep) {
        return deep;
      }
    }
    return null;
  };
  if (document.body) {
    for (const child of document.body.children) {
      const found = walk(child);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function pasteFallback(ed: HTMLElement, text: string): boolean {  try {
    ed.focus();
    document.execCommand('selectAll', false, undefined);
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const pasteEvent = new ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ed.dispatchEvent(pasteEvent);
    return true;
  } catch {
    return false;
  }
}

document.addEventListener('xtr:write', (event) => {
  const customEvent = event as CustomEvent<string>;
  let req: BridgeWriteDetail;
  try {
    req = JSON.parse(customEvent.detail) as BridgeWriteDetail;
  } catch {
    return;
  }

  const ed =
    document.querySelector<HTMLElement>(`[data-xtr-ed="${CSS.escape(req.rid)}"]`) ??
    queryEdDeep(req.rid);
  if (ed) {
    ed.removeAttribute('data-xtr-ed');
  }
  if (!ed) {
    emitAck({ rid: req.rid, ok: false, err: '未找到目标输入框' });
    return;
  }

  const cleanText = stripZeroWidthForWrite(req.text);

  if (ed instanceof HTMLTextAreaElement) {
    try {
      const ok = writeNativeTextarea(ed, req, cleanText);
      emitAck({ rid: req.rid, ok });
    } catch (err) {
      emitAck({ rid: req.rid, ok: false, err: String(err) });
    }
    return;
  }

  const props = findDraftProps(ed);

  if (!props) {
    const ok = pasteFallback(ed, cleanText);
    emitAck({
      rid: req.rid,
      ok,
      usedFallback: true,
      err: ok ? undefined : '未找到编辑器状态且兜底粘贴失败',
    });
    return;
  }

  try {
    const es = props.editorState;
    const ES = es.constructor;
    const currentContent = es.getCurrentContent();
    const CS = currentContent.constructor;

    if (req.backupIfMissing) {
      saveBackup(req.backupKey, currentContent);
    }

    if (req.mode === 'backup') {
      emitAck({ rid: req.rid, ok: true });
      return;
    }

    if (req.mode === 'restore') {
      const savedContent = contentBackups.get(req.backupKey);
      const targetContent = savedContent ?? CS.createFromText(cleanText);
      let next = ES.push(es, targetContent, 'insert-characters');
      next = ES.moveFocusToEnd(next);
      props.onChange(next);
      contentBackups.delete(req.backupKey);
      emitAck({ rid: req.rid, ok: true });
      return;
    }

    const nextContent = CS.createFromText(cleanText);
    if (req.mode === 'stream' && typeof ES.set === 'function') {
      let next = ES.set(es, { currentContent: nextContent });
      next = ES.moveFocusToEnd(next);
      props.onChange(next);
      emitAck({ rid: req.rid, ok: true });
      return;
    }

    let next = ES.push(es, nextContent, 'insert-characters');
    next = ES.moveFocusToEnd(next);
    props.onChange(next);
    emitAck({ rid: req.rid, ok: true });
  } catch (err) {
    const ok = pasteFallback(ed, cleanText);
    emitAck({
      rid: req.rid,
      ok,
      usedFallback: true,
      err: ok ? undefined : String(err),
    });
  }
});

document.addEventListener('xtr:clear-backup', (event) => {
  const customEvent = event as CustomEvent<string>;
  try {
    const req = JSON.parse(customEvent.detail) as BridgeClearDetail;
    contentBackups.delete(req.backupKey);
  } catch {
    // Ignore malformed event
  }
});
