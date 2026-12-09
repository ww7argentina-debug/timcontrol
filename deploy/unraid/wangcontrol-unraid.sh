#!/bin/bash
# WANG Control — Unraid OS Native Installer & Manager
# Designed specifically for Unraid's RAM-root + USB flash (/boot) architecture:
#   - Zero systemd dependency (uses /etc/rc.d/rc.wangcontrol-agent + /boot/config/go)
#   - Survives every Unraid reboot & runs even BEFORE Array starts (Maintenance Mode safe!)
#   - Zero USB flash wear (live traffic ledger runs in RAM /var/run/wangcontrol/)
#   - Full one-click remote upgrade support from WANG Control desktop app!
set -euo pipefail

REPO="${WANGCONTROL_REPO:-wwintj/wangcontrol}"
TOKEN="${WANGCONTROL_GITHUB_TOKEN:-}"
FLASH_DIR="/boot/config/plugins/wangcontrol"
RUN_BIN="/usr/local/bin/wangcontrol-agent"
RC_LINK="/etc/rc.d/rc.wangcontrol-agent"
CTL_BIN="/usr/local/sbin/wangcontrol-ctl"
GO_FILE="/boot/config/go"
LOG_FILE="/var/log/wangcontrol-agent.log"

if [[ ! -d /boot/config ]]; then
  echo "[!] 警告：未检测到 /boot/config（看起来不像标准 Unraid 环境），将回退到 /etc/wangcontrol。"
  FLASH_DIR="/etc/wangcontrol"
fi

ACTION="install"
if [[ $# -gt 0 && "${1:-}" != -* ]]; then
  ACTION="$1"
  shift
fi

DEVICE_NAME="$(hostname)"
DEVICE_GROUP="Unraid"
LAN_PORT="17890"
NO_LAN="0"
RELAY_URL=""
RELAY_SECRET=""
ACCESS_SECRET=""
PURGE="0"
declare -a EXTRA_RELAYS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)          DEVICE_NAME="${2:-$DEVICE_NAME}"; shift 2 ;;
    --group)         DEVICE_GROUP="${2:-Unraid}"; shift 2 ;;
    --lan-port)      LAN_PORT="${2:-17890}"; shift 2 ;;
    --no-lan)        NO_LAN="1"; shift ;;
    --relay)         RELAY_URL="${2:-}"; shift 2 ;;
    --relay-secret)  RELAY_SECRET="${2:-}"; shift 2 ;;
    --add-relay)     EXTRA_RELAYS+=("${2:-}|${RELAY_SECRET}"); shift 2 ;;
    --extra-relay)   EXTRA_RELAYS+=("${2:-}"); shift 2 ;;
    --access-secret) ACCESS_SECRET="${2:-}"; shift 2 ;;
    --repo)          REPO="${2:-$REPO}"; shift 2 ;;
    --token)         TOKEN="${2:-}"; shift 2 ;;
    --purge)         PURGE="1"; shift ;;
    -h|--help)       ACTION="help"; shift ;;
    *)               echo "未知参数: $1"; exit 1 ;;
  esac
done

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64)  echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "不支持的 CPU 架构: $(uname -m)" >&2; exit 1 ;;
  esac
}

download_binary() {
  local asset="$1"
  local dest="$2"
  local url="https://github.com/${REPO}/releases/latest/download/${asset}"
  local tmp="${dest}.dl.$$"
  rm -f "$tmp"

  local -a auth_hdr=()
  if [[ -n "$TOKEN" ]]; then
    auth_hdr=(-H "Authorization: Bearer ${TOKEN}")
  fi

  echo "正在下载 ${asset} ..."
  if curl -fsSL --connect-timeout 15 --max-time 40 "${auth_hdr[@]}" "$url" -o "$tmp" 2>/dev/null; then
    if [[ -f "$tmp" && "$(stat -c%s "$tmp" 2>/dev/null || echo 0)" -gt 1048576 ]]; then
      chmod 755 "$tmp"
      mv -f "$tmp" "$dest"
      return 0
    fi
  fi
  rm -f "$tmp"

  if [[ -z "$TOKEN" ]]; then
    echo "直连 GitHub 较慢，自动切换国内加速镜像拉取..."
    local mirror="https://gh-proxy.com/${url}"
    if curl -fsSL --connect-timeout 15 --max-time 120 "$mirror" -o "$tmp"; then
      if [[ -f "$tmp" && "$(stat -c%s "$tmp" 2>/dev/null || echo 0)" -gt 1048576 ]]; then
        chmod 755 "$tmp"
        mv -f "$tmp" "$dest"
        return 0
      fi
    fi
    rm -f "$tmp"
  fi

  echo "下载 ${asset} 失败，请检查 Unraid 网络连接后重试！" >&2
  return 1
}

