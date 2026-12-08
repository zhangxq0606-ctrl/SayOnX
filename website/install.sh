#!/usr/bin/env bash
set -euo pipefail

VERSION="${SAYONX_VERSION:-v0.5.0}"
REPO="zhangxq0606-ctrl/SayOnX"
ASSET="sayonx-macos-arm64.zip"
CHECKSUMS_NAME="SHA256SUMS.txt"
INSTALL_DIR="${SAYONX_INSTALL_DIR:-$HOME/.sayonx}"

# 哈希清单与安装包只信任这两个官方通道；绝不从第三方镜像下载。
OFFICIAL_SITE="https://sayonx.captainxq.me"
GITHUB_URL="https://github.com/${REPO}/releases/download/${VERSION}"
# 非官方镜像（仅在官方通道全部失败时作为提示打印，脚本绝不自动使用）。
UNOFFICIAL_MIRROR_PREFIX="https://ghfast.top/"

for cmd in curl unzip shasum; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: '$cmd' is required to install SayOnX." >&2
    exit 1
  fi
done

if [[ "$(uname -s)" == "Darwin" && "$(uname -m)" != "arm64" ]]; then
  echo "Notice: native CLI binary is built for Apple Silicon (arm64); on $(uname -m) Mac you can still use extension API Key mode or build native-host locally." >&2
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fetch_official() {
  # fetch_official <file-name> <out-path>: try official channels only, return 1 on failure.
  local file="$1" out="$2" url
  for url in "${OFFICIAL_SITE}/dl/${VERSION}/${file}" "${GITHUB_URL}/${file}"; do
    echo "Downloading ${file} from ${url} ..."
    if curl -fsSL --connect-timeout 15 --max-time 300 "$url" -o "$out"; then
      [[ -s "$out" ]] && return 0
    fi
    rm -f "$out"
  done
  return 1
}

expected_hash_for() {
  # expected_hash_for <sums-file> <file-name>: print the expected SHA-256 or nothing.
  local sums="$1" name="$2" entry hash file
  while IFS= read -r entry || [[ -n "$entry" ]]; do
    # SHA256SUMS lines look like "<64 hex>  <filename>" (two spaces, optional leading '*').
    if [[ "$entry" =~ ^([0-9a-fA-F]{64})[[:space:]]+\*?(.+)[[:space:]]*$ ]]; then
      hash="${BASH_REMATCH[1]}"
      file="${BASH_REMATCH[2]}"
      if [[ "$file" == "$name" ]]; then
        echo "$hash"
        return 0
      fi
    fi
  done < "$sums"
  return 1
}

# ---- Step 1: fetch the checksum manifest from official channels only ----
SUMS_PATH="$TMP_DIR/$CHECKSUMS_NAME"
if ! fetch_official "$CHECKSUMS_NAME" "$SUMS_PATH"; then
  echo "Error: unable to fetch $CHECKSUMS_NAME from official channels ($OFFICIAL_SITE or github.com)." >&2
  echo "Refusing to install without a checksum manifest (supply-chain protection). Retry later." >&2
  exit 1
fi

# ---- Step 2: obtain the zip ----
ZIP_PATH="$TMP_DIR/$ASSET"
if [[ -n "${SAYONX_INSTALL_ZIP:-}" && -f "$SAYONX_INSTALL_ZIP" ]]; then
  echo "Using local zip: $SAYONX_INSTALL_ZIP"
  cp "$SAYONX_INSTALL_ZIP" "$ZIP_PATH"
elif [[ -n "${SAYONX_INSTALL_URL:-}" ]]; then
  echo "Downloading from user-specified URL: $SAYONX_INSTALL_URL"
  curl -fsSL --connect-timeout 15 --max-time 300 "$SAYONX_INSTALL_URL" -o "$ZIP_PATH"
