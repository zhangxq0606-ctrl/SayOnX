<div align="center">
  <img src="extension/assets/icon.svg" alt="SayOnX Logo" width="84" height="84" />
  <h1>SayOnX</h1>
  <p><strong>Write in Chinese on X, stream idiomatic English in place, and restore anytime.</strong></p>
  <p><a href="README_EN.md">English</a> | 中文</p>
  <p>在桌面端 X（Twitter）发帖与回复框内直接用中文写草稿，一键转为地道英文，不满意随时无损还原。</p>
  <p>
    <a href="https://sayonx.captainxq.me/"><strong>在线交互演示</strong></a> ·
    <a href="https://github.com/zhangxq0606-ctrl/SayOnX/releases/latest"><strong>下载 Windows / macOS 版 v0.5.1</strong></a>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  </p>
</div>

---

<div align="center">
  <img src="docs/assets/demo.png" alt="SayOnX 实机转换前后效果" width="840" />
</div>

## 快速开始（Windows / macOS / Chrome & Edge）

无需安装任何开发环境，在 [在线交互演示页](https://sayonx.captainxq.me/) 可先直接试玩交互手感；本地安装只需三步。Windows 与 macOS 步骤一致，仅注册脚本不同。

1. **下载发行包**：在 [Releases](https://github.com/zhangxq0606-ctrl/SayOnX/releases/latest) 下载 `sayonx-win-x64.zip` 或 `sayonx-macos-arm64.zip` 并解压到本地目录。
2. **加载扩展**：打开 `chrome://extensions`（或 `edge://extensions`），开启右上角「**开发者模式**」，点击「**加载已解压的扩展程序**」，选择解压目录中的 `extension/` 文件夹。
3. **任选一种驱动方式**：
   - **API Key 直连**：点击浏览器工具栏 SayOnX 图标，填入 DeepSeek 或任意 OpenAI 兼容密钥保存即可使用。首次保存时会弹出「允许访问接口域名」的授权提示，点允许即可（仅授权你填写的那个域名，不是所有网站）。
   - **本机 CLI 额度**：Windows 双击运行解压包内的 `native-host\install-win.bat`（无需管理员权限），macOS 在解压目录执行 `bash native-host/install-mac.sh`，即可复用本机已登录的 `Codex`、`Antigravity` 或 `OpenCode`。

---

## 核心特点

- **原地流式替换，绝不代点发送**：在 X 发帖、回复与引用框点「译」（或按 `Alt + T`）原地出英文，随时点「还原中文」退回原稿或「重写」，确认后始终由你手动点 Post。
- **双通道切换，失败自动兜底**：支持零 API 费调用本机 AI 订阅额度，也支持独立填入 API Key；本机 CLI 异常或未登录时自动回退至备用 Key 继续出字。
- **贴合真实发推语境**：回复别人时自动读取被回复原帖正文作参考，普通账号自动压进 280 字符内，并原样保留 `@`、`#` 与链接。
- **本地安全隔离**：本机工具在每次会话独立的一次性空目录里纯文本运行，禁止读写本地文件与跑命令，关闭浏览器即退场；API Key 仅存于浏览器本地，接口域名需你点击授权后才能访问。
- **可校验的安装链**：一键安装脚本强制比对官方 SHA-256 校验和，不从第三方镜像自动下载；CI/CD 全部第三方 Action 按提交哈希锁定。

---

## 从源码构建与文档

如需自行编译打包（需 Node.js 20+ 与 Rust `cargo`）：

```bash
# Windows（输出 extension/dist/ 与 dist/sayonx-win-x64.zip）
cd extension && npm ci && cd ..
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-win.ps1

# macOS（输出 extension/dist/ 与 dist/sayonx-macos-arm64.zip）
cd extension && npm ci && cd ..
bash scripts/package-mac.sh
```

- 双端检查与单测：`cd extension && npm run typecheck && npm run test`；`cd native-host && cargo test`
- macOS 本机注册宿主：`bash native-host/scripts/install-mac.sh`（卸载用 `uninstall-mac.sh`）
- 系统架构与协议契约：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 详细安装、本机 CLI 登录与排障：[docs/OPERATIONS.md](docs/OPERATIONS.md)
- 开源协议：[MIT License](LICENSE)
