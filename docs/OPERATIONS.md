# SayOnX 运行、安装与排障指南

> **双端日常协作约定（Windows + macOS）**：以 `main` 为唯一协作主干（不建 `win`/`mac` 长期分支），切换电脑前先执行 `git pull --ff-only origin main`；安装前端依赖优先用 `npm ci` 以保留 `package-lock.json` 中 `win32-x64` 与 `darwin-arm64` 双端可选包。

## 1. 构建产物

### 浏览器扩展（`extension/`）

```bash
cd extension
npm ci            # 优先用 ci，避免洗掉 package-lock.json 里 win32-x64 / darwin-arm64 双端可选包
npm run typecheck
npm run test
npm run build
```

构建产物输出到 `extension/dist/`，已在 `manifest.json` 内置固定公钥 `"key"`，确保本地解压加载后扩展 ID 恒定为 `icphdjpgoejfabfckjnlcphgopogfpgo`。

### Rust Native Messaging 宿主（`native-host/`）

```bash
cd native-host
cargo test
cargo build --release
```

Windows 生成 `native-host/target/release/sayonx-host.exe`（保持默认 `SUBSYSTEM:CONSOLE`，由 Chrome 115+ 无黑窗隐藏拉起）；macOS 生成同目录下的 `sayonx-host`（Mach-O arm64/x86_64）。

### 一键打包发布包

- **Windows**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-win.ps1
```

会串联执行扩展类型检查/单测/构建、Rust 单测/Release 编译，并输出 `dist/sayonx-win-x64.zip`（含 `extension/`、`native-host/` 与一键注册脚本）。

- **macOS（Apple Silicon / Intel，已在 Apple Silicon 真机验证）**：

```bash
cd extension && npm ci && cd ..
bash scripts/package-mac.sh
```

会依次执行扩展类型检查/单测/构建、Rust 单测、本机架构 Release 编译，并输出 `dist/sayonx-macos-arm64.zip`（Intel 机器自动输出 `dist/sayonx-macos-x86_64.zip`），压缩包内含 `extension/`、`native-host/sayonx-host` 与两个注册脚本。

macOS 侧依赖：Node.js 20+（Homebrew 或 nvm 安装），Rust 稳定版工具链（`rustup`，含 `aarch64-apple-darwin` target），Xcode Command Line Tools（提供 `cc`/`ld`）。宿主用 `cargo build` 直接调用系统链接器，无需额外交叉编译工具。

### macOS 真机验证记录（2026-12-03，Apple Silicon / macOS 15.8）

在本机 `arm64`、`node v24.21.0`、`cargo 1.100.0` 环境全流程通过：

- `npm ci` 正常安装，`@esbuild/darwin-arm64` 与 `@rollup/rollup-darwin-arm64` 可选包解析成功，双端锁文件未被改写。
- 扩展类型检查通过，单测 10/10 通过；Rust 单测 5/5 通过；Release 产物为 `Mach-O 64-bit executable arm64`，大小约 1.8 MB，编译零警告。
- `bash native-host/scripts/install-mac.sh` 成功写入 Chrome 与 Edge 的 `NativeMessagingHosts/com.sayonx.host.json`，`path` 指向绝对路径且可执行位正常。
- 以 Chrome 同构的最小 `PATH`（`/usr/bin:/bin:/usr/sbin:/sbin`，无 shell 初始化）直接拉起宿主：`ping` 返回 `pong`，`detect` 在 0.33 秒内识别出 `codex-cli 0.170.0`（nvm 路径）、`agy 1.5.18`（Homebrew 路径）、`opencode v2.4.3`（nvm 路径），说明 Homebrew 与 nvm 目录补全生效。
- 真实 `translate`：Codex 返回 20+ 个流式 `delta` 后 `done`，OpenCode 正常出字；`scutil --proxy` 中的 `127.0.0.1:7897` 被识别并以 `HTTP_PROXY`/`HTTPS_PROXY` 注入子进程，实测子进程经该代理建立连接。
- 管道关闭：宿主在 0.02~0.05 秒内以退出码 0 结束，`node_repl`、`codex`、`opencode acp` 及其拉起的 MCP 子进程全部回收，无孤儿残留；`cancel` 请求能在 1 秒内返回「已取消转换」。
- 已知限制：`agy` 返回 `FAILED_PRECONDITION: User location is not supported`，属 Antigravity 服务端地区限制，与宿主实现无关；`agy` 也没有非交互式登录状态查询命令，因此界面显示「待调用验证」，首次真实请求时才会给出具体原因。
- 已修复：Codex 在未显式指定模型时会继承 `~/.codex/config.toml` 的模型，若该模型不被当前 ChatGPT 账号支持就整条链路失败。现在宿主在未指定模型时自动从 `model/list` 选取可见的默认模型，并对该错误给出可操作提示。
- 已修复：OpenCode 的就绪判断原先只看 `opencode auth.json`，而通过 `opencode.jsonc` 配置 provider（本地网关或第三方 Key）的用法根本没有该文件，导致一直显示「待调用验证」。现在改用 `opencode models` 能否列出模型来判断；同时扩展会记住真实出字成功过的 CLI，Antigravity 这类无廉价探测手段的工具在首次成功请求后自动转为「已就绪」。

---

## 2. 安装扩展与注册本机 CLI 宿主

### Windows

1. **加载扩展**：打开 Chrome（`chrome://extensions`）或 Edge（`edge://extensions`），开启右上角「开发者模式」，点击「加载已解压的扩展程序」，选择 `extension/dist`（或发行包内的 `extension/`）。
2. **注册 Native Host**（无需管理员权限）：双击运行 [install-win.bat](../native-host/scripts/install-win.bat)（或执行 `powershell -NoProfile -ExecutionPolicy Bypass -File native-host\scripts\install-win.ps1`）。
   - 该脚本会在 `%LOCALAPPDATA%\sayonx\com.sayonx.host.json` 生成无 BOM UTF-8 清单；
   - 并向 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.sayonx.host` 与 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.sayonx.host` 写入清单绝对路径。
