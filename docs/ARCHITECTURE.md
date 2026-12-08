# SayOnX 架构

## 路线选择与证据

- 当前首选及状态（待验证／已验证）：**Chrome/Edge MV3 扩展（TypeScript）+ 双通道统一模型客户端（扩展直连 OpenAI 兼容 HTTPS 接口 / Chrome Native Messaging 托管净室 Rust 宿主调度 Codex · Antigravity · OpenCode）**（状态：**船长已确认方向，待实施与实测验证**）。
- 主要备选及不采用原因：
  - **本地 HTTP/SSE 常驻守护进程（`127.0.0.1`）+ 系统托盘**：需处理端口占用、开机自启或手动启停及托盘运维；对于单纯在浏览器发推的场景，Chrome Native Messaging 由浏览器按需无感拉起并随关闭退出，零端口、零跨域、零托盘心智负担。
  - **Node.js / TypeScript 重写本地桥接**：虽前后端同语言，但普通用户需预装 Node 运行时，分发单文件体验不如 Rust 原生可执行程序干净。
  - **仅保留 API Key 直连**：丢失「零成本复用本机 CLI 额度」的核心诉求，也削弱个人工程作品的差异化深度。
  - **直接复用 `podcast-desk` 现有 `agents.rs` 源码**：`podcast-desk` 受上游 `AGPL-3.0-only` 约束，直接拷贝会导致本仓库无法采用 `MIT` 协议；且本项目仅需 3 家可池化 CLI + stdio 协议，净室重写体积更轻、包袱更小。
- 关键依据与来源：
  - **X 编辑器写入机制**：结合 `alchaincyf/flip-for-x`（MIT）与 2026-12-02 船长真实 Chrome `x.com` 实测：X 新版前端已将发帖/回复框迁移至原生 `<textarea>`（`defaultValue` + `onInput`，移除 `tweetTextarea_0` 与 `toolBar` 测试属性），主路径通过 `"world": "MAIN"` 调用 `HTMLTextAreaElement.prototype.value` setter + `InputEvent` 同步状态并备份原文本；同时保留 Draft.js `EditorState`（`__reactFiber`）与 `ContentState` 备份逻辑兼容旧版分支；
  - **Native Messaging 工程规范**：核自 Chrome / Edge 官方文档、Chromium `native_process_launcher_win.cc` / `native_message_process_host.cc` 及 `native_messaging` / `tokio::io::stdin` 文档：Host 须保持 `SUBSYSTEM:CONSOLE`（Chrome 115+ 隐藏拉起 `.exe`，避免 `.cmd` 闪黑窗）、用专用阻塞读线程读 4 字节原生序长度头避开 `tokio::io::stdin` 退出阻塞、专用写线程独占 `stdout`、收到 EOF 后 2 秒内强杀子进程树退出；
  - **CLI 公开线协议与本机工具链**：核自 ACP v1 Schema（`agentclientprotocol.com`）、Codex `app-server` 源码协议及本机实测：`codex-cli 0.170.0`、`agy.exe`、`opencode 2.4.3`、`rustc 1.98.1`、`node v25.2.1`、Chrome/Edge `158` 均已就绪；ACP 必须带 `"jsonrpc":"2.0"` 且模型切换统一走 `session/set_config_option`，Codex 线上省略 `"jsonrpc":"2.0"`。
- 决定性未知与验证方式：
  1. **X 线上编辑器交互闭环（已实测通过）**：2026-12-02 船长已在真实 Chrome `x.com` 实测确认新版 `<textarea>` 按钮注入、流式写回与「还原中文」正常。
  2. **Chrome 158 + Edge 158 下 Native Messaging 固定扩展 ID 联调（Windows 已实测，macOS 已完成宿主与清单注册实测）**：在宿主落地后实测 `"key"` 固定 ID（`icphdjpgoejfabfckjnlcphgopogfpgo`）、`install-win.ps1` 注册表项与 `install-mac.sh` 清单写入、无黑窗拉起、EOF 2 秒内进程树回收及 `agy` 真实版本与登录态探测；剩余待办仅为在真实 Chrome `x.com` 页面点击验收。

