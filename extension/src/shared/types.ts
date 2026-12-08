export type BackendMode = 'api' | 'native';

export type NativeProvider = 'codex' | 'antigravity' | 'opencode';

/**
 * Translation scene marker: timeline post/reply composer, outgoing DM composer,
 * or incoming DM message being read (read direction translates into Chinese).
 */
export type SceneKind = 'tweet' | 'dm-compose' | 'dm-read';

export interface Settings {
  mode: BackendMode;
  apiBaseUrl: string;
  apiKey: string;
  apiModel: string;
  nativeProvider: NativeProvider;
  nativeModel: string;
  fallbackToApi: boolean;
  isPremium: boolean;
  shortcutEnabled: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  mode: 'api',
  apiBaseUrl: 'https://api.deepseek.com',
  apiKey: '',
  apiModel: 'deepseek-flash',
  nativeProvider: 'codex',
  nativeModel: '',
  fallbackToApi: true,
  isPremium: false,
  shortcutEnabled: true,
};

export type TranslatePortRequest =
  | {
      type: 'translate';
      requestId: string;
      text: string;
      replyContext?: string;
      contextKind?: 'reply' | 'quote';
      isPolish?: boolean;
      isRegenerate?: boolean;
      previousTranslation?: string;
      scene?: SceneKind;
    }
  | {
      type: 'cancel';
      requestId: string;
    };

export type TranslatePortEvent =
  | { type: 'started'; requestId: string }
  | { type: 'delta'; requestId: string; text: string }
  | { type: 'done'; requestId: string; text: string; notice?: string }
  | { type: 'error'; requestId: string; message: string };

export interface CliStatus {
  kind: NativeProvider;
  installed: boolean;
  path: string | null;
  version: string | null;
  login: 'ready' | 'needsLogin' | 'unknown' | 'missing';
}

export interface NativeModelInfo {
  id: string;
  label: string;
}

export type PopupRequest =
  | { type: 'get_settings' }
  | { type: 'save_settings'; patch: Partial<Settings> }
  | { type: 'test_api'; settings?: Settings }
  | { type: 'detect_native' }
  | { type: 'list_native_models'; provider: NativeProvider }
  | { type: 'warm_native'; provider: NativeProvider; model?: string };

export interface PopupResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export type BridgeWriteMode = 'backup' | 'stream' | 'commit' | 'restore';

export interface BridgeWriteDetail {
  rid: string;
  backupKey: string;
  mode: BridgeWriteMode;
  text: string;
  backupIfMissing?: boolean;
}

export interface BridgeAckDetail {
  rid: string;
  ok: boolean;
  usedFallback?: boolean;
  err?: string;
}

export interface BridgeClearDetail {
  backupKey: string;
}