3. **卸载注销**：运行 `powershell -NoProfile -ExecutionPolicy Bypass -File native-host\scripts\uninstall-win.ps1` 清理两项 `HKCU` 注册表项与生成清单。

### macOS

1. **加载扩展**：打开 Mac 版 Chrome 或 Edge 扩展管理页，开启「开发者模式」，加载 `extension/dist`（或发行包内的 `extension/`）。
2. **注册 Native Host**：

```bash
bash native-host/scripts/install-mac.sh
```

脚本会自动赋予可执行权限并尝试解除 Gatekeeper 隔离属性（`xattr -dr com.apple.quarantine`），随后写入 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.sayonx.host.json` 与 Edge 同级目录；卸载运行 `bash native-host/scripts/uninstall-mac.sh`。

---

## 3. 本机 CLI 前置登录

在用「本机 CLI 额度」前，需至少对下列任一款工具在终端完成一次登录（OpenCode 若已在 `opencode.jsonc` 配置好 provider，则无需额外登录）：

- **Codex**：`codex login`（验证：`codex login status` 显示 `Logged in`）
- **Antigravity (`agy`)**：终端运行 `agy`，按提示完成 Google 登录验证
- **OpenCode**：`opencode auth login`（验证：`opencode models` 能列出模型）

## 4. 发版流程（Release Checklist）

版本一致性由 [scripts/sync-version.mjs](../scripts/sync-version.mjs) 机械保证（CI 与 Release 工作流均强制 `--check`），不维护人工清单。发版按此序列执行：

1. **升版**：`node scripts/sync-version.mjs <X.Y.Z>`——一键同步全部 12 处版本位（扩展 manifest / package.json / package-lock.json / popup 徽标、Cargo.toml、官网 index.html（含静态资源哈希）/ app.js / install.sh / install.ps1、README 双语）并自动校验。
2. **验证**：`cd extension && npm run typecheck && npm run test`；`cd native-host && cargo test`；打正式 tag 前加跑 `node scripts/sync-version.mjs --check --tag vX.Y.Z`。
3. **打包**：Windows `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-win.ps1`（macOS `bash scripts/package-mac.sh`）。
4. **提交**：commit 升版改动 → push `main` → push `vX.Y.Z` 标签，GitHub Actions 自动构建双平台发行包并发布 Release（脚本会校验 tag 与 `package.json` 版本一致，不一致即失败）。
5. **线上核验**：Release 发布后抽查 `https://sayonx.captainxq.me/install.ps1` 与 `/install.sh` 内默认版本号、`/dl/vX.Y.Z/SHA256SUMS.txt` 可访问。

