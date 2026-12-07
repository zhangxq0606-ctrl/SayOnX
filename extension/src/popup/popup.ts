import { originPatternForBaseUrl } from '../shared/storage';
import type {
  BackendMode,
  CliStatus,
  NativeModelInfo,
  NativeProvider,
  PopupRequest,
  PopupResponse,
  Settings,
} from '../shared/types';

function sendPopupMessage<T>(req: PopupRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(req, (res: PopupResponse<T> | undefined) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!res || !res.ok) {
        reject(new Error(res?.error || '操作失败'));
        return;
      }
      resolve(res.data as T);
    });
  });
}

const ALL_CLIS: NativeProvider[] = ['codex', 'antigravity', 'opencode'];

const modeNativeBtn = document.getElementById('mode-native') as HTMLButtonElement;
const modeApiBtn = document.getElementById('mode-api') as HTMLButtonElement;
const nativePanel = document.getElementById('native-panel') as HTMLElement;
const apiPanel = document.getElementById('api-panel') as HTMLElement;
const cliStatusList = document.getElementById('cli-status-list') as HTMLElement;
const detectCliBtn = document.getElementById('detect-cli-btn') as HTMLButtonElement;
const loadModelsBtn = document.getElementById('load-models-btn') as HTMLButtonElement;
const nativeModelInput = document.getElementById('native-model') as HTMLInputElement;
const nativeModelList = document.getElementById('native-model-list') as HTMLDataListElement;
const apiBaseUrlInput = document.getElementById('api-base-url') as HTMLInputElement;
const apiKeyInput = document.getElementById('api-key') as HTMLInputElement;
const apiModelInput = document.getElementById('api-model') as HTMLInputElement;
const presetDeepSeekBtn = document.getElementById('preset-deepseek') as HTMLButtonElement;
const toggleKeyBtn = document.getElementById('toggle-key') as HTMLButtonElement;
const fallbackApiInput = document.getElementById('fallback-api') as HTMLInputElement;
const fallbackDesc = document.getElementById('fallback-desc') as HTMLElement;
const limit280Btn = document.getElementById('limit-280') as HTMLButtonElement;
const limitUnlimitedBtn = document.getElementById('limit-unlimited') as HTMLButtonElement;
const shortcutInput = document.getElementById('shortcut-enabled') as HTMLInputElement;
const statusBanner = document.getElementById('status-banner') as HTMLElement;
const testBtn = document.getElementById('test-btn') as HTMLButtonElement;
const saveBtn = document.getElementById('save-btn') as HTMLButtonElement;

const DETECT_CACHE_KEY = 'sayonx_cli_detect_cache_v1';
const DETECT_CACHE_TTL_MS = 60_000;

let currentMode: BackendMode = 'native';
let selectedCli: NativeProvider = 'codex';
let isPremium = false;
let detectedMap = new Map<NativeProvider, CliStatus>();
let hasDetectedCli = false;
let lastWarmedProvider: NativeProvider | null = null;
let lastWarmedModel = '';

function cliDisplayName(kind: NativeProvider): string {
  if (kind === 'codex') return 'Codex';
  if (kind === 'antigravity') return 'Antigravity';
  return 'OpenCode';
}

function formatCliVersion(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:codex-cli|codex|opencode|antigravity|agy)\s+/i, '')
    .replace(/^v(?=\d)/i, '')
    .slice(0, 18);
}

function setBanner(text: string | null, tone: 'info' | 'ok' | 'warn' | 'error' = 'info'): void {
  if (!text) {
    statusBanner.classList.add('hidden');
    statusBanner.textContent = '';
    return;
  }
  statusBanner.textContent = text;
  statusBanner.dataset.tone = tone;
  statusBanner.classList.remove('hidden');
}

function formatActionableError(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('free usage limit')) {
    return '免费模型额度已用完，请换模型、切 Codex 或开启 API 兜底';
  }
  if (raw.includes('Authentication required') || raw.includes('未登录')) {
    return `${cliDisplayName(selectedCli)} 未登录，请在终端登录后重试或切换其他 CLI`;
  }
  return raw;
}

function updateToggleDescs(): void {
  const hasKey = apiKeyInput.value.trim().length > 0;
  fallbackDesc.textContent = hasKey ? '· 已配 Key' : '· 需配 Key';
}