## 当前技术基线

> 当前处于 `bootstrap` 阶段：已完成阶段 1（`extension/` MV3 扩展）与阶段 2（`native-host/` MIT 净室 Rust Native Messaging 宿主及 Windows / macOS Chrome·Edge 注册脚本）；扩展 API Key 通道已在真实 Chrome `x.com` 验证通过，Rust 宿主在 Windows 与 macOS（Apple Silicon）均完成管道实测：`Codex` / `OpenCode` 流式正常、EOF 后进程树在 0.05 秒内回收（macOS）／543ms（Windows），`Antigravity` 在 macOS 返回服务端地区限制、在 Windows 返回预期 `Authentication required`，待船长在真实 Chrome `x.com` 点击验收本机 CLI 模式后进入阶段 3 收口。

- **Windows 已实测工具链**：`rustc 1.98.1`、`cargo 1.98.1`、`node v25.2.1`、`npm 11.6.2`；Chrome 与 Edge `158`；`codex-cli 0.170.0`、`agy.exe`（位于 `%LOCALAPPDATA%\agy\bin\agy.exe`）、`opencode 2.4.3`。
- **macOS 已实测工具链（2026-12-03，Apple Silicon / macOS 15.8）**：`rustc 1.100.0`、`cargo 1.100.0`、`node v24.21.0`（nvm）、Homebrew 位于 `/opt/homebrew`；`codex-cli 0.170.0`、`agy 1.5.18`、`opencode v2.4.3`；系统代理 `scutil` 检出 `127.0.0.1:7897` 并注入子进程。

## 系统边界与数据流

```text
[x.com 页面主世界 (world: MAIN)]
  bridge.js
  (读 __reactFiber / 备份原 ContentState / 调 EditorState.set|push + onChange)
        ▲  CustomEvent（带 requestId 回执）
        ▼
[x.com 内容脚本隔离世界]
  content.js + content.css
  (MutationObserver 30ms 防抖扫描输入框 / 注入「译·还原·重写」按钮 / 防竞态与剪贴板兜底)
        ▲  chrome.runtime.sendMessage / Port 流式消息
        ▼
[Chrome MV3 Service Worker]
  background.js + chrome.storage.local（含固定 "key" 确定扩展 ID）
        │
        ├──[模式 A：API Key 直连]──► OpenAI 兼容 / DeepSeek HTTPS SSE
        │
        └──[模式 B：本机 CLI 额度]──► chrome.runtime.connectNative（4B 原生序长度头 + UTF-8 JSON）
                                          ▼
                                    [sayonx-host.exe（Rust，Console 子系统）]
                                      ├── 专用阻塞读线程（stdin EOF 判退）+ 专用写线程（stdout 独占 <1MB）
                                      ├── 进程池与会话预热（Codex app-server / ACP: agy · opencode）
                                      └── 空临时目录 + 禁用工具隔离 + Windows 进程树清理
```

**第一条端到端最小垂直切片（先验扩展闭环，再接宿主）**：
建立 MV3 扩展骨架（含确定性 `"key"` 与 `bridge.js`/`content.js`/`background.js`）→ 在真实 `x.com` 发帖/回复框注入「译」按钮 → 通过 OpenAI 兼容/DeepSeek API Key 流式转换中文草稿为英文并同步激活发送按钮 → 点击「还原中文」无损恢复原 `ContentState`。跑通后再落地 Rust Native Host 接入三家本机 CLI。

## 模块职责

