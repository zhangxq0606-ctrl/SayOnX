<div align="center">
  <img src="extension/assets/icon.svg" alt="SayOnX Logo" width="84" height="84" />
  <h1>SayOnX</h1>
  <p><strong>Write in Chinese on X, stream idiomatic English in place, and restore anytime.</strong></p>
  <p>English | <a href="README.md">中文</a></p>
  <p>
    <a href="https://sayonx.captainxq.me/"><strong>Live demo</strong></a> ·
    <a href="https://github.com/zhangxq0606-ctrl/SayOnX/releases/latest"><strong>Download for Windows / macOS (v0.5.1)</strong></a>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  </p>
</div>

---

<div align="center">
  <img src="docs/assets/demo.png" alt="SayOnX translation in action" width="840" />
</div>

## Quick start (Windows / macOS / Chrome & Edge)

No build tools needed. The [live demo page](https://sayonx.captainxq.me/) shows the interaction first; installing takes about two minutes, and the flow is identical on Windows and macOS.

1. **Download the bundle**: grab `sayonx-win-x64.zip` or `sayonx-macos-arm64.zip` from [Releases](https://github.com/zhangxq0606-ctrl/SayOnX/releases/latest) and unzip it anywhere.
2. **Load the extension**: open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked** and select the unzipped `extension/` folder.
3. **Pick one power mode**:
   - **API key direct**: click the SayOnX icon and enter a DeepSeek or other OpenAI-compatible API key. The first save pops a browser permission request for the API domain — that's the extension asking for scoped access, nothing broader.
   - **Local CLI quota** (optional): run `native-host\install-win.bat` (Windows, no admin needed) or `bash native-host/install-mac.sh` (macOS) to connect your already-logged-in Codex, Antigravity or OpenCode CLI.

---

## Highlights

- **In-place, lossless replacement**: type Chinese in any X composer or reply box, hit the bubble or `Alt + T`, and idiomatic English streams in; "Restore original" puts your draft back exactly — nothing is ever posted automatically, sending stays in your hands.
- **Two channels, automatic failover**: use your own API key or your local CLI subscription; if the CLI errors out or isn't logged in, it falls back automatically so your flow doesn't stall.
- **Understands the thread context**: while translating a reply it reads the original tweet and reference thread, compresses into the 280-character limit, and preserves `@`, `#` and links.
- **Security-first, local-only**: each CLI session runs in a fresh temporary directory for pure-text translation only — no file writes, no terminal commands; API keys stay in local browser storage, and the API endpoint requests per-domain permission only.
- **Verified install chain**: the one-line install script always verifies the official SHA-256 checksum before extracting — even when you point it at a local zip or custom URL.

---

## Build from source & docs

Requires Node.js 20+ and Rust `cargo`.

```bash
# Windows: builds extension/dist/ and dist/sayonx-win-x64.zip
cd extension && npm ci && cd ..
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-win.ps1

# macOS: builds extension/dist/ and dist/sayonx-macos-arm64.zip
cd extension && npm ci && cd ..
bash scripts/package-mac.sh
```

- Extension checks: `cd extension && npm run typecheck && npm run test`
- Native host checks: `cd native-host && cargo test`
- macOS native host registration: `bash native-host/scripts/install-mac.sh` (uninstall: `uninstall-mac.sh`)
- System architecture & protocol contracts: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Install & CLI troubleshooting: [docs/OPERATIONS.md](docs/OPERATIONS.md)
- License: [MIT License](LICENSE)
