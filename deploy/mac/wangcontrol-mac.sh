#!/usr/bin/env bash
set -euo pipefail

# WANG Control macOS 一键管理工具（一键安装 / 一键升级 / 一键卸载）
# 用法:
#   ./wangcontrol-mac.sh install   [--token ghp_xxx] [--repo wwintj/wangcontrol]
#   wangcontrol-ctl upgrade        [--force]
#   wangcontrol-ctl uninstall      [--purge]
#   wangcontrol-ctl status

DEFAULT_REPO="wwintj/wangcontrol"
CONFIG_DIR="${HOME}/.config/wangcontrol"
ENV_FILE="${CONFIG_DIR}/cli.env"
APP_PATH="/Applications/WangControl.app"
LEGACY_APP_PATH="/Applications/TimControl.app"
CTL_BIN="/usr/local/bin/wangcontrol-ctl"

# Fallback to ~/.local/bin if /usr/local/bin isn't writable without sudo
if [[ ! -d /usr/local/bin ]] || [[ ! -w /usr/local/bin ]]; then
  CTL_BIN="${HOME}/.local/bin/wangcontrol-ctl"
fi

REPO="${WANGCONTROL_GITHUB_REPO:-${TIMCONTROL_GITHUB_REPO:-$DEFAULT_REPO}}"
TOKEN="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
FORCE="0"
PURGE="0"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

# Auto-migrate legacy repo identifier
if [[ "$REPO" == "ww7argentina-debug/timcontrol" || "$REPO" == "wwintj/timcontrol" ]]; then
  REPO="$DEFAULT_REPO"
fi

CMD="${1:-help}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --force) FORCE="1"; shift ;;
    --purge) PURGE="1"; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

save_env() {
  mkdir -p "$CONFIG_DIR"
  cat >"$ENV_FILE" <<EOF
REPO="${REPO}"
TOKEN="${TOKEN}"
EOF
  chmod 600 "$ENV_FILE"
}

detect_arch() {
  local m
  m="$(uname -m)"
  if [[ "$m" == "arm64" ]]; then
    echo "arm64"
  else
    echo "x64"
  fi
}

installed_version() {
  if [[ -f "${APP_PATH}/Contents/Info.plist" ]]; then
    /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${APP_PATH}/Contents/Info.plist" 2>/dev/null || echo "unknown"
  else
    echo "not-installed"
  fi
}

fetch_release_json() {
  if [[ -z "$TOKEN" ]] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh api "repos/${REPO}/releases/latest"
    return
  fi
  local auth_header=()
  if [[ -n "$TOKEN" ]]; then
    auth_header=(-H "Authorization: Bearer ${TOKEN}")
  fi
  curl -fsSL -H "Accept: application/vnd.github+json" "${auth_header[@]}" \
    "https://api.github.com/repos/${REPO}/releases/latest"
}

