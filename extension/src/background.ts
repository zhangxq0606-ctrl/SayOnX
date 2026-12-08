import {
  detectNativeClis,
  listNativeModels,
  streamNativeTranslation,
  warmNativeCli,
} from './providers/native';
import { streamOpenAiTranslation, testOpenAiConnection } from './providers/openai';
import { loadSettings, originPatternForBaseUrl, saveSettings } from './shared/storage';
import type { PopupRequest, PopupResponse, TranslatePortEvent, TranslatePortRequest } from './shared/types';

function providerDisplayName(provider: string): string {
  if (provider === 'codex') return 'Codex';
  if (provider === 'antigravity') return 'Antigravity';
  return 'OpenCode';
}

/**
 * Settings requests are only answered for extension-owned pages (popup / options).
 * Content scripts must not receive the stored API key.
 */
function isOwnExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && !sender.url?.startsWith('https://');
}

/**
 * Pre-flight check that the extension may fetch from the configured API origin
 * (granted at popup save time via chrome.permissions.request).
 */
async function hasApiHostPermission(baseUrl: string): Promise<boolean> {
  const origin = originPatternForBaseUrl(baseUrl);
  if (!origin) {
    return false;
  }
  try {
    return await chrome.permissions.contains({ origins: [origin] });
  } catch {
    return false;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sayonx-stream') {
    return;
  }

  const activeControllers = new Map<string, AbortController>();

  const safePost = (event: TranslatePortEvent): void => {
    try {
      port.postMessage(event);
    } catch {
      // Port already disconnected
    }
  };

  port.onDisconnect.addListener(() => {
    for (const controller of activeControllers.values()) {
      controller.abort();
    }
    activeControllers.clear();
  });

  port.onMessage.addListener(async (msg: TranslatePortRequest) => {
    if (msg.type === 'cancel') {
      const controller = activeControllers.get(msg.requestId);
      if (controller) {
        controller.abort();
        activeControllers.delete(msg.requestId);
      }
      return;
    }

    if (msg.type !== 'translate') {
      return;
    }

    const controller = new AbortController();
    activeControllers.set(msg.requestId, controller);
    safePost({ type: 'started', requestId: msg.requestId });

    try {
      let settings = await loadSettings();
      const onDelta = (chunk: string) => {
        if (!controller.signal.aborted) {
          safePost({ type: 'delta', requestId: msg.requestId, text: chunk });
        }
      };

      let finalText: string;
      let notice: string | undefined;

      // Cold-start auto-detection: if API mode has no Key yet, check if a ready local CLI exists.
      if (settings.mode === 'api' && !settings.apiKey.trim()) {
        try {
          const clis = await detectNativeClis();
          const preferredOrder = ['codex', 'opencode', 'antigravity'] as const;
          const readyCli = preferredOrder
            .map((k) => clis.find((c) => c.kind === k))
            .find((c) => c && c.installed && c.login === 'ready');
          if (readyCli) {
            settings = await saveSettings({ mode: 'native', nativeProvider: readyCli.kind });
            notice = `未配置 API Key，已自动切用本机 ${providerDisplayName(readyCli.kind)}`;
          }
        } catch {
          // Local host not installed; fall through to standard API Key prompt
        }
      }

      if (settings.mode === 'native') {
        try {
          finalText = await streamNativeTranslation({
            settings,
            text: msg.text,
            replyContext: msg.replyContext,
            contextKind: msg.contextKind,
            isPolish: msg.isPolish,
            isRegenerate: msg.isRegenerate,
            previousTranslation: msg.previousTranslation,
            scene: msg.scene,
            signal: controller.signal,
            onDelta,
          });
        } catch (nativeErr) {
          if (controller.signal.aborted) {
            return;
          }
          const canFallback = settings.fallbackToApi && Boolean(settings.apiKey.trim());
          if (!canFallback) {
            throw nativeErr;
          }
          if (!(await hasApiHostPermission(settings.apiBaseUrl))) {
            throw new Error('API 兜底所需接口权限未授予：请在扩展弹窗里重新保存一次 API 设置并允许访问接口域名');
          }
          finalText = await streamOpenAiTranslation({
            settings,
            text: msg.text,
            replyContext: msg.replyContext,
            contextKind: msg.contextKind,
            isPolish: msg.isPolish,
            isRegenerate: msg.isRegenerate,
            previousTranslation: msg.previousTranslation,
            scene: msg.scene,
            signal: controller.signal,
            onDelta,
          });
          notice = `${providerDisplayName(settings.nativeProvider)} 暂不可用，本次已自动切用 API Key 转换`;
        }
      } else {
        if (!(await hasApiHostPermission(settings.apiBaseUrl))) {
          throw new Error('API 接口权限未授予：请点击扩展图标，重新「保存设置」并在弹窗中允许访问接口域名');
        }
        finalText = await streamOpenAiTranslation({
          settings,
          text: msg.text,
          replyContext: msg.replyContext,
          contextKind: msg.contextKind,
          isPolish: msg.isPolish,
          isRegenerate: msg.isRegenerate,
          previousTranslation: msg.previousTranslation,
          scene: msg.scene,
          signal: controller.signal,
          onDelta,
        });
      }

      if (!controller.signal.aborted) {
        safePost({ type: 'done', requestId: msg.requestId, text: finalText, notice });
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      safePost({ type: 'error', requestId: msg.requestId, message });
    } finally {
      activeControllers.delete(msg.requestId);
    }
  });
});

chrome.runtime.onMessage.addListener((req: PopupRequest, sender, sendResponse: (res: PopupResponse) => void) => {
  (async () => {
    if (!isOwnExtensionPage(sender)) {
      sendResponse({ ok: false, error: '设置访问被拒绝：仅扩展自身页面可读取配置' });
      return;
    }
    if (req.type === 'get_settings') {
      const data = await loadSettings();
      sendResponse({ ok: true, data });
      return;
    }
    if (req.type === 'save_settings') {
      const data = await saveSettings(req.patch);
      sendResponse({ ok: true, data });
      return;
    }
    if (req.type === 'test_api') {
      const settings = req.settings ?? (await loadSettings());
      const result = await testOpenAiConnection(settings);
      sendResponse({ ok: true, data: result });
      return;
    }
    if (req.type === 'detect_native') {
      const clis = await detectNativeClis();
      sendResponse({ ok: true, data: clis });
      return;
    }
    if (req.type === 'list_native_models') {
      const models = await listNativeModels(req.provider);
      sendResponse({ ok: true, data: models });
      return;
    }
    if (req.type === 'warm_native') {
      const ok = await warmNativeCli(req.provider, req.model);
      sendResponse({ ok: true, data: { ok } });
      return;
    }
    sendResponse({ ok: false, error: '未知请求类型' });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });

  return true;
});
