import { buildSystemPrompt, buildUserPrompt, cleanModelOutput, stripZeroWidthForWrite } from '../shared/prompt';
import type { SceneKind } from '../shared/types';
import type { CliStatus, NativeModelInfo, NativeProvider, Settings } from '../shared/types';
import { applyVerifiedStatus, loadVerifiedClis, markCliVerified } from '../shared/verified';

export const NATIVE_HOST_NAME = 'com.sayonx.host';

type HostReply =
  | { type: 'pong'; requestId: string }
  | { type: 'detect_result'; requestId: string; clis: CliStatus[] }
  | { type: 'models_result'; requestId: string; provider: NativeProvider; models: NativeModelInfo[] }
  | { type: 'warm_result'; requestId: string; provider: NativeProvider; ok: boolean }
  | { type: 'delta'; requestId: string; chunk: string }
  | { type: 'done'; requestId: string; text: string }
  | { type: 'error'; requestId: string; message: string };

interface OneShotPending {
  resolve: (msg: HostReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const STREAM_IDLE_TIMEOUT_MS = 100_000;

interface StreamPending {
  accumulated: string;
  provider: NativeProvider;
  onDelta: (chunk: string) => void;
  resolve: (finalText: string) => void;
  reject: (err: Error) => void;
  resetWatchdog: () => void;
}

let port: chrome.runtime.Port | null = null;
let msgSeq = 0;
const oneShots = new Map<string, OneShotPending>();
const streams = new Map<string, StreamPending>();

function nextReqId(): string {
  msgSeq += 1;
  return `nm_${Date.now()}_${msgSeq}`;
}

export function formatNativeDisconnectError(rawMessage?: string): string {
  const msg = rawMessage || '';
  const lower = msg.toLowerCase();
  if (lower.includes('not found')) {
    return '未找到本机 CLI 宿主，请先运行 native-host/scripts/install-win.bat（macOS 为 install-mac.sh）完成注册';
  }
  if (lower.includes('forbidden')) {
    return '本机宿主拒绝访问（扩展 ID 未匹配），请重新运行 install-win.bat（macOS 为 install-mac.sh）';
  }
  if (!msg) {
    return '本机 CLI 宿主已断开连接，请重试';
  }
  return `本机 CLI 宿主连接失败：${msg}`;
}

function failAllPending(reason: string): void {
  const err = new Error(reason);
  for (const [, pending] of oneShots) {
    clearTimeout(pending.timer);
    pending.reject(err);
  }
  oneShots.clear();

  for (const [, stream] of streams) {
    stream.reject(err);
  }
  streams.clear();
}

function ensurePort(): chrome.runtime.Port {
  if (port) {
    return port;
  }

  const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  nextPort.onMessage.addListener((raw: unknown) => {
    const msg = raw as HostReply;
    if (!msg || typeof msg !== 'object' || !('requestId' in msg)) {
      return;
    }

    const oneShot = oneShots.get(msg.requestId);
    if (oneShot) {
      oneShots.delete(msg.requestId);
      clearTimeout(oneShot.timer);
      if (msg.type === 'error') {
        oneShot.reject(new Error(msg.message));
      } else {
        oneShot.resolve(msg);
      }
      return;
    }

    const stream = streams.get(msg.requestId);
    if (!stream) {
      return;
    }

    if (msg.type === 'delta') {
      stream.resetWatchdog();
      stream.accumulated += msg.chunk;
      const cleanChunk = stripZeroWidthForWrite(msg.chunk);
      if (cleanChunk) {
        stream.onDelta(cleanChunk);
      }
    } else if (msg.type === 'done') {
      streams.delete(msg.requestId);
      const finalText = cleanModelOutput(msg.text || stream.accumulated);
      if (!finalText) {
        stream.reject(new Error('本机 CLI 未返回有效文本，请重试'));
      } else {
        void markCliVerified(stream.provider);
        stream.resolve(finalText);
      }
    } else if (msg.type === 'error') {
      streams.delete(msg.requestId);
      stream.reject(new Error(msg.message));
    }
  });

  nextPort.onDisconnect.addListener(() => {
    const rawErr = chrome.runtime.lastError?.message;
    port = null;
    failAllPending(formatNativeDisconnectError(rawErr));
  });

  port = nextPort;
  return nextPort;
}

function sendOneShot(payload: Record<string, unknown>, timeoutMs = 25000): Promise<HostReply> {
  const requestId = nextReqId();
  const activePort = ensurePort();

  return new Promise<HostReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (oneShots.delete(requestId)) {
        reject(new Error('本机 CLI 宿主响应超时'));
      }
    }, timeoutMs);