/**
 * Ensures the extension holds host permission for the configured API endpoint origin.
 * Called from user gestures (save / test buttons); failure never throws — it surfaces
 * a banner message and returns false so callers can abort the API-mode action.
 */
async function ensureApiHostPermission(baseUrl: string): Promise<boolean> {
  const origin = originPatternForBaseUrl(baseUrl);
  if (!origin) {
    setBanner('接口地址格式无效，无法申请访问权限', 'error');
    return false;
  }
  try {
    const granted = await chrome.permissions.request({ origins: [origin] });
    if (granted) {
      return true;
    }
  } catch {
    // request() rejects when not triggered by a user gesture or pattern unsupported;
    // fall through to the generic message below.
  }
  setBanner(`未授权访问 ${origin}，API 模式无法请求该接口。可在浏览器扩展详情页「网站访问权限」中手动放开，或改用 https://api.deepseek.com 等预设地址`, 'error');
  return false;
}

function updatePremiumUi(next: boolean): void {
  isPremium = next;
  limit280Btn.setAttribute('aria-checked', String(!isPremium));
  limitUnlimitedBtn.setAttribute('aria-checked', String(isPremium));
}

function collectDraftSettings(): Settings {
  return {
    mode: currentMode,
    apiBaseUrl: apiBaseUrlInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
    apiModel: apiModelInput.value.trim() || 'deepseek-flash',
    nativeProvider: selectedCli,
    nativeModel: nativeModelInput.value.trim(),
    fallbackToApi: fallbackApiInput.checked,
    isPremium,
    shortcutEnabled: shortcutInput.checked,
  };
}

function renderCliOptions(): void {
  cliStatusList.replaceChildren();
  for (const kind of ALL_CLIS) {
    const status = detectedMap.get(kind);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cli-option';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(selectedCli === kind));

    const left = document.createElement('div');
    left.className = 'cli-left';

    const led = document.createElement('span');
    led.className = 'cli-led';

    const nameEl = document.createElement('span');
    nameEl.className = 'cli-name';
    nameEl.textContent = cliDisplayName(kind);

    left.append(led, nameEl);

    if (status?.version) {
      const formattedVer = formatCliVersion(status.version);
      if (formattedVer) {
        const verEl = document.createElement('span');
        verEl.className = 'cli-ver';
        verEl.textContent = formattedVer;
        left.appendChild(verEl);
      }
    }

    const statusEl = document.createElement('span');
    statusEl.className = 'cli-status';
    const dot = document.createElement('span');
    dot.className = 'cli-dot';
    const statusText = document.createElement('span');

    if (!status) {
      statusText.textContent = hasDetectedCli ? 'N/A' : 'SCAN';
      statusEl.classList.add('cli-status--muted');
    } else if (!status.installed) {
      statusText.textContent = 'OFF';
      statusEl.classList.add('cli-status--muted');
    } else if (status.login === 'ready') {
      statusText.textContent = 'READY';
      statusEl.classList.add('cli-status--ok');
    } else if (status.login === 'needsLogin') {
      statusText.textContent = 'LOGIN';
      statusEl.classList.add('cli-status--err');
    } else {
      statusText.textContent = 'VERIFY';
      statusEl.classList.add('cli-status--warn');
    }

    statusEl.append(dot, statusText);
    btn.append(left, statusEl);

    btn.addEventListener('click', () => {
      if (selectedCli === kind) {
        return;
      }
      selectedCli = kind;
      nativeModelInput.value = '';
      nativeModelList.replaceChildren();
      renderCliOptions();
      void savePatchUnchecked({ nativeProvider: selectedCli, nativeModel: '' });
    });

    cliStatusList.appendChild(btn);
  }
}

async function savePatch(patch: Partial<Settings>, announce = true): Promise<Settings> {
  const saved = await sendPopupMessage<Settings>({ type: 'save_settings', patch });
  if (announce) {
    setBanner('SAVED // 设置已保存', 'ok');
  }
  return saved;
}

/**
 * Saves a settings patch that does not affect API connectivity (mode / CLI / toggles).
 */