> macOS 自带 bash 为 3.2：官网 install.sh 等分发脚本禁用 bash 4+ 语法（`${var,,}`、关联数组、`mapfile`），改完用实机或 `bash -n` + 真跑双重验证。

---

## 5. 常见故障排障

- **扩展提示「未找到本机 CLI 宿主」**
  - Windows：确认已编译 `sayonx-host.exe` 并运行过 `install-win.bat`；检查注册表默认值指向的 `com.sayonx.host.json` 文件与其中 `path` 字段的 `.exe` 路径均存在。
  - macOS：确认已运行 `bash native-host/scripts/install-mac.sh`，并检查 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.sayonx.host.json` 中 `path` 指向的二进制存在且 `chmod +x` 生效。
- **扩展提示「本机宿主拒绝访问（扩展 ID 未匹配）」**
  - 在扩展管理页核对 `SayOnX` ID 是否为 `icphdjpgoejfabfckjnlcphgopogfpgo`；确保不要删改 `extension/manifest.json` 的 `"key"` 字段。
- **Chrome PWA 独立窗口未生效**
  - 更新扩展后需在扩展页点击 `↻`，然后彻底关闭 X 独立应用窗口再重开（或按 `Ctrl + Shift + R` 硬刷新）。
- **Antigravity 提示「未登录」或「Authentication required」**
  - 即使桌面端 Antigravity 已登录，独立 `agy` CLI 仍可能需要首次授权；在普通终端执行 `agy` 完成登录即可，或先切换 `Codex` / `OpenCode`。
- **Antigravity 提示「User location is not supported」**
  - 这是 Antigravity 服务端的地区限制，不是宿主故障；换用 `Codex` / `OpenCode`，或在可用的网络与账号地区下重试。
- **OpenCode 显示「需登录」，但实际能正常转换**
  - 修复后已能识别 `opencode.jsonc` 自带的 provider；若仍提示，先在终端执行 `opencode models` 确认能列出模型，再回扩展点「重检」。
- **API 模式提示「接口权限未授予」或保存时弹出授权提示**
  - 这是预期的权限流程：扩展不再默认拥有访问所有网站的能力，只在你保存 API 设置时按接口域名申请授权。点弹窗里的「允许」即可；若拒绝了，重新点一次「保存设置」或「测试连接」会再次弹出。也可在 `chrome://extensions` → SayOnX → 「网站访问权限」中手动管理。
- **一键安装脚本报「SHA-256 校验失败」或「无法获取校验清单」**
  - 安装脚本只信任官网（`sayonx.captainxq.me`）与 `github.com` 两个官方通道，下载后强制比对 `SHA256SUMS.txt`，不匹配即中止，不会从第三方镜像自动下载。校验失败请直接重新下载；若确需手动指定安装包或地址，用环境变量 `SAYONX_INSTALL_ZIP`（本地 zip 路径）或 `SAYONX_INSTALL_URL`（下载地址）传入，脚本仍会先校验哈希再安装。
- **Antigravity 一直显示「待调用验证」**
  - `agy` 没有非交互式登录状态查询，属正常现象；成功转换过一次后会自动转为「已就绪」。
- **Codex 提示「模型不被该账号支持」**
  - 以前未显式选模型时会继承 `~/.codex/config.toml` 的模型；现在宿主会自动选当前账号可见的默认模型，仍报错时在扩展里点「读取列表」手动选一个可用模型。
- **更新扩展与宿主的推荐顺序**
  - 修改扩展源码后重新 `npm run build`，在扩展页点 `↻` 并刷新 `x.com`；修改 Rust 源码后先关掉依赖它的活跃连接（或点击 `↻` 重载扩展后台释放宿主占用），再运行 `cargo build --release`（macOS 重新跑一次 `bash native-host/scripts/install-mac.sh` 刷新清单路径）。