    oneShots.set(requestId, { resolve, reject, timer });
    try {
      activePort.postMessage({ ...payload, requestId });
    } catch (err) {
      oneShots.delete(requestId);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function detectNativeClis(): Promise<CliStatus[]> {
  const reply = await sendOneShot({ type: 'detect' }, 15000);
  if (reply.type !== 'detect_result') {
    throw new Error('宿主返回格式异常');
  }
  const verified = await loadVerifiedClis();
  return applyVerifiedStatus(reply.clis, verified);
}

export async function listNativeModels(provider: NativeProvider): Promise<NativeModelInfo[]> {
  const reply = await sendOneShot({ type: 'models', provider }, 35000);
  if (reply.type !== 'models_result') {
    throw new Error('宿主未返回模型列表');
  }
  return reply.models;
}

export async function warmNativeCli(provider: NativeProvider, model?: string): Promise<boolean> {
  const reply = await sendOneShot({ type: 'warm', provider, model: model || null }, 25000);
  return reply.type === 'warm_result' && reply.ok;
}

export interface StreamNativeParams {
  settings: Settings;
  text: string;
  replyContext?: string;
  contextKind?: 'reply' | 'quote';
  isPolish?: boolean;
  isRegenerate?: boolean;
  previousTranslation?: string;
  scene?: SceneKind;
  signal: AbortSignal;
  onDelta: (chunk: string) => void;
}

export function streamNativeTranslation({
  settings,
  text,
  replyContext,
  contextKind = 'reply',
  isPolish = false,
  isRegenerate = false,
  previousTranslation,
  scene = 'tweet',
  signal,
  onDelta,
}: StreamNativeParams): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  const requestId = nextReqId();
  const activePort = ensurePort();
  const system = buildSystemPrompt(settings.isPremium, isPolish, isRegenerate, scene);
  const prompt = buildUserPrompt(text, replyContext, contextKind, previousTranslation);

  return new Promise<string>((resolve, reject) => {
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    const clearWatchdog = () => {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
    };
    const resetWatchdog = () => {
      clearWatchdog();
      watchdog = setTimeout(() => {
        if (!streams.delete(requestId)) {
          return;
        }
        signal.removeEventListener('abort', onAbort);
        try {
          activePort.postMessage({ type: 'cancel', requestId });
        } catch {
          // Ignore port error during timeout
        }
        reject(new Error('本机 CLI 响应超时，请重试'));
      }, STREAM_IDLE_TIMEOUT_MS);
    };

    const onAbort = () => {
      clearWatchdog();
      streams.delete(requestId);
      try {
        activePort.postMessage({ type: 'cancel', requestId });
      } catch {
        // Ignore port error during abort
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    resetWatchdog();

    streams.set(requestId, {
      accumulated: '',
      provider: settings.nativeProvider,
      onDelta,
      resetWatchdog,
      resolve: (finalText) => {
        clearWatchdog();
        signal.removeEventListener('abort', onAbort);
        resolve(finalText);
      },
      reject: (err) => {
        clearWatchdog();
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    });

    try {
      activePort.postMessage({
        type: 'translate',
        requestId,
        provider: settings.nativeProvider,
        model: settings.nativeModel.trim() || null,
        system,
        prompt,
      });
    } catch (err) {
      clearWatchdog();
      streams.delete(requestId);
      signal.removeEventListener('abort', onAbort);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