function savePatchUnchecked(patch: Partial<Settings>): Promise<Settings> {
  return sendPopupMessage<Settings>({ type: 'save_settings', patch });
}

function updateModeUi(mode: BackendMode): void {
  currentMode = mode;
  modeNativeBtn.setAttribute('aria-selected', String(mode === 'native'));
  modeApiBtn.setAttribute('aria-selected', String(mode === 'api'));
  nativePanel.classList.toggle('hidden', mode !== 'native');
  apiPanel.classList.toggle('hidden', mode !== 'api');
  testBtn.textContent = mode === 'native' ? '预热测试' : '测试连接';

  if (mode === 'native' && !hasDetectedCli) {
    void runCliDetection();
  }
}

function applyDetectedClis(clis: CliStatus[]): void {
  hasDetectedCli = true;
  detectedMap = new Map(clis.map((c) => [c.kind, c]));
  renderCliOptions();
  const cur = detectedMap.get(selectedCli);
  if (cur && !cur.installed) {
    setBanner(`未检测到 ${cliDisplayName(selectedCli)}，请点选其他可用 CLI`, 'warn');
  } else {
    setBanner(null);
  }
}

async function readDetectCache(): Promise<CliStatus[] | null> {
  try {
    const store = chrome.storage?.session;
    if (!store) {
      return null;
    }
    const res = await store.get([DETECT_CACHE_KEY]);
    const entry = res[DETECT_CACHE_KEY] as { at?: number; clis?: CliStatus[] } | undefined;
    if (entry && typeof entry.at === 'number' && Array.isArray(entry.clis)) {
      if (Date.now() - entry.at < DETECT_CACHE_TTL_MS) {
        return entry.clis;
      }
    }
  } catch {
    // Ignore session storage unavailability
  }
  return null;
}

async function writeDetectCache(clis: CliStatus[]): Promise<void> {
  try {
    const store = chrome.storage?.session;
    if (store) {
      await store.set({ [DETECT_CACHE_KEY]: { at: Date.now(), clis } });
    }
  } catch {
    // Ignore session storage errors
  }
}

async function runCliDetection(forceRefresh = false): Promise<void> {
  if (!forceRefresh) {
    const cached = await readDetectCache();
    if (cached) {
      applyDetectedClis(cached);
      return;
    }
  }

  detectCliBtn.disabled = true;
  detectCliBtn.textContent = '检测中...';
  try {
    const clis = await sendPopupMessage<CliStatus[]>({ type: 'detect_native' });
    applyDetectedClis(clis);
    void writeDetectCache(clis);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setBanner(formatActionableError(msg), 'error');
  } finally {
    detectCliBtn.disabled = false;
    detectCliBtn.textContent = '重检';
  }
}

modeNativeBtn.addEventListener('click', () => {
  updateModeUi('native');
  void savePatchUnchecked({ mode: 'native' });
});

modeApiBtn.addEventListener('click', () => {
  updateModeUi('api');
  setBanner(null);
  void savePatchUnchecked({ mode: 'api' });
});

detectCliBtn.addEventListener('click', () => void runCliDetection(true));

loadModelsBtn.addEventListener('click', async () => {
  loadModelsBtn.disabled = true;
  loadModelsBtn.textContent = '读取中...';
  setBanner(`正在读取 ${cliDisplayName(selectedCli)} 模型...`, 'info');
  try {
    const models = await sendPopupMessage<NativeModelInfo[]>({
      type: 'list_native_models',
      provider: selectedCli,
    });
    nativeModelList.replaceChildren();
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.label = m.label === m.id ? m.id : m.label;
      nativeModelList.appendChild(opt);
    }
    setBanner(`OK // 已加载 ${models.length} 个模型，点击输入框右侧选择`, 'ok');
    nativeModelInput.focus();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setBanner(formatActionableError(msg), 'error');
  } finally {
    loadModelsBtn.disabled = false;
    loadModelsBtn.textContent = '读取列表';
  }
});

presetDeepSeekBtn.addEventListener('click', () => {
  apiBaseUrlInput.value = 'https://api.deepseek.com';
  apiModelInput.value = 'deepseek-flash';
  setBanner('已填入 DeepSeek，填好 Key 后点「测试连接」', 'info');
});