download_latest_dmg() {
  local arch="$1"
  local out_dmg="$2"
  local suffix="mac-${arch}.dmg"

  if [[ -z "$TOKEN" ]] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    local tmpdir
    tmpdir="$(mktemp -d)"
    gh release download --repo "$REPO" --pattern "*${suffix}" --dir "$tmpdir"
    mv "${tmpdir}"/*"${suffix}" "$out_dmg"
    rm -rf "$tmpdir"
    return
  fi

  local json
  json="$(fetch_release_json)"
  local asset_info
  asset_info="$(python3 -c '
import json, sys
rel = json.load(sys.stdin)
suffix = sys.argv[1]
use_api = sys.argv[2] == "1"
for a in rel.get("assets", []):
    if a["name"].endswith(suffix):
        print(a["url"] if use_api else a["browser_download_url"])
        sys.exit(0)
sys.exit(1)
' "$suffix" "$([[ -n "$TOKEN" ]] && echo 1 || echo 0)" <<<"$json")"

  if [[ -n "$TOKEN" ]]; then
    curl -fSL -H "Authorization: Bearer ${TOKEN}" -H "Accept: application/octet-stream" "$asset_info" -o "$out_dmg"
  else
    curl -fSL "$asset_info" -o "$out_dmg"
  fi
}

install_self_ctl() {
  local self_path
  self_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  mkdir -p "$(dirname "$CTL_BIN")"
  if [[ "$self_path" != "$CTL_BIN" ]]; then
    cp "$self_path" "$CTL_BIN"
    chmod +x "$CTL_BIN"
  fi
}

do_install_or_upgrade() {
  local mode="$1"
  local arch cur latest
  arch="$(detect_arch)"
  cur="$(installed_version)"

  echo "[WANG Control] 正在查询 GitHub 最新版本 (${REPO})..."
  local json
  json="$(fetch_release_json)" || {
    echo "获取 Release 失败！若仓库为私有，请登录 gh CLI 或传入 --token ghp_xxx"
    exit 1
  }
  latest="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("tag_name","").lstrip("v"))' <<<"$json")"

  if [[ "$mode" == "upgrade" && "$FORCE" != "1" && "$cur" == "$latest" ]]; then
    echo "当前已是最新版本 v${cur}，无需升级（如需强制重装可加 --force）。"
    exit 0
  fi

  save_env
  local tmp_dir tmp_dmg mnt_dir
  tmp_dir="$(mktemp -d /tmp/wangcontrol-XXXXXX)"
  tmp_dmg="${tmp_dir}/WangControl.dmg"
  mnt_dir="${tmp_dir}/mnt"
  mkdir -p "$mnt_dir"
  trap 'hdiutil detach "$mnt_dir" -force >/dev/null 2>&1 || true; rm -rf "$tmp_dir"' EXIT

  echo "[1/4] 正在下载 WANG Control v${latest} (macOS ${arch})..."
  download_latest_dmg "$arch" "$tmp_dmg"

  echo "[2/4] 正在关闭旧实例并挂载镜像..."
  osascript -e 'quit app "WangControl"' >/dev/null 2>&1 || true
  osascript -e 'quit app "TimControl"' >/dev/null 2>&1 || true
  sleep 1
  hdiutil attach -nobrowse -readonly -mountpoint "$mnt_dir" "$tmp_dmg" >/dev/null

  echo "[3/4] 正在安装到 ${APP_PATH} 并移除隔离属性..."
  rm -rf "$APP_PATH"
  cp -R "${mnt_dir}/WangControl.app" "$APP_PATH"
  xattr -cr "$APP_PATH" || true
  local sign_id=""
  if security find-identity -v -p codesigning 2>/dev/null | grep -q "WangControl Local Sign"; then
    sign_id="WangControl Local Sign"
  elif security find-identity -v -p codesigning 2>/dev/null | grep -q "TimControl Local Sign"; then
    sign_id="TimControl Local Sign"
  fi
  if [[ -n "$sign_id" ]]; then
    codesign --force --deep --preserve-metadata=entitlements --sign "$sign_id" "$APP_PATH" >/dev/null 2>&1 || true
  fi

  # Clean up legacy TimControl.app bundle (user data in ~/Library/Application Support/TimControl is preserved & auto-migrated!)
  if [[ -d "$LEGACY_APP_PATH" ]]; then
    echo "  → 已移除旧版 ${LEGACY_APP_PATH}（您的中转列表、主机密钥与探针配置将在首次启动时自动无损迁移）"
    rm -rf "$LEGACY_APP_PATH" || true
  fi
  rm -f /usr/local/bin/timcontrol-ctl "${HOME}/.local/bin/timcontrol-ctl" 2>/dev/null || true

  echo "[4/4] 安装快捷命令 ${CTL_BIN}..."
  install_self_ctl

  echo ""
  echo "=== WANG Control v${latest} 安装/升级完成！==="
  echo "以后随时可在终端运行："
  echo "  一键升级: ${CTL_BIN} upgrade"
  echo "  一键卸载: ${CTL_BIN} uninstall"
  echo "正在启动 WANG Control..."
  open "$APP_PATH"
}

do_uninstall() {
  echo "[WANG Control] 正在退出并卸载..."
  osascript -e 'quit app "WangControl"' >/dev/null 2>&1 || true
  sleep 1
  rm -rf "$APP_PATH"
  if [[ "$PURGE" == "1" ]]; then
    rm -rf "${HOME}/Library/Application Support/WangControl" "${HOME}/Library/Application Support/wangcontrol-desktop" "$CONFIG_DIR"
    echo "已彻底清理应用配置与缓存。"
  fi
  rm -f "$CTL_BIN"
  echo "=== WANG Control 已卸载完成！==="
}

do_status() {
  local cur latest
  cur="$(installed_version)"
  echo "当前已安装版本 : ${cur}"
  echo "GitHub 仓库    : ${REPO}"
  if json="$(fetch_release_json 2>/dev/null)"; then
    latest="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("tag_name",""))' <<<"$json")"
    echo "GitHub 最新版本: ${latest}"
  else
    echo "GitHub 最新版本: (无法查询，请配置 gh 或 --token)"
  fi
}

case "$CMD" in
  install)   do_install_or_upgrade install ;;
  upgrade)   do_install_or_upgrade upgrade ;;
  uninstall) do_uninstall ;;
  status)    do_status ;;
  *)
    cat <<EOF
WANG Control macOS 一键管理脚本
用法:
  $0 install   [--token ghp_xxx] [--repo owner/repo]   一键下载安装最新版 WangControl.app
  $0 upgrade   [--force]                               一键升级到 GitHub 最新版本
  $0 uninstall [--purge]                               一键卸载（加 --purge 连同配置清理）
  $0 status                                            查看当前版本与最新版本
EOF
    ;;
esac