- **扩展侧（`extension/`，TypeScript + Vite/esbuild 构建）**
  - `manifest.json`：声明 MV3 权限（`storage`、`nativeMessaging` 与 `optional_host_permissions`）、固定公钥 `"key"`、双世界脚本注入；API 接口域名由用户在弹窗保存设置时通过 `chrome.permissions.request` 动态授权，扩展不持有全站 `host_permissions`。
  - `src/bridge.ts`（MAIN world）：原生 `<textarea>` 原型 setter + `InputEvent` 驱动（优先）与 Draft.js `editorState`/`ContentState` 备份还原（兼容）。
  - `src/content.ts` & `src/content.css`：幂等扫描发帖/回复/引用/Thread 容器、回复弹窗原帖只读语境提取（剥离 `草稿`/`翻译自` 等 UI 杂音）、防竞态检查与发送前校验。
  - `src/shared/shadow.ts` & `src/dm-reader.ts`：X 新版私信（`x.com/i/chat`，端到端加密版）适配——DM 应用整体渲染在 `xchatEmbedRoute` 的 open shadow root 内，文档级选择器与 CSS 均穿不透；选择器集中定义于 `shadow.ts` 顶部（`dm-composer-form`/`dm-composer-textarea`/`dm-message-scroller`/`[data-dm-message-row]`/`[data-testid^="message-text-"]` 等，X 改版一处维护）；`dm-reader.ts` 向 shadow root 注入全套按钮/发稿条样式（`ensureShadowStyle`），composer 写回复沿用 bridge 原型 setter + `InputEvent` 协议（bridge 支持 shadow root 深度查找，`Alt+T`/`Alt+R` 穿透 `shadowRoot.activeElement`）；接收方向悬停对方消息（行 class `justify-start`=对方 / `justify-end`=己方）在气泡外自动避让 X 原生操作栏挂出「译」按钮，译文浮层挂 `document.body`，按消息 uuid 缓存去重，滚动/新消息行到达时自动收起，绝不注入发送行为。
  - `src/background.ts` & `src/providers/`：统一流式翻译调度（支持 `mode === 'native'` 失败时自动回退至已配置 API Key 并透传提示）、OpenAI 兼容 SSE、`connectNative` 长连接与精炼提示词；`shared/verified.ts` 记录真实出字成功过的 CLI，用于补齐「待调用验证」状态；翻译请求携带场景标记 `scene`（`tweet`/`dm-compose`/`dm-read`），`shared/prompt.ts` 按场景选择系统提示词——`dm-compose` 放宽 280 字限制并保留闲聊语气，`dm-read` 译入中文。
  - `src/popup/`（Popup 设置页）：3 行点选 CLI 状态列表、一体化模型 `<datalist>` 组合框、顶部语义报错/状态条与即时保存偏好开关（CLI 兜底 / 蓝标 280 字 / `Alt+T`）。
- **本机宿主侧（`native-host/`，Rust MIT 净室实现）**
  - `src/framing.rs`：专用 `std::thread` 阻塞读 `stdin`（区分干净 EOF 与半帧）及专用写线程独占 `stdout`（强制校验 `< 1 MB`）。
  - `src/pool.rs`：轻量进程池与会话预热、取消与超时管理、收到 `stdin` EOF 后 2 秒内清理子进程树（Windows `taskkill /T /F`；macOS/Linux 独立进程组 + `kill -KILL` 整组 + `pkill -P` 兜底）；每个 CLI 会话在 `%TEMP%` 下拥有一次性独立沙箱目录（`create_sandbox_work_dir`），会话关闭时整目录删除。
  - `src/drivers/{mod,codex,acp}.rs`：
    - `codex`：`codex app-server --stdio`（JSONL 无 `"jsonrpc"` 头、`sandbox: "read-only"`、`approvalPolicy: "never"`、`ephemeral: true`）；未显式指定模型时先查 `model/list` 选当前账号可见的默认模型，避免继承 `~/.codex/config.toml` 中不可用的模型。注意：Codex 沙箱任何模式（`read-only`/`workspace-write`）都不限制「读」的范围，模型可读取用户主目录下文件（官方文档确认无更窄读作用域），X 页面文本经提示词注入诱导读盘属残余风险，建议敏感环境优先 ACP/API 通道。
    - `acp`：`agy acp` 与 `opencode acp`（标准 JSON-RPC 2.0、`clientCapabilities: {}` 禁用 `fs`/`terminal`、拒绝 `session/request_permission`、`session/set_config_option` 选模型）。
  - `scripts/install-win.ps1`：写入无 BOM Native Host 清单与 Chrome/Edge `HKCU` UTF-16 注册表项。
  - `scripts/install-mac.sh`：为二进制补可执行位并解除 Gatekeeper 隔离属性，写入 Chrome 与 Edge 的 `~/Library/Application Support/*/NativeMessagingHosts/com.sayonx.host.json`。