write_rc_and_boot_scripts() {
  mkdir -p "$FLASH_DIR" /var/run/wangcontrol

  cat >"${FLASH_DIR}/rc.wangcontrol-agent" <<EOF
#!/bin/bash
FLASH_DIR="${FLASH_DIR}"
RUN_BIN="${RUN_BIN}"
CFG_FILE="${FLASH_DIR}/agent.json"
RUN_DIR="/var/run/wangcontrol"
WATCH_PID="\${RUN_DIR}/watchdog.pid"
AGENT_PID="\${RUN_DIR}/agent.pid"
LOG_FILE="${LOG_FILE}"

ensure_bin() {
  mkdir -p "\$RUN_DIR" /usr/local/bin
  if [[ ! -x "\$RUN_BIN" && -f "\${FLASH_DIR}/wangcontrol-agent" ]]; then
    cp -f "\${FLASH_DIR}/wangcontrol-agent" "\$RUN_BIN"
    chmod 755 "\$RUN_BIN"
  fi
}

is_running() {
  if [[ -f "\$AGENT_PID" ]]; then
    local pid
    pid="\$(cat "\$AGENT_PID" 2>/dev/null || true)"
    if [[ -n "\$pid" ]] && kill -0 "\$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

do_start() {
  ensure_bin
  if is_running; then
    echo "WANG Control Agent 已在运行 (PID \$(cat "\$AGENT_PID"))"
    return 0
  fi
  if [[ ! -x "\$RUN_BIN" ]]; then
    echo "未找到可执行的 \$RUN_BIN" >&2
    return 1
  fi
  # Clean any stale watchdog
  if [[ -f "\$WATCH_PID" ]]; then
    local wp
    wp="\$(cat "\$WATCH_PID" 2>/dev/null || true)"
    [[ -n "\$wp" ]] && kill "\$wp" 2>/dev/null || true
    rm -f "\$WATCH_PID"
  fi
  nohup bash -c '
    echo \$\$ > "'"\$WATCH_PID"'"
    while true; do
      "'"\$RUN_BIN"'" --config "'"\$CFG_FILE"'" >> "'"\$LOG_FILE"'" 2>&1 &
      child=\$!
      echo \$child > "'"\$AGENT_PID"'"
      wait \$child || true
      rm -f "'"\$AGENT_PID"'"
      sleep 3
    done
  ' >/dev/null 2>&1 </dev/null &
  sleep 1
  if is_running; then
    echo "WANG Control Agent 已启动 (PID \$(cat "\$AGENT_PID"))"
  else
    echo "WANG Control Agent 正在后台启动，日志: \$LOG_FILE"
  fi
}

do_stop() {
  if [[ -f "\$WATCH_PID" ]]; then
    local wp
    wp="\$(cat "\$WATCH_PID" 2>/dev/null || true)"
    [[ -n "\$wp" ]] && kill "\$wp" 2>/dev/null || true
    rm -f "\$WATCH_PID"
  fi
  if [[ -f "\$AGENT_PID" ]]; then
    local ap
    ap="\$(cat "\$AGENT_PID" 2>/dev/null || true)"
    if [[ -n "\$ap" ]] && kill -0 "\$ap" 2>/dev/null; then
      kill "\$ap" 2>/dev/null || true
      for _ in 1 2 3 4 5; do
        kill -0 "\$ap" 2>/dev/null || break
        sleep 0.4
      done
      kill -9 "\$ap" 2>/dev/null || true
    fi
    rm -f "\$AGENT_PID"
  fi
  pkill -f "wangcontrol-agent --config \${CFG_FILE}" 2>/dev/null || true
  echo "WANG Control Agent 已停止"
}

case "\${1:-status}" in
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_stop; sleep 0.4; do_start ;;
  status)
    if is_running; then
      echo "运行中 (PID \$(cat "\$AGENT_PID")) · \$("\$RUN_BIN" --version 2>/dev/null || echo unknown)"
    else
      echo "未运行"
      exit 1
    fi
    ;;
  *)
    echo "用法: \$0 {start|stop|restart|status}"
    exit 1
    ;;
