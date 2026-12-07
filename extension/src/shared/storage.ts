import { DEFAULT_SETTINGS, type Settings } from './types';

const STORAGE_KEY = 'sayonx_settings_v1';

export async function loadSettings(): Promise<Settings> {
  const result = await chrome.storage.local.get([STORAGE_KEY]);
  const raw = result[STORAGE_KEY];
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SETTINGS };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...(raw as Partial<Settings>),
  };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings();
  const next: Settings = {
    ...current,
    ...patch,
    apiBaseUrl: (patch.apiBaseUrl ?? current.apiBaseUrl).trim(),
    apiKey: (patch.apiKey ?? current.apiKey).trim(),
    apiModel: (patch.apiModel ?? current.apiModel).trim() || DEFAULT_SETTINGS.apiModel,
    nativeModel: (patch.nativeModel ?? current.nativeModel).trim(),
  };
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

/**
 * Normalizes an OpenAI-compatible base URL into the exact `/chat/completions` endpoint.
 * Plain `http://` is rejected (API Key would travel unencrypted) except loopback
 * gateways, where traffic never leaves the machine.
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('请先填写 API 接口地址');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('API 接口地址格式无效，请以 https:// 或 http:// 开头');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('API 接口地址只支持 http:// 或 https://');
  }
  const isLoopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol === 'http:' && !isLoopback) {
    throw new Error('API 接口地址请使用 https://（明文 http 会导致 API Key 被窃听）；本机网关可用 http://127.0.0.1 或 http://localhost');
  }
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  if (trimmed.endsWith('/v1')) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

/**
 * Origin pattern (`https://api.example.com/*`) covering a chat-completions base URL,
 * used for runtime host-permission requests.
 */
export function originPatternForBaseUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  return `${parsed.protocol}//${parsed.host}/*`;
}