## 公共契约

> 以下为基线阶段确立的接口契约，待编码实施与端到端验证后定型。

- **Native Messaging 宿主 ↔ 扩展消息契约（UTF-8 JSON，4 字节原生序长度前缀，单包 < 1 MB）**：
  - 扩展 → 宿主：`ping`、`detect`、`models`（`provider`）、`warm`（`provider`, `model?`）、`translate`（`requestId`, `provider`, `model?`, `system`, `prompt`）、`cancel`（`requestId`）。
  - 宿主 → 扩展：`pong`、`detect_result`（`clis[]`）、`models_result`（`provider`, `models[]`）、`warm_result`（`provider`, `ok`）、`delta`（`requestId`, `chunk`）、`done`（`requestId`, `text`）、`error`（`requestId`, `message`）。
- **MAIN world 桥接事件契约**：`xtr:write`（`{ rid, backupKey, mode: 'backup' | 'stream' | 'commit' | 'restore', text, backupIfMissing? }`）、`xtr:clear-backup`（`{ backupKey }`）与 `xtr:ack`（`{ rid, ok, usedFallback?, err? }`）。
- **本地凭据边界**：API Key 仅存于 `chrome.storage.local`，仅扩展自身页面（popup）可经 `runtime.onMessage` 读取（content script 请求会被拒绝）；Native Host 清单写入位置为 Windows 的 `HKCU` 注册表项、macOS 的 `~/Library/Application Support/{Google.Chrome,Microsoft Edge}/NativeMessagingHosts/com.sayonx.host.json`，两者的 `allowed_origins` 均仅允许固定扩展 ID `chrome-extension://icphdjpgoejfabfckjnlcphgopogfpgo/`。API 直连仅允许 `https://`（本机网关放行 `http://127.0.0.1`/`localhost`），目标域名须用户在弹窗中动态授权。

## 有效技术决策

| 决策 | 原因 | 影响 | 确认与验证状态 |
|---|---|---|---|
| 采用 Chrome Native Messaging 托管 Rust 宿主 + 扩展直连 API Key 双模式 | 兼顾零 API 费复用本机 CLI、零端口零托盘无感启停及纯 API 零配置便携性 | 扩展通过统一抽象切换 `connectNative` 与 HTTPS SSE | **船长已确认；API Key 通道已实测，CLI 宿主待阶段 2** |
| MIT 协议 + 净室重写 Rust 宿主，仅接 `Codex` / `Antigravity` / `OpenCode` | 避开 `AGPL-3.0-only` 传染，且三家均支持会话池化预热，结构轻量 | 舍弃 `Claude Code` 与 `Kimi Code`；需按公开规范实现三家协议并补真机测试 | **船长已确认；协议细节已核官方规范，待阶段 2 编码实测** |
| X 写入采用主世界原生 `<textarea>` 协议优先 + Draft.js `EditorState` 兼容双路径 | 2026-12-02 实测确认线上 X 已启用原生 `<textarea>`（无 `tweetTextarea_0`），保留 Draft.js 以兼容灰度旧版 | `content.ts` 通过 `<form>` + 发送按钮定位；支持无损备份还原 | **已在真实 Chrome `x.com` 实测通过（2026-12-02）** |
| 扩展固定 `"key"` 公钥与精简单一地道口语提示词 + 280 字蓝标开关 | 固定解压加载 ID（`icphdjpgoejfabfckjnlcphgopogfpgo`）匹配 `allowed_origins`；减少界面干扰 | 非蓝标用户在提示词层面约束输出 ≤ 280 字符 | **已在真实 Chrome `x.com` 实测通过（2026-12-02）** |

## 待验证假设

- `agy.exe` 在非只读沙箱环境下的实际 `--version`、登录探测及 ACP 报错识别格式（因前序只读沙箱权限受限，待阶段 2 首轮核实）。
- `codex app-server` `baseInstructions` 字段在本地 `0.170.0` 中的实际支持情况（未入官方文档，需在阶段 2 实机确认或退化为首条消息前缀拼装）。