esac
EOF
  chmod 755 "${FLASH_DIR}/rc.wangcontrol-agent"
  cp -f "${FLASH_DIR}/rc.wangcontrol-agent" "$RC_LINK"
  chmod 755 "$RC_LINK"

  cat >"${FLASH_DIR}/boot-start.sh" <<EOF
#!/bin/bash
# Restores WANG Control Agent from Unraid USB flash into RAM at boot (before Array start)
FLASH_DIR="${FLASH_DIR}"
for i in \$(seq 1 45); do
  if ip route 2>/dev/null | grep -q "^default "; then
    break
  fi
  sleep 1
done
mkdir -p /usr/local/bin /usr/local/sbin /etc/rc.d /var/run/wangcontrol
cp -f "\${FLASH_DIR}/wangcontrol-agent" "${RUN_BIN}"
chmod 755 "${RUN_BIN}"
cp -f "\${FLASH_DIR}/rc.wangcontrol-agent" "${RC_LINK}"
chmod 755 "${RC_LINK}"
if [[ -f "\${FLASH_DIR}/wangcontrol-unraid.sh" ]]; then
  ln -sf "\${FLASH_DIR}/wangcontrol-unraid.sh" "${CTL_BIN}"
fi
"${RC_LINK}" start
EOF
  chmod 755 "${FLASH_DIR}/boot-start.sh"
}

register_go_boot_hook() {
  [[ -d /boot/config ]] || return 0
  touch "$GO_FILE"
  # Remove any previous WANG Control block cleanly
  local tmp="${GO_FILE}.wc.$$"
  awk '
    /# >>> WANG Control Unraid >>>/ { skip=1; next }
    /# <<< WANG Control Unraid <<</ { skip=0; next }
    !skip { print }
  ' "$GO_FILE" > "$tmp"
  cat >> "$tmp" <<EOF
# >>> WANG Control Unraid >>>
if [ -x ${FLASH_DIR}/boot-start.sh ]; then
  ${FLASH_DIR}/boot-start.sh &
fi
# <<< WANG Control Unraid <<<
EOF
  mv -f "$tmp" "$GO_FILE"
}

remove_go_boot_hook() {
  [[ -f "$GO_FILE" ]] || return 0
  local tmp="${GO_FILE}.wc.$$"
  awk '
    /# >>> WANG Control Unraid >>>/ { skip=1; next }
    /# <<< WANG Control Unraid <<</ { skip=0; next }
    !skip { print }
  ' "$GO_FILE" > "$tmp"
  mv -f "$tmp" "$GO_FILE"
}

persist_self_ctl() {
  local self_src="${BASH_SOURCE[0]:-}"
  if [[ -n "$self_src" && -f "$self_src" ]]; then
    local self_real dst_real
    self_real="$(readlink -f "$self_src" 2>/dev/null || echo "$self_src")"
    dst_real="$(readlink -f "${FLASH_DIR}/wangcontrol-unraid.sh" 2>/dev/null || echo "${FLASH_DIR}/wangcontrol-unraid.sh")"
    if [[ "$self_real" != "$dst_real" ]]; then
      cp -f "$self_src" "${FLASH_DIR}/wangcontrol-unraid.sh"
    fi
    chmod 755 "${FLASH_DIR}/wangcontrol-unraid.sh"
    ln -sf "${FLASH_DIR}/wangcontrol-unraid.sh" "$CTL_BIN"
  fi
}

