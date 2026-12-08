import { buildSystemPrompt, buildUserPrompt, cleanModelOutput, stripZeroWidthForWrite } from '../shared/prompt';
import type { SceneKind } from '../shared/types';
import { resolveChatCompletionsUrl } from '../shared/storage';
import type { Settings } from '../shared/types';

export interface SseLineState {
  buffer: string;
}

export type SseParsedItem =
  | { kind: 'delta'; text: string }
  | { kind: 'done' }
  | { kind: 'error'; message: string };

/**
 * Incrementally parses OpenAI-compatible SSE chunks across stream boundaries.
 */
export function parseSseChunk(chunk: string, state: SseLineState): SseParsedItem[] {
  state.buffer += chunk.replace(/\r\n/g, '\n');
  const items: SseParsedItem[] = [];

  let nlIndex: number;
  while ((nlIndex = state.buffer.indexOf('\n')) !== -1) {
    const line = state.buffer.slice(0, nlIndex).trim();
    state.buffer = state.buffer.slice(nlIndex + 1);
    if (!line || line.startsWith(':')) {
      continue;
    }
    if (!line.startsWith('data:')) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload) {
      continue;
    }
    if (payload === '[DONE]') {
      items.push({ kind: 'done' });
      continue;
    }
    try {
      const parsed = JSON.parse(payload) as {
        error?: { message?: string };
        choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
      };
      if (parsed.error?.message) {
        items.push({ kind: 'error', message: parsed.error.message });
        continue;
      }
      const deltaText = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content;
      if (typeof deltaText === 'string' && deltaText.length > 0) {
        items.push({ kind: 'delta', text: deltaText });
      }
    } catch {
      // Ignore malformed trailing SSE heartbeat fragments
    }
  }

  return items;
}

export function formatApiError(status: number, bodyText: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string }; message?: string };
    detail = parsed.error?.message || parsed.message || '';
  } catch {
    detail = bodyText.trim().slice(0, 140);
  }
  if (status === 401 || status === 403) {
    return `API Key 无效或无权限（${status}），请检查设置里的密钥`;
  }
  if (status === 404) {
    return `接口地址或模型名称不存在（404）${detail ? `：${detail}` : ''}`;
  }
  if (status === 429) {
    return `请求过于频繁或账户余额/配额不足（429）${detail ? `：${detail}` : ''}`;
  }
  return `接口请求失败（HTTP ${status}）${detail ? `：${detail}` : ''}`;
}

export interface StreamOpenAiParams {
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

export async function streamOpenAiTranslation({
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
}: StreamOpenAiParams): Promise<string> {
  if (!settings.apiKey.trim()) {
    throw new Error('请先点击右上角扩展图标，填入 API Key（如 DeepSeek）或切换本机 CLI');
  }
  const url = resolveChatCompletionsUrl(settings.apiBaseUrl);
  const model = settings.apiModel.trim() || 'deepseek-flash';
  const system = buildSystemPrompt(settings.isPremium, isPolish, isRegenerate, scene);
  const userPrompt = buildUserPrompt(text, replyContext, contextKind, previousTranslation);
  const temperature = isRegenerate && !isPolish ? 0.8 : 0.55;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model,
      stream: true,
      temperature,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(formatApiError(response.status, errText));
  }

  const contentType = response.headers.get('content-type') || '';
  if (!response.body || contentType.includes('application/json')) {
    const json = (await response.json()) as {
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string } }>;
    };
    if (json.error?.message) {
      throw new Error(json.error.message);
    }
    const full = cleanModelOutput(json.choices?.[0]?.message?.content || '');
    if (!full) {
      throw new Error('模型返回内容为空，请重试');
    }
    onDelta(full);
    return full;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const sseState: SseLineState = { buffer: '' };
  let accumulated = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const chunk = decoder.decode(value, { stream: true });
    const items = parseSseChunk(chunk, sseState);
    for (const item of items) {
      if (item.kind === 'error') {
        throw new Error(item.message);
      }
      if (item.kind === 'delta') {
        accumulated += item.text;
        const cleanChunk = stripZeroWidthForWrite(item.text);
        if (cleanChunk) {
          onDelta(cleanChunk);
        }
      }
    }
  }

  const tail = decoder.decode();
  if (tail) {
    for (const item of parseSseChunk(`${tail}\n`, sseState)) {
      if (item.kind === 'error') {
        throw new Error(item.message);
      }
      if (item.kind === 'delta') {
        accumulated += item.text;
        const cleanChunk = stripZeroWidthForWrite(item.text);
        if (cleanChunk) {
          onDelta(cleanChunk);
        }
      }
    }
  }

  const finalText = cleanModelOutput(accumulated);
  if (!finalText) {
    throw new Error('模型未返回有效文本，请重试');
  }
  return finalText;
}

export async function testOpenAiConnection(settings: Settings): Promise<{ model: string; latencyMs: number }> {
  if (!settings.apiKey.trim()) {
    throw new Error('请先填写 API Key');
  }
  const url = resolveChatCompletionsUrl(settings.apiBaseUrl);
  const model = settings.apiModel.trim() || 'deepseek-flash';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const start = Date.now();

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(formatApiError(response.status, errText));
    }
    return { model, latencyMs: Date.now() - start };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('连接超时（15 秒），请检查网络或接口地址');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