toggleKeyBtn.addEventListener('click', () => {
  const show = apiKeyInput.type === 'password';
  apiKeyInput.type = show ? 'text' : 'password';
  toggleKeyBtn.textContent = show ? '隐藏' : '显示';
});

apiKeyInput.addEventListener('input', updateToggleDescs);

for (const el of [fallbackApiInput, shortcutInput]) {
  el.addEventListener('change', () => {
    updateToggleDescs();
    void savePatchUnchecked(
      {
        fallbackToApi: fallbackApiInput.checked,
        shortcutEnabled: shortcutInput.checked,
      },
    );
  });
}

for (const btn of [limit280Btn, limitUnlimitedBtn]) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.premium === 'true';
    if (next === isPremium) {
      return;
    }
    updatePremiumUi(next);
    void savePatchUnchecked({ isPremium });
  });
}

saveBtn.addEventListener('click', async () => {
  saveBtn.disabled = true;
  try {
    const draft = collectDraftSettings();
    if (draft.mode === 'api' && !(await ensureApiHostPermission(draft.apiBaseUrl))) {
      return;
    }
    const saved = await savePatch(draft, true);
    const nativeChanged =
      saved.nativeProvider !== lastWarmedProvider || saved.nativeModel !== lastWarmedModel;
    if (saved.mode === 'native' && nativeChanged) {
      lastWarmedProvider = saved.nativeProvider;
      lastWarmedModel = saved.nativeModel;
      void sendPopupMessage({
        type: 'warm_native',
        provider: saved.nativeProvider,
        model: saved.nativeModel || undefined,
      }).catch(() => {});
    }
  } catch (err) {
    setBanner(formatActionableError(err instanceof Error ? err.message : String(err)), 'error');
  } finally {
    saveBtn.disabled = false;
  }
});

testBtn.addEventListener('click', async () => {
  testBtn.disabled = true;
  const draft = collectDraftSettings();
  try {
    if (draft.mode === 'api' && !(await ensureApiHostPermission(draft.apiBaseUrl))) {
      return;
    }
    if (draft.mode === 'native') {
      testBtn.textContent = '预热中...';
      setBanner(`正在预热 ${cliDisplayName(draft.nativeProvider)}...`, 'info');
      const res = await sendPopupMessage<{ ok: boolean }>({
        type: 'warm_native',
        provider: draft.nativeProvider,
        model: draft.nativeModel || undefined,
      });
      if (!res.ok) {
        throw new Error(`${cliDisplayName(draft.nativeProvider)} 预热失败，请确认本机已安装并登录`);
      }
      await savePatchUnchecked(draft);
      setBanner(`OK // ${cliDisplayName(draft.nativeProvider)} 已预热并保存`, 'ok');
      return;
    }

    testBtn.textContent = '测试中...';
    setBanner('正在测试 API 连通性...', 'info');
    const res = await sendPopupMessage<{ model: string; latencyMs: number }>({
      type: 'test_api',
      settings: draft,
    });
    await savePatchUnchecked(draft);
    setBanner(`OK // ${res.model} · ${res.latencyMs}ms（已保存）`, 'ok');
  } catch (err) {
    setBanner(formatActionableError(err instanceof Error ? err.message : String(err)), 'error');
  } finally {
    testBtn.disabled = false;
    testBtn.textContent = currentMode === 'native' ? '预热测试' : '测试连接';
  }
});

renderCliOptions();

void sendPopupMessage<Settings>({ type: 'get_settings' })
  .then((s) => {
    selectedCli = s.nativeProvider;
    lastWarmedProvider = s.nativeProvider;
    lastWarmedModel = s.nativeModel;
    apiBaseUrlInput.value = s.apiBaseUrl;
    apiKeyInput.value = s.apiKey;
    apiModelInput.value = s.apiModel;
    nativeModelInput.value = s.nativeModel;
    fallbackApiInput.checked = s.fallbackToApi;
    updatePremiumUi(s.isPremium);
    shortcutInput.checked = s.shortcutEnabled;
    updateToggleDescs();
    renderCliOptions();
    updateModeUi(s.mode);
  })
  .catch((err) => {
    setBanner(formatActionableError(err instanceof Error ? err.message : String(err)), 'error');
  });