do_install() {
  local arch
  arch="$(detect_arch)"
  mkdir -p "$FLASH_DIR" /usr/local/bin /usr/local/sbin /var/run/wangcontrol

  if [[ -x "$RC_LINK" ]]; then
    "$RC_LINK" stop >/dev/null 2>&1 || true
  fi

  echo "[1/4] 下载 WANG Control Unraid 专用被控端 (linux-${arch})..."
  download_binary "wangcontrol-agent-linux-${arch}" "${FLASH_DIR}/wangcontrol-agent"
  cp -f "${FLASH_DIR}/wangcontrol-agent" "$RUN_BIN"
  chmod 755 "$RUN_BIN"

  echo "[2/4] 写入持久化配置 ${FLASH_DIR}/agent.json（实时流量走内存，零 U 盘损耗）..."
  local -a args=(
    --config "${FLASH_DIR}/agent.json"
    --name "$DEVICE_NAME"
    --group "$DEVICE_GROUP"
    --lan-port "$LAN_PORT"
    --github-repo "$REPO"
    --save
  )
  [[ "$NO_LAN" == "1" ]] && args+=(--no-lan)
  [[ -n "$RELAY_URL" ]] && args+=(--relay "$RELAY_URL")
  [[ -n "$RELAY_SECRET" ]] && args+=(--relay-secret "$RELAY_SECRET")
  [[ -n "$ACCESS_SECRET" ]] && args+=(--access-secret "$ACCESS_SECRET")
  [[ -n "$TOKEN" ]] && args+=(--github-token "$TOKEN")
  "$RUN_BIN" "${args[@]}" --print-config >/dev/null

  if [[ ${#EXTRA_RELAYS[@]} -gt 0 ]]; then
    local er er_url er_sec
    for er in "${EXTRA_RELAYS[@]}"; do
      er_url="${er%%|*}"
      er_sec="${er#*|}"
      [[ -z "$er_url" ]] && continue
      "$RUN_BIN" --config "${FLASH_DIR}/agent.json" --add-relay "$er_url" --relay-secret "$er_sec" --save --print-config >/dev/null
    done
  fi

  echo "[3/4] 注册 Unraid 开机自启 (/boot/config/go + /etc/rc.d/rc.wangcontrol-agent)..."
  write_rc_and_boot_scripts
  register_go_boot_hook
  persist_self_ctl

  echo "[4/4] 启动 WANG Control Agent..."
  "$RC_LINK" start

  local final_secret
  final_secret="$(grep -o '"access_secret"[[:space:]]*:[[:space:]]*"[^"]*"' "${FLASH_DIR}/agent.json" | head -n1 | sed 's/.*"access_secret"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/')"
  local lan_ip
  lan_ip="$(ip -4 addr show br0 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1 | head -n1)"
  [[ -z "$lan_ip" ]] && lan_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"

  echo ""
  echo "============================================================"
  echo "  WANG Control Unraid 版安装成功！"
  echo "============================================================"
  echo "  主机名称 : ${DEVICE_NAME} (分组: ${DEVICE_GROUP})"
  echo "  内网地址 : ${lan_ip:-未知}:${LAN_PORT}"
  echo "  访问密钥 : ${final_secret:-已写入 agent.json}"
  echo "  持久化   : ${FLASH_DIR}（重启 Unraid 自动恢复，阵列未启动也在线）"
  echo "  管理命令 : wangcontrol-ctl status | upgrade | restart | logs | uninstall"
  echo "============================================================"
}

do_upgrade() {
  local arch
  arch="$(detect_arch)"
  download_binary "wangcontrol-agent-linux-${arch}" "${FLASH_DIR}/wangcontrol-agent"
  cp -f "${FLASH_DIR}/wangcontrol-agent" "$RUN_BIN"
  chmod 755 "$RUN_BIN"
  write_rc_and_boot_scripts
  "$RC_LINK" restart
  "$RUN_BIN" --version
}

do_uninstall() {
  echo "正在卸载 WANG Control Unraid 版..."
  if [[ -x "$RC_LINK" ]]; then
    "$RC_LINK" stop || true
  fi
  remove_go_boot_hook
  rm -f "$RC_LINK" "$RUN_BIN" "$CTL_BIN" "$LOG_FILE"
  rm -rf /var/run/wangcontrol
  if [[ "$PURGE" == "1" ]]; then
    rm -rf "$FLASH_DIR"
    echo "已彻底清理 U 盘配置目录: ${FLASH_DIR}"
  else
    echo "U 盘配置已保留在 ${FLASH_DIR}（如需彻底删除请加 --purge）"
  fi
  echo "卸载完成！"
}

case "$ACTION" in
  install)   do_install ;;
  upgrade)   do_upgrade ;;
  start)     "$RC_LINK" start ;;
  stop)      "$RC_LINK" stop ;;
  restart)   "$RC_LINK" restart ;;
  status)    "$RC_LINK" status ;;
  logs)      tail -n 60 "$LOG_FILE" 2>/dev/null || echo "暂无日志" ;;
  uninstall) do_uninstall ;;
  *)
    cat <<'HELP'
WANG Control Unraid 专用管理工具
用法：
  wangcontrol-ctl install [--name 名称] [--group Unraid] [--relay URL --relay-secret 密钥] [--access-secret 密码]
  wangcontrol-ctl status
  wangcontrol-ctl upgrade
  wangcontrol-ctl restart | start | stop
  wangcontrol-ctl logs
  wangcontrol-ctl uninstall [--purge]
HELP
    ;;
esac