else
  if ! fetch_official "$ASSET" "$ZIP_PATH"; then
    echo "" >&2
    echo "官方通道（官网与 github.com）均下载失败。" >&2
    echo "可手动下载 $ASSET 后重跑：SAYONX_INSTALL_ZIP=<zip 路径> bash install.sh" >&2
    echo "或使用环境变量指定下载地址：SAYONX_INSTALL_URL=<url> bash install.sh" >&2
    echo "" >&2
    echo "非官方镜像（无官方维护，仅作参考，风险自负）：${UNOFFICIAL_MIRROR_PREFIX}https://github.com/${REPO}/releases/download/${VERSION}/${ASSET}" >&2
    echo "无论从哪里下载，本脚本都会先对包做官方 SHA-256 校验，校验不通过一律中止。" >&2
    exit 1
  fi
  if ! unzip -tqq "$ZIP_PATH" >/dev/null 2>&1; then
    echo "Error: downloaded $ASSET is not a valid zip archive." >&2
    exit 1
  fi
fi

# ---- Step 3: verify SHA-256 before anything is extracted or executed ----
EXPECTED_HASH="$(expected_hash_for "$SUMS_PATH" "$ASSET" || true)"
if [[ -z "$EXPECTED_HASH" ]]; then
  echo "Error: $CHECKSUMS_NAME has no entry for $ASSET; aborting install." >&2
  exit 1
fi
ACTUAL_HASH="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}')"
if [[ "$(printf %s "$ACTUAL_HASH" | tr A-Z a-z)" != "$(printf %s "$EXPECTED_HASH" | tr A-Z a-z)" ]]; then
  echo "Error: SHA-256 mismatch; the package may be tampered with or corrupted. Install aborted." >&2
  echo "  expected: $EXPECTED_HASH" >&2
  echo "  actual:   $ACTUAL_HASH" >&2
  echo "Do not bypass this check; re-download from official channels." >&2
  exit 1
fi
echo "SHA-256 verified OK ($ASSET)"

# ---- Step 4: install ----
STAGE_DIR="$TMP_DIR/stage"
mkdir -p "$STAGE_DIR"
unzip -oq "$ZIP_PATH" -d "$STAGE_DIR"

if [[ ! -f "$STAGE_DIR/extension/manifest.json" || ! -f "$STAGE_DIR/native-host/install-mac.sh" ]]; then
  echo "Error: downloaded archive layout is incomplete." >&2
  exit 1
fi

IS_UPGRADE=0
if [[ -d "$INSTALL_DIR/extension" ]]; then
  IS_UPGRADE=1
fi

mkdir -p "$INSTALL_DIR"
rm -rf "$INSTALL_DIR/extension" "$INSTALL_DIR/native-host"
cp -R "$STAGE_DIR/extension" "$INSTALL_DIR/extension"
cp -R "$STAGE_DIR/native-host" "$INSTALL_DIR/native-host"
if [[ -f "$STAGE_DIR/LICENSE" ]]; then
  cp "$STAGE_DIR/LICENSE" "$INSTALL_DIR/LICENSE"
fi

xattr -cr "$INSTALL_DIR" 2>/dev/null || true
bash "$INSTALL_DIR/native-host/install-mac.sh"

echo ""
echo "SayOnX ${VERSION} ready at: $INSTALL_DIR"

if [[ "${SAYONX_SKIP_GUI:-0}" != "1" ]]; then
  if command -v pbcopy >/dev/null 2>&1; then
    printf '%s' 'chrome://extensions' | pbcopy || true
  fi
  if [[ "$IS_UPGRADE" -eq 0 ]] && command -v open >/dev/null 2>&1; then
    open -R "$INSTALL_DIR/extension" >/dev/null 2>&1 || true
  fi
fi

if [[ "$IS_UPGRADE" -eq 1 ]]; then
  echo "Updated in place. Open chrome://extensions (already copied) and click reload (↻) on SayOnX."
else
  echo "Next (first time only):"
  echo "  1. Paste chrome://extensions in Chrome/Edge (already copied to clipboard) and enable Developer mode."
  echo "  2. Drag the highlighted 'extension' folder from Finder into the extensions page."
fi
