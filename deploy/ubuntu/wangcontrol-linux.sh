#!/usr/bin/env bash
set -euo pipefail

# WANG Control Ubuntu / Linux 一键安装与全生命周期管理工具
#
# 1) 家庭/局域网 Ubuntu/Debian 桌面一键安装（免手动 sudo，自动配置 X11 + 防火墙 + root 服务）：
#   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh
#
# 2) 公网 1C1G Ubuntu/Debian VPS 一键安装（中转 + 零冗余无桌面被控端 + 自动检测 443/反代/证书/DNS）：
#   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh install-vps --domain 你的域名
#
# 3) 从旧版 TimControl 一键无损迁移到 WANG Control（保留全部密钥、中转、证书、流量记录，支持远程终端内执行）：
#   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh migrate
#
# 4) 常用管理命令：
#   sudo wangcontrol-ctl status                                   # 查看状态、密钥与中转配置
#   sudo wangcontrol-ctl enable-tls --domain 你的域名              # 一键启用原生 443 TLS（自动匹配 acme.sh/Let's Encrypt 证书，零反代）
#   sudo wangcontrol-ctl detect-proxy [--domain 你的域名]          # 检测 80/443 反代、面板与 SSL 证书
#   sudo wangcontrol-ctl add-relay --relay URL --relay-secret S   # 为本机追加/更新备用中转（多中转容灾）
#   sudo wangcontrol-ctl upgrade [--force]                        # 一键在线升级
#   sudo wangcontrol-ctl install-desktop                          # 为无显示器服务器配置 1080p 虚拟桌面
#   sudo wangcontrol-ctl uninstall [--purge]                      # 一键卸载

DEFAULT_REPO="wwintj/wangcontrol"
CONFIG_DIR="/etc/wangcontrol"
LEGACY_CONFIG_DIR="/etc/timcontrol"
ENV_FILE="${CONFIG_DIR}/cli.env"
CTL_BIN="/usr/local/bin/wangcontrol-ctl"
AGENT_BIN="/usr/local/bin/wangcontrol-agent"
RELAY_BIN="/usr/local/bin/wangcontrol-relay"

if [[ $EUID -ne 0 ]]; then
  _self_base="$(basename "$0" 2>/dev/null || echo bash)"
  if command -v sudo >/dev/null 2>&1 && [[ -f "$0" && "$_self_base" != "bash" && "$_self_base" != "sh" && "$_self_base" != "-bash" ]]; then
    exec sudo -E bash "$0" "$@"
  fi
  echo "请使用 root 权限运行本脚本（非 root 用户请使用 curl ... -o /tmp/wc.sh && bash /tmp/wc.sh ... 或先切换 root）。" >&2
  exit 1
fi

REPO="${WANGCONTROL_GITHUB_REPO:-${TIMCONTROL_GITHUB_REPO:-$DEFAULT_REPO}}"
TOKEN="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
RELAY_URL=""
ADD_RELAY_URL=""
EXTRA_RELAYS=()
RELAY_SECRET=""
ACCESS_SECRET=""
DOMAIN=""
TLS_CERT=""
TLS_KEY=""
TLS_PORT="443"
DEVICE_NAME="$(hostname)"
DEVICE_GROUP=""
LAN_PORT="17890"
LAN_PORT_SET="0"
RELAY_PORT="17880"
NO_LAN="0"
NO_BEACON="0"
NO_AGENT_TOUCH="0"
WITH_DESKTOP="0"
FORCE="0"
PURGE="0"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi
if [[ "$REPO" == "ww7argentina-debug/timcontrol" || "$REPO" == "wwintj/timcontrol" ]]; then
  REPO="$DEFAULT_REPO"
fi

# Zero-arg or direct flag invocation defaults to install-agent (seamless curl | sudo bash!)
if [[ $# -eq 0 ]]; then
  CMD="install-agent"
elif [[ "$1" == --* ]]; then
  CMD="install-agent"
else
  CMD="$1"
  shift || true
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --relay) RELAY_URL="$2"; shift 2 ;;
    --add-relay) ADD_RELAY_URL="$2"; shift 2 ;;
    --extra-relay) EXTRA_RELAYS+=("$2"); shift 2 ;;
    --relay-secret|--secret) RELAY_SECRET="$2"; shift 2 ;;
    --access-secret) ACCESS_SECRET="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --cert|--tls-cert) TLS_CERT="$2"; shift 2 ;;
    --key|--tls-key) TLS_KEY="$2"; shift 2 ;;
    --tls-port) TLS_PORT="$2"; shift 2 ;;
    --name) DEVICE_NAME="$2"; shift 2 ;;
    --group) DEVICE_GROUP="$2"; shift 2 ;;
    --lan-port) LAN_PORT="$2"; LAN_PORT_SET="1"; shift 2 ;;
    --port) RELAY_PORT="$2"; shift 2 ;;
    --no-lan) NO_LAN="1"; shift ;;
    --no-beacon) NO_BEACON="1"; shift ;;
    --no-agent-touch) NO_AGENT_TOUCH="1"; shift ;;
    --with-desktop) WITH_DESKTOP="1"; shift ;;
    --force) FORCE="1"; shift ;;
    --purge) PURGE="1"; shift ;;
    -h|--help) CMD="help"; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

# Sanitize --domain (strip http(s)://, ws(s)://, and trailing path/slash)
if [[ -n "$DOMAIN" ]]; then
  DOMAIN="${DOMAIN#https://}"
  DOMAIN="${DOMAIN#http://}"
  DOMAIN="${DOMAIN#wss://}"
  DOMAIN="${DOMAIN#ws://}"
  DOMAIN="${DOMAIN%%/*}"
fi

if [[ -z "$DEVICE_GROUP" ]]; then
  if [[ "$CMD" == "install-vps" ]]; then
    DEVICE_GROUP="Overseas VPS"
  elif [[ -n "$RELAY_URL" || -n "$ADD_RELAY_URL" ]]; then
    DEVICE_GROUP="Ubuntu / VPS"
  else
    DEVICE_GROUP="Home LAN"
  fi
fi

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "不支持的架构: $(uname -m)" >&2; exit 1 ;;
  esac
}

detect_lan_ip() {
  local ip
  for ip in $(hostname -I 2>/dev/null || true); do
    if [[ "$ip" =~ ^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.) ]]; then
      echo "$ip"
      return
    fi
  done
  echo "$(hostname -I 2>/dev/null | awk '{print $1}')"
}

detect_public_ip() {
  local ip=""
  ip="$(curl -4 -fsSL --max-time 4 https://api.ipify.org 2>/dev/null | tr -d '[:space:]' || true)"
  [[ -z "$ip" ]] && ip="$(curl -4 -fsSL --max-time 4 https://ifconfig.me/ip 2>/dev/null | tr -d '[:space:]' || true)"
  [[ -z "$ip" ]] && ip="$(curl -4 -fsSL --max-time 4 https://icanhazip.com 2>/dev/null | tr -d '[:space:]' || true)"
  [[ -z "$ip" ]] && ip="$(detect_lan_ip)"
  echo "${ip:-YOUR_VPS_IP}"
}

resolve_domain_ipv4() {
  local dom="$1"
  local ip=""
  [[ -z "$dom" ]] && return 0
  if command -v getent >/dev/null 2>&1; then
    ip="$(getent ahostsv4 "$dom" 2>/dev/null | awk 'NR==1 {print $1}' || true)"
  fi
  if [[ -z "$ip" ]] && command -v dig >/dev/null 2>&1; then
    ip="$(dig +short A "$dom" 2>/dev/null | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || true)"
  fi
  if [[ -z "$ip" ]] && command -v python3 >/dev/null 2>&1; then
    ip="$(python3 -c 'import socket,sys
try:
    print(socket.gethostbyname(sys.argv[1]))
except Exception:
    pass' "$dom" 2>/dev/null || true)"
  fi
  echo "$ip"
}

has_graphical_desktop() {
  if ls /tmp/.X11-unix/X* >/dev/null 2>&1 || ls /run/user/*/wayland-* >/dev/null 2>&1; then
    return 0
  fi
  if [[ -d /etc/gdm3 || -d /etc/lightdm || -d /etc/sddm || -x /usr/bin/gnome-shell || -x /usr/bin/xfce4-session || -x /usr/bin/plasmashell ]]; then
    return 0
  fi
  return 1
}

read_json_field() {
  local file="$1"
  local field="$2"
  if [[ ! -f "$file" ]]; then
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1]))
    v=d.get(sys.argv[2],"")
    print("" if v is None else v)
except Exception:
    pass' "$file" "$field"
  else
    grep -oE "\"${field}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$file" | head -n 1 | sed -E 's/.*:[[:space:]]*"([^"]*)"/\1/' || true
  fi
}

read_agent_relays() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1]))
    urls=[]
    ru=(d.get("relay_url") or "").strip()
    if ru:
        for p in ru.split(","):
            p=p.strip()
            if p and p not in urls:
                urls.append(p)
    for ep in (d.get("relays") or []):
        u=(ep.get("url") or "").strip()
        if u and u not in urls:
            urls.append(u)
    print(", ".join(urls))
except Exception:
    pass' "$file"
  else
    read_json_field "$file" "relay_url"
  fi
}

save_env() {
  mkdir -p "$CONFIG_DIR"
  cat >"$ENV_FILE" <<EOF
REPO="${REPO}"
TOKEN="${TOKEN}"
EOF
  chmod 600 "$ENV_FILE"
}

fetch_release_json() {
  if [[ -z "$TOKEN" ]] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh api "repos/${REPO}/releases/latest"
    return
  fi
  local auth_header=()
  [[ -n "$TOKEN" ]] && auth_header=(-H "Authorization: Bearer ${TOKEN}")
  curl -fsSL -H "Accept: application/vnd.github+json" "${auth_header[@]}" \
    "https://api.github.com/repos/${REPO}/releases/latest"
}

download_asset() {
  local asset_name="$1"
  local dst_path="$2"

  if [[ -z "$TOKEN" ]] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    local tmpdir
    tmpdir="$(mktemp -d)"
    gh release download --repo "$REPO" --pattern "$asset_name" --dir "$tmpdir"
    install -m 0755 "${tmpdir}/${asset_name}" "$dst_path"
    rm -rf "$tmpdir"
    return
  fi

  local tmpfile="${dst_path}.tmp"

  # Public repo direct download avoids GitHub REST API 60/hr rate-limit on shared VPS IPs and needs no python3!
  if [[ -z "$TOKEN" ]]; then
    local direct_url="https://github.com/${REPO}/releases/latest/download/${asset_name}"
    if curl -fSL --retry 2 --retry-delay 2 "$direct_url" -o "$tmpfile"; then
      chmod 0755 "$tmpfile"
      mv -f "$tmpfile" "$dst_path"
      return
    fi
    rm -f "$tmpfile"
  fi

  local json dl_url
  json="$(fetch_release_json)" || {
    echo "获取最新版本信息失败，请检查网络连接后重试。" >&2
    exit 1
  }
  dl_url="$(python3 -c '
import json, sys
rel = json.load(sys.stdin)
name = sys.argv[1]
use_api = sys.argv[2] == "1"
for a in rel.get("assets", []):
    if a["name"] == name:
        print(a["url"] if use_api else a["browser_download_url"])
        sys.exit(0)
sys.exit(1)
' "$asset_name" "$([[ -n "$TOKEN" ]] && echo 1 || echo 0)" <<<"$json")"

  if [[ -n "$TOKEN" ]]; then
    curl -fSL -H "Authorization: Bearer ${TOKEN}" -H "Accept: application/octet-stream" "$dl_url" -o "$tmpfile"
  else
    curl -fSL "$dl_url" -o "$tmpfile"
  fi
  chmod 0755 "$tmpfile"
  mv -f "$tmpfile" "$dst_path"
}

install_self_ctl() {
  local base_name
  base_name="$(basename "$0" 2>/dev/null || echo bash)"
  if [[ -f "$0" && "$base_name" != "bash" && "$base_name" != "sh" && "$base_name" != "-bash" ]]; then
    local self_path
    self_path="$(cd "$(dirname "$0")" && pwd)/${base_name}"
    if [[ "$self_path" != "$CTL_BIN" ]]; then
      install -m 0755 "$self_path" "$CTL_BIN"
    fi
  else
    # Piped via `curl ... | sudo bash`: download script directly into wangcontrol-ctl
    download_asset "wangcontrol-linux.sh" "$CTL_BIN" 2>/dev/null || true
  fi
}

configure_ubuntu_x11() {
  local gdm_conf="/etc/gdm3/custom.conf"
  if [[ -f "$gdm_conf" ]]; then
    if ! grep -Eq '^[[:space:]]*WaylandEnable=false' "$gdm_conf"; then
      if grep -Eq '^[[:space:]]*#[[:space:]]*WaylandEnable=false' "$gdm_conf"; then
        sed -i 's/^[[:space:]]*#[[:space:]]*WaylandEnable=false/WaylandEnable=false/' "$gdm_conf"
      elif grep -Eq '^\[daemon\]' "$gdm_conf"; then
        sed -i '/^\[daemon\]/a WaylandEnable=false' "$gdm_conf"
      else
        printf '\n[daemon]\nWaylandEnable=false\n' >> "$gdm_conf"
      fi
    fi
  fi
}

detect_desktop_status_hint() {
  local is_wayland="0"
  if command -v loginctl >/dev/null 2>&1; then
    local sid stype
    for sid in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
      stype="$(loginctl show-session "$sid" -p Type --value 2>/dev/null || true)"
      if [[ "$stype" == "wayland" ]]; then
        is_wayland="1"
        break
      fi
    done
  fi
  if [[ "$is_wayland" == "0" ]] && ls /run/user/*/wayland-* >/dev/null 2>&1; then
    is_wayland="1"
  fi

  if [[ "$is_wayland" == "1" ]]; then
    echo "已自动配置 X11 模式 → 请重启一次 Ubuntu（执行 sudo reboot）即生效"
  elif ls /tmp/.X11-unix/X* >/dev/null 2>&1; then
    echo "X11 桌面已就绪（无需重启，立即可用）"
  else
    echo "无图形桌面（纯终端/文件模式，Mac 连接后自动进入终端）"
  fi
}

detect_port_listener() {
  local port="$1"
  local line=""
  if command -v ss >/dev/null 2>&1; then
    line="$(ss -tlnp 2>/dev/null | awk -v p=":${port}" '$4 ~ p"$" {print $0}' | head -n 1 || true)"
  elif command -v netstat >/dev/null 2>&1; then
    line="$(netstat -tlnp 2>/dev/null | awk -v p=":${port}" '$4 ~ p"$" {print $0}' | head -n 1 || true)"
  fi
  echo "$line"
}

extract_proc_name() {
  local sock_line="$1"
  local proc=""
  proc="$(echo "$sock_line" | sed -nE 's/.*users:\(\("([^"]+)".*/\1/p' || true)"
  if [[ -z "$proc" ]]; then
    proc="$(echo "$sock_line" | awk '{print $NF}' | sed -E 's|^[0-9]+/||' || true)"
  fi
  echo "$proc"
}

FOUND_CERT=""
FOUND_KEY=""

find_cert_pair_for_domain() {
  local dom="$1"
  FOUND_CERT=""
  FOUND_KEY=""
  [[ -z "$dom" ]] && return 1

  local parent_wild=""
  if [[ "$dom" == *.*.* ]]; then
    parent_wild="*.${dom#*.}"
  fi

  local candidates=()
  local dir d
  for d in "$dom" "$parent_wild"; do
    [[ -z "$d" ]] && continue
    # acme.sh (root & normal user homes)
    candidates+=(
      "/root/.acme.sh/${d}_ecc/fullchain.cer|/root/.acme.sh/${d}_ecc/${d}.key"
      "/root/.acme.sh/${d}/fullchain.cer|/root/.acme.sh/${d}/${d}.key"
      "/root/.acme.sh/${d}_ecc/${d}.cer|/root/.acme.sh/${d}_ecc/${d}.key"
      "/root/.acme.sh/${d}/${d}.cer|/root/.acme.sh/${d}/${d}.key"
      "/etc/letsencrypt/live/${d}/fullchain.pem|/etc/letsencrypt/live/${d}/privkey.pem"
      "/www/server/panel/vhost/cert/${d}/fullchain.pem|/www/server/panel/vhost/cert/${d}/privkey.pem"
      "/etc/nginx/ssl/${d}.pem|/etc/nginx/ssl/${d}.key"
      "/etc/nginx/ssl/${d}.crt|/etc/nginx/ssl/${d}.key"
      "/etc/nginx/certs/${d}.pem|/etc/nginx/certs/${d}.key"
      "/etc/nginx/certs/${d}.crt|/etc/nginx/certs/${d}.key"
    )
    for dir in /home/*/.acme.sh/"${d}_ecc" /home/*/.acme.sh/"${d}"; do
      [[ -d "$dir" ]] || continue
      candidates+=(
        "${dir}/fullchain.cer|${dir}/${d}.key"
        "${dir}/${d}.cer|${dir}/${d}.key"
      )
    done
  done

  local pair c k
  for pair in "${candidates[@]}"; do
    c="${pair%%|*}"
    k="${pair#*|}"
    if [[ -s "$c" && -s "$k" ]]; then
      FOUND_CERT="$c"
      FOUND_KEY="$k"
      return 0
    fi
  done
  return 1
}

open_firewall_tcp_port() {
  local port="$1"
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow "${port}/tcp" >/dev/null 2>&1 || true
    echo "  → 已在 UFW 防火墙放行 TCP ${port}"
  fi
  if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --add-port="${port}/tcp" >/dev/null 2>&1 || true
    firewall-cmd --permanent --add-port="${port}/tcp" >/dev/null 2>&1 || true
    echo "  → 已在 firewalld 防火墙放行 TCP ${port}"
  fi
  if command -v nft >/dev/null 2>&1; then
    local nft_rules
    nft_rules="$(nft list ruleset 2>/dev/null || true)"
    if echo "$nft_rules" | grep -Eq 'hook input.*policy drop'; then
      if ! echo "$nft_rules" | grep -Eq "tcp dport ${port}[[:space:]]+accept"; then
        if nft list chain inet filter input >/dev/null 2>&1; then
          nft insert rule inet filter input tcp dport "$port" accept 2>/dev/null && \
            echo "  → 已在 nftables (inet filter input) 放行 TCP ${port}" || true
        elif nft list chain ip filter input >/dev/null 2>&1; then
          nft insert rule ip filter input tcp dport "$port" accept 2>/dev/null && \
            echo "  → 已在 nftables (ip filter input) 放行 TCP ${port}" || true
        fi
      fi
    fi
  fi
  if command -v iptables >/dev/null 2>&1; then
    if iptables -S INPUT 2>/dev/null | grep -Eq '(-j REJECT|-j DROP|-P INPUT DROP)'; then
      if ! iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null; then
        iptables -I INPUT 1 -p tcp --dport "$port" -j ACCEPT 2>/dev/null || true
        echo "  → 已在系统 iptables 前部插入放行 TCP ${port}（适配甲骨文云 OCI / 默认防火墙）"
      fi
      if command -v netfilter-persistent >/dev/null 2>&1; then
        netfilter-persistent save >/dev/null 2>&1 || true
      elif [[ -d /etc/iptables ]]; then
        iptables-save >/etc/iptables/rules.v4 2>/dev/null || true
      fi
    fi
  fi
}

detect_vps_proxy_and_tls() {
  local dom="${DOMAIN:-}"
  local display_dom="${dom:-relay.你的域名.com}"
  local pub_ip
  pub_ip="$(detect_public_ip)"

  local sock443 sock80 proc443 proc80
  sock443="$(detect_port_listener 443)"
  sock80="$(detect_port_listener 80)"
  proc443="$(extract_proc_name "$sock443")"
  proc80="$(extract_proc_name "$sock80")"

  # Detect panels & installed web/proxy servers
  local panels=()
  if [[ -d /opt/1panel ]] || command -v 1pctl >/dev/null 2>&1; then panels+=("1Panel"); fi
  if [[ -d /www/server/panel ]]; then panels+=("宝塔面板(BT)"); fi
  if [[ -d /etc/caddy ]] || command -v caddy >/dev/null 2>&1; then panels+=("Caddy"); fi
  if [[ -d /etc/nginx || -d /www/server/nginx ]] || command -v nginx >/dev/null 2>&1; then panels+=("Nginx"); fi
  if [[ -d /opt/1panel/apps/openresty ]] || command -v openresty >/dev/null 2>&1; then panels+=("OpenResty"); fi
  if command -v apache2 >/dev/null 2>&1; then panels+=("Apache2"); fi
  if command -v traefik >/dev/null 2>&1; then panels+=("Traefik"); fi
  if command -v haproxy >/dev/null 2>&1; then panels+=("HAProxy"); fi

  # Detect existing SSL cert directories (never prints private key contents!)
  local cert_hits=()
  local d base
  for base in /etc/letsencrypt/live /www/server/panel/vhost/cert /etc/nginx/ssl /etc/nginx/certs /root/.acme.sh; do
    if [[ -d "$base" ]]; then
      for d in "$base"/*; do
        [[ -d "$d" ]] || continue
        local bname
        bname="$(basename "$d")"
        [[ "$bname" == "README" || "$bname" == "acme.sh" || "$bname" == "account.conf" || "$bname" == "ca" || "$bname" == "deploy" || "$bname" == "dnsapi" || "$bname" == "notify" || "$bname" == "http.header" ]] && continue
        cert_hits+=("${base}/${bname}")
        [[ ${#cert_hits[@]} -ge 6 ]] && break 2
      done
    fi
  done
  if [[ -d /opt/1panel/apps/openresty ]]; then
    while IFS= read -r d; do
      [[ -n "$d" ]] && cert_hits+=("$d")
      [[ ${#cert_hits[@]} -ge 8 ]] && break
    done < <(find /opt/1panel/apps/openresty -maxdepth 5 -type d -name ssl 2>/dev/null || true)
  fi

  local ufw_state="未安装/未启用"
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw_state="已启用 (active)"
  fi

  local mem_mb
  mem_mb="$(free -m 2>/dev/null | awk '/^Mem:/ {print $2}' || echo '?')"

  echo ""
  echo "================================================================"
  echo "  WANG Control VPS 端口 / 反代 / 证书自动检测报告"
  echo "----------------------------------------------------------------"
  echo "  公网 IPv4       : ${pub_ip}"
  [[ -n "$dom" ]] && echo "  目标域名        : ${dom}"
  echo "  主机内存 / 架构 : ${mem_mb} MB / $(detect_arch)"
  echo "  UFW 防火墙      : ${ufw_state}"
  if [[ -n "$sock443" ]]; then
    echo "  443 端口占用    : 已占用 → ${proc443:-未知进程}"
  else
    echo "  443 端口占用    : 空闲（未被占用）"
  fi
  if [[ -n "$sock80" ]]; then
    echo "  80  端口占用    : 已占用 → ${proc80:-未知进程}"
  else
    echo "  80  端口占用    : 空闲（未被占用）"
  fi
  if [[ ${#panels[@]} -gt 0 ]]; then
    echo "  检测到组件/面板 : ${panels[*]}"
  else
    echo "  检测到组件/面板 : 无（纯净系统）"
  fi
  if [[ ${#cert_hits[@]} -gt 0 ]]; then
    echo "  发现证书目录    : ${cert_hits[*]}"
  else
    echo "  发现证书目录    : 未在常见路径发现现成证书"
  fi
  echo "----------------------------------------------------------------"

  # Tailored recommendation based on what actually listens on 443!
  local p443_lc
  p443_lc="$(echo "${proc443:-}" | tr '[:upper:]' '[:lower:]')"

  if [[ -z "$sock443" ]]; then
    if [[ -n "$dom" ]] && find_cert_pair_for_domain "$dom"; then
      echo "  [检测结论] 443 端口空闲且已发现现成域名证书！"
      echo "  ▶ 方式 A（最省内存 · 零反代原生 TLS，0 额外进程，自动热更新证书）："
      echo "      sudo wangcontrol-ctl enable-tls --domain ${dom}"
      echo "    （检测到证书：${FOUND_CERT}；执行后自动监听 443 并放行 iptables，Mac 填 wss://${dom}）"
      echo ""
      echo "  ▶ 方式 B（零 TLS 最快直用 · 端到端流量本就 AES-256-GCM 加密）："
      echo "    放行 TCP ${RELAY_PORT}，Mac 直接填写：ws://${dom}:${RELAY_PORT}"
    else
      echo "  [检测结论] 443 端口空闲！推荐以下两种接入方式（任选其一）："
      echo ""
      echo "  ▶ 方式 A（推荐 · 域名 wss://${display_dom}，自动免费 HTTPS 证书）："
      echo "    安装超轻量 Caddy 并写入 /etc/caddy/Caddyfile："
      echo "      apt-get update && apt-get install -y caddy"
      echo "      cat >/etc/caddy/Caddyfile <<'CADDY'"
      echo "      ${display_dom} {"
      echo "          reverse_proxy 127.0.0.1:${RELAY_PORT}"
      echo "      }"
      echo "      CADDY"
      echo "      systemctl enable --now caddy && systemctl reload caddy"
      echo "    （若已有证书也可用：sudo wangcontrol-ctl enable-tls --domain ${display_dom} --cert 证书路径 --key 私钥路径）"
      echo ""
      echo "  ▶ 方式 B（零反代最快直用 · 端到端流量本就 AES-256-GCM 加密）："
      echo "    在云厂商安全组放行 TCP ${RELAY_PORT}，Mac 直接填写："
      if [[ -n "$dom" ]]; then
        echo "      ws://${dom}:${RELAY_PORT}"
      else
        echo "      ws://${pub_ip}:${RELAY_PORT}"
      fi
    fi
  elif [[ "$p443_lc" == *wangcontrol-rel* || "$p443_lc" == *timcontrol-rela* ]]; then
    echo "  [检测结论] 443 端口已由 WANG Control 原生 TLS 中转 (wangcontrol-relay) 接管！"
    echo "  ▶ Mac 端直接填写：wss://${display_dom}（已启用证书自动热更新，零额外反代进程）"
  elif [[ "$p443_lc" == *nginx* || "$p443_lc" == *openresty* ]]; then
    echo "  [检测结论] 443 端口正由 Nginx / OpenResty 占用！"
    if [[ -d /www/server/panel ]]; then
      echo "  ▶ 检测到【宝塔面板】：可在 网站 → ${display_dom} → 反向代理 中"
      echo "    添加目标 URL: http://127.0.0.1:${RELAY_PORT}（务必勾选 WebSocket 支持）"
    elif [[ -d /opt/1panel ]]; then
      echo "  ▶ 检测到【1Panel】：可在 网站 → ${display_dom} → 反向代理 中"
      echo "    添加代理地址: http://127.0.0.1:${RELAY_PORT}（或粘贴下方配置）"
    fi
    echo ""
    echo "  ▶ Nginx / OpenResty 反代配置片段（复制进 ${display_dom} 的 443 server 块）："
    echo "      location / {"
    echo "          proxy_pass http://127.0.0.1:${RELAY_PORT};"
    echo "          proxy_http_version 1.1;"
    echo "          proxy_set_header Upgrade \$http_upgrade;"
    echo "          proxy_set_header Connection \"upgrade\";"
    echo "          proxy_set_header Host \$host;"
    echo "          proxy_set_header X-Real-IP \$remote_addr;"
    echo "          proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;"
    echo "          proxy_read_timeout 3600s;"
    echo "          proxy_send_timeout 3600s;"
    echo "      }"
    echo "    重载命令：nginx -t && systemctl reload nginx（或面板内重载）"
    echo "    完成后 Mac 填写：wss://${display_dom}"
    echo "    （或先免改 Nginx 直接放行 TCP ${RELAY_PORT}，用 ws://${dom:-$pub_ip}:${RELAY_PORT}）"
  elif [[ "$p443_lc" == *caddy* ]]; then
    echo "  [检测结论] 443 端口正由 Caddy 占用！直接追加 3 行到 /etc/caddy/Caddyfile："
    echo "      ${display_dom} {"
    echo "          reverse_proxy 127.0.0.1:${RELAY_PORT}"
    echo "      }"
    echo "    然后执行：systemctl reload caddy"
    echo "    完成后 Mac 填写：wss://${display_dom}"
  elif [[ "$p443_lc" == *xray* || "$p443_lc" == *v2ray* || "$p443_lc" == *sing-box* || "$p443_lc" == *hysteria* || "$p443_lc" == *trojan* || "$p443_lc" == *realm* ]]; then
    echo "  [检测结论] 443 端口正由网络代理服务 (${proc443}) 占用！"
    echo "  ⚠ 强烈建议【不要】动 443 端口，避免影响原有服务。"
    echo "  ▶ 推荐直接使用独立中转端口（所有桌面/终端/文件数据均已 ECDH + AES-256-GCM 端到端加密）："
    echo "    1. 在云厂商安全组放行 TCP ${RELAY_PORT}"
    echo "    2. Mac 端中转地址填写：ws://${dom:-$pub_ip}:${RELAY_PORT}"
  else
    echo "  [检测结论] 443 端口正由 ${proc443:-其他服务} 占用。"
    echo "  ▶ 方案 1：在你现有的 ${proc443:-反代} 中，将 ${display_dom} 的 HTTPS/WebSocket 反代到 http://127.0.0.1:${RELAY_PORT}，Mac 填 wss://${display_dom}。"
    echo "  ▶ 方案 2（最省事）：在云厂商安全组放行 TCP ${RELAY_PORT}，Mac 直接填 ws://${dom:-$pub_ip}:${RELAY_PORT}。"
  fi
  echo "================================================================"
}

setup_headless_desktop() {
  echo "[WANG Control] 正在安装 1080p 无头虚拟桌面 (Xorg Dummy + XFCE4)..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y \
    xserver-xorg-core xserver-xorg-video-dummy xserver-xorg-input-void \
    x11-xserver-utils dbus-x11 xfce4 xfce4-terminal xclip fonts-noto-cjk

  cat >/etc/X11/xorg-wangcontrol-dummy.conf <<'EOF'
Section "Device"
    Identifier "DummyDevice"
    Driver "dummy"
    VideoRam 256000
EndSection
Section "Monitor"
    Identifier "DummyMonitor"
    HorizSync 28.0-80.0
    VertRefresh 48.0-75.0
    Modeline "1920x1080_60.00" 173.00 1920 2048 2248 2576 1080 1083 1088 1120 -hsync +vsync
    Modeline "1280x720_60.00"  74.50  1280 1344 1472 1664 720  723  728  748  -hsync +vsync
EndSection
Section "Screen"
    Identifier "DummyScreen"
    Device "DummyDevice"
    Monitor "DummyMonitor"
    DefaultDepth 24
    SubSection "Display"
        Depth 24
        Modes "1920x1080_60.00" "1280x720_60.00"
    EndSubSection
EndSection
EOF

  cat >/usr/local/bin/wangcontrol-start-desktop.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
export DISPLAY=:0
Xorg :0 -config /etc/X11/xorg-wangcontrol-dummy.conf -noreset +extension GLX +extension RANDR +extension RENDER +extension XTEST &
XPID=$!
sleep 2
exec dbus-launch --exit-with-session startxfce4
wait $XPID
EOF
  chmod +x /usr/local/bin/wangcontrol-start-desktop.sh

  cat >/etc/systemd/system/wangcontrol-desktop.service <<'EOF'
[Unit]
Description=WANG Control Headless Virtual Desktop (Xorg Dummy + XFCE4)
After=network.target
[Service]
Type=simple
ExecStart=/usr/local/bin/wangcontrol-start-desktop.sh
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now wangcontrol-desktop
  systemctl restart wangcontrol-agent 2>/dev/null || true
  echo "无头虚拟桌面 (1920x1080) 已启动！"
}

do_install_relay() {
  local quiet_summary="${1:-0}"
  local arch
  arch="$(detect_arch)"
  save_env
  install_self_ctl

  echo "[Relay 1/4] 正在下载最新中转服务 wangcontrol-relay-linux-${arch}..."
  systemctl stop wangcontrol-relay 2>/dev/null || true
  download_asset "wangcontrol-relay-linux-${arch}" "$RELAY_BIN"

  echo "[Relay 2/4] 生成配置文件 ${CONFIG_DIR}/relay.json..."
  mkdir -p "$CONFIG_DIR"
  if [[ -z "$RELAY_SECRET" ]]; then
    if [[ -f "${CONFIG_DIR}/relay.json" ]]; then
      RELAY_SECRET="$(read_json_field "${CONFIG_DIR}/relay.json" "relay_secret")"
    fi
    [[ -z "$RELAY_SECRET" ]] && RELAY_SECRET="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi

  cat >"${CONFIG_DIR}/relay.json" <<EOF
{
  "listen_addr": ":${RELAY_PORT}",
  "relay_secret": "${RELAY_SECRET}",
  "github_repo": "${REPO}",
  "github_token": "${TOKEN}"
}
EOF
  chmod 600 "${CONFIG_DIR}/relay.json"

  echo "[Relay 3/4] 注册并启动 systemd 服务..."
  cat >/etc/systemd/system/wangcontrol-relay.service <<EOF
[Unit]
Description=WANG Control VPS Rendezvous & Encrypted Relay Server
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
ExecStart=${RELAY_BIN} --config ${CONFIG_DIR}/relay.json
Restart=always
RestartSec=3
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now wangcontrol-relay

  echo "[Relay 4/4] 放行系统防火墙端口 ${RELAY_PORT}/tcp..."
  open_firewall_tcp_port "$RELAY_PORT"

  if [[ "$quiet_summary" != "1" ]]; then
    local pub_ip
    pub_ip="$(detect_public_ip)"
    echo ""
    echo "================================================================"
    echo "  WANG Control 中转服务一键安装完成！"
    echo "----------------------------------------------------------------"
    if [[ -n "$DOMAIN" ]]; then
      echo "  推荐域名地址  : wss://${DOMAIN}（配置下方 443 反代后生效）"
      echo "  直连端口地址  : ws://${DOMAIN}:${RELAY_PORT}"
    else
      echo "  Relay URL     : ws://${pub_ip}:${RELAY_PORT}"
    fi
    echo "  Relay Secret  : ${RELAY_SECRET}"
    echo "  常用管理命令  : sudo wangcontrol-ctl status | detect-proxy | upgrade"
    echo "================================================================"
    detect_vps_proxy_and_tls
  fi
}

do_install_agent() {
  local quiet_summary="${1:-0}"
  local arch
  arch="$(detect_arch)"
  save_env
  install_self_ctl

  echo "[Agent 1/6] 正在下载最新被控端 wangcontrol-agent-linux-${arch}..."
  systemctl stop wangcontrol-agent 2>/dev/null || true
  download_asset "wangcontrol-agent-linux-${arch}" "$AGENT_BIN"

  local is_headless="0"
  if [[ "$WITH_DESKTOP" != "1" ]] && ! has_graphical_desktop; then
    is_headless="1"
  fi

  if [[ "$is_headless" == "1" ]]; then
    echo "[Agent 2/6] 检测到无图形桌面服务器（1C1G 零冗余模式），跳过 ffmpeg/xclip/xdotool 与桌面依赖！"
    echo "[Agent 3/6] 跳过 X11/GDM3 配置（纯终端 + 文件管理，零额外内存/磁盘占用）..."
  else
    echo "[Agent 2/6] 启用内核 uinput 模块、剪贴板/中文输入与 H.264 编码组件..."
    modprobe uinput 2>/dev/null || true
    echo "uinput" >/etc/modules-load.d/wangcontrol-uinput.conf
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq || true
      apt-get install -y -qq xclip xdotool ffmpeg va-driver-all >/dev/null 2>&1 || apt-get install -y -qq xclip xdotool ffmpeg >/dev/null 2>&1 || true
    fi

    echo "[Agent 3/6] 配置桌面 X11 采集兼容性（Ubuntu 24.04 GDM3）..."
    configure_ubuntu_x11
  fi

  echo "[Agent 4/6] 生成并写入配置 ${CONFIG_DIR}/agent.json..."
  mkdir -p "$CONFIG_DIR"
  local args=(--config "${CONFIG_DIR}/agent.json" --name "$DEVICE_NAME" --group "$DEVICE_GROUP" --lan-port "$LAN_PORT" --github-repo "$REPO" --save --print-config)
  [[ "$NO_BEACON" == "1" ]] && args+=(--no-beacon)
  [[ "$NO_LAN" == "1" ]] && args+=(--no-lan)
  [[ -n "$RELAY_URL" ]] && args+=(--relay "$RELAY_URL")
  [[ -n "$ADD_RELAY_URL" ]] && args+=(--add-relay "$ADD_RELAY_URL")
  [[ -n "$RELAY_SECRET" ]] && args+=(--relay-secret "$RELAY_SECRET")
  [[ -n "$ACCESS_SECRET" ]] && args+=(--access-secret "$ACCESS_SECRET")
  [[ -n "$TOKEN" ]] && args+=(--github-token "$TOKEN")
  "$AGENT_BIN" "${args[@]}" >/dev/null

  if [[ ${#EXTRA_RELAYS[@]} -gt 0 ]]; then
    local er er_url er_sec
    for er in "${EXTRA_RELAYS[@]}"; do
      er_url="${er%%|*}"
      er_sec="${er#*|}"
      [[ "$er_url" == "$er" ]] && er_sec=""
      if [[ -n "$er_url" ]]; then
        local eargs=(--config "${CONFIG_DIR}/agent.json" --add-relay "$er_url" --save --print-config)
        [[ -n "$er_sec" ]] && eargs+=(--relay-secret "$er_sec")
        "$AGENT_BIN" "${eargs[@]}" >/dev/null
      fi
    done
  fi

  echo "[Agent 5/6] 注册并启动开机自启 root systemd 服务..."
  cat >/etc/systemd/system/wangcontrol-agent.service <<EOF
[Unit]
Description=WANG Control Full-Privilege Remote Desktop Agent
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=root
ExecStart=${AGENT_BIN} --config ${CONFIG_DIR}/agent.json
Restart=always
RestartSec=3
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now wangcontrol-agent

  if [[ "$NO_LAN" == "1" ]]; then
    echo "[Agent 6/6] 已禁用公网直连端口 ${LAN_PORT}（仅走加密中转，零额外端口暴露）..."
  elif [[ "$NO_BEACON" == "1" ]]; then
    echo "[Agent 6/6] 已启用公网直连端口 ${LAN_PORT}/tcp（全程 E2EE 加密，已关闭局域网广播），正在放行防火墙..."
    open_firewall_tcp_port "$LAN_PORT"
  else
    echo "[Agent 6/6] 放行局域网防火墙端口（${LAN_PORT}/tcp 与 17891/udp）..."
    open_firewall_tcp_port "$LAN_PORT"
    if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
      ufw allow 17891/udp >/dev/null || true
    fi
  fi

  if [[ "$WITH_DESKTOP" == "1" ]]; then
    setup_headless_desktop
  fi

  if [[ "$quiet_summary" != "1" ]]; then
    local final_name final_secret lan_ip desk_hint agent_ver
    final_name="$(read_json_field "${CONFIG_DIR}/agent.json" "device_name")"
    [[ -z "$final_name" ]] && final_name="$DEVICE_NAME"
    final_secret="$(read_json_field "${CONFIG_DIR}/agent.json" "access_secret")"
    lan_ip="$(detect_lan_ip)"
    [[ -z "$lan_ip" ]] && lan_ip="127.0.0.1"
    desk_hint="$(detect_desktop_status_hint)"
    agent_ver="$("$AGENT_BIN" --version 2>/dev/null || echo 'latest')"

    echo ""
    echo "================================================================"
    echo "  WANG Control (Ubuntu 被控端) 一键安装完成！"
    echo "----------------------------------------------------------------"
    echo "  设备名称 (Name)     : ${final_name}"
    echo "  安装版本 (Version)  : ${agent_ver}"
    if [[ "$NO_LAN" != "1" ]]; then
      echo "  局域网地址 (LAN)    : ${lan_ip}:${LAN_PORT}"
    else
      echo "  接入方式 (Mode)     : 纯加密中转模式（未开放 17890）"
    fi
    echo "  连接密钥 (Secret)   : ${final_secret}"
    echo "  运行权限 (Service)  : root (systemd 开机自启)"
    echo "  桌面状态 (Display)  : ${desk_hint}"
    echo "----------------------------------------------------------------"
    echo "  Mac 端连接：打开 WANG Control -> 发现此设备 -> 粘贴上方密钥即可！"
    echo "  常用管理  ：sudo wangcontrol-ctl status | add-relay | upgrade | uninstall"
    echo "================================================================"
  fi
}

do_install_vps() {
  echo "================================================================"
  echo "  WANG Control 1C1G 公网 VPS 一键部署（中转 + 零冗余无桌面被控端）"
  echo "================================================================"
  # On a public VPS, default to disabling direct 17890 listener unless user explicitly set --lan-port
  if [[ "$LAN_PORT_SET" != "1" ]]; then
    NO_LAN="1"
  fi

  # 1. Install & start Relay server first (populates RELAY_SECRET!)
  do_install_relay "1"

  # 2. Point local VPS Agent to its own loopback Relay (zero external hop!)
  if [[ -z "$RELAY_URL" ]]; then
    RELAY_URL="ws://127.0.0.1:${RELAY_PORT}"
  fi
  do_install_agent "1"

  local pub_ip final_name final_secret agent_ver relay_ver
  pub_ip="$(detect_public_ip)"
  final_name="$(read_json_field "${CONFIG_DIR}/agent.json" "device_name")"
  [[ -z "$final_name" ]] && final_name="$DEVICE_NAME"
  final_secret="$(read_json_field "${CONFIG_DIR}/agent.json" "access_secret")"
  agent_ver="$("$AGENT_BIN" --version 2>/dev/null || echo 'latest')"
  relay_ver="$("$RELAY_BIN" --version 2>/dev/null || echo 'latest')"

  local preferred_url="ws://${pub_ip}:${RELAY_PORT}"
  if [[ -n "$DOMAIN" ]]; then
    preferred_url="wss://${DOMAIN}"
    [[ "$TLS_PORT" != "443" ]] && preferred_url="wss://${DOMAIN}:${TLS_PORT}"
  fi

  # 3. Fully automatic TLS provisioning when --domain is provided:
  #    - Case 1: TLS_PORT (443) free + existing cert -> native TLS on :443 (hot-reload)
  #    - Case 2: TLS_PORT (443) free + no existing cert -> built-in Let's Encrypt autocert on :443
  #    - Case 3: TLS_PORT (443) occupied (e.g. Nginx/Caddy) + existing cert -> DO NOT touch 443;
  #              automatically enable native TLS on free port 17881 (wss://<domain>:17881)!
  #    - Case 4: TLS_PORT (443) occupied + no cert -> keep :17880 & print reverse-proxy snippet.
  local auto_tls_enabled="0"
  local tls_fallback_from_443="0"
  local port443_owner=""
  if [[ -n "$DOMAIN" ]]; then
    local sock_tls proc_tls proc_tls_lc
    sock_tls="$(detect_port_listener "$TLS_PORT")"
    proc_tls="$(extract_proc_name "$sock_tls")"
    proc_tls_lc="$(echo "${proc_tls:-}" | tr '[:upper:]' '[:lower:]')"
    if [[ -z "$sock_tls" || "$proc_tls_lc" == *wangcontrol-rel* || "$proc_tls_lc" == *timcontrol-rela* ]]; then
      if find_cert_pair_for_domain "$DOMAIN"; then
        echo ""
        echo "[Auto-TLS] 检测到 ${TLS_PORT} 端口可用且已有 ${DOMAIN} 现成证书，自动启用原生 TLS（热重载）..."
        do_enable_tls
        auto_tls_enabled="1"
      elif [[ "$TLS_PORT" == "443" ]]; then
        echo ""
        echo "[Auto-TLS] 检测到 443 端口空闲且本机暂无 ${DOMAIN} 证书，自动启用内置 Let's Encrypt 免费签发模式（免 Nginx/Caddy/80端口）..."
        do_enable_tls
        auto_tls_enabled="1"
      fi
    elif find_cert_pair_for_domain "$DOMAIN"; then
      port443_owner="${proc_tls:-其他服务}"
      local alt_port="17881"
      if [[ "$alt_port" == "$RELAY_PORT" ]]; then
        alt_port="17882"
      fi
      local alt_sock alt_proc alt_proc_lc
      alt_sock="$(detect_port_listener "$alt_port")"
      alt_proc="$(extract_proc_name "$alt_sock")"
      alt_proc_lc="$(echo "${alt_proc:-}" | tr '[:upper:]' '[:lower:]')"
      if [[ -z "$alt_sock" || "$alt_proc_lc" == *wangcontrol-rel* || "$alt_proc_lc" == *timcontrol-rela* ]]; then
        echo ""
        echo "[Auto-TLS] 检测到 ${TLS_PORT} 端口正被 ${port443_owner} 占用，为不影响现有服务，自动改用 ${alt_port} 端口加载已有证书启用原生 WSS..."
        TLS_PORT="$alt_port"
        preferred_url="wss://${DOMAIN}:${TLS_PORT}"
        do_enable_tls
        auto_tls_enabled="1"
        tls_fallback_from_443="1"
      fi
    fi
  fi

  if [[ "$auto_tls_enabled" != "1" ]]; then
    # Auto-detect 443 / Nginx / 1Panel / BT / Caddy / TLS Certs and print tailored config!
    detect_vps_proxy_and_tls
  fi

  echo ""
  echo "================================================================"
  echo "  ✅ WANG Control VPS 一键部署全部完成！（1C1G 零冗余模式）"
  echo "----------------------------------------------------------------"
  echo "  已装组件         : ${relay_ver} + ${agent_ver}"
  echo "  本机公网 IPv4    : ${pub_ip}"
  if [[ "$auto_tls_enabled" == "1" ]]; then
    echo "  中转监听         : :${TLS_PORT} (原生 HTTPS/WSS) + 127.0.0.1:${RELAY_PORT} (本地回环)"
  else
    echo "  中转监听端口     : :${RELAY_PORT} (systemd 开机自启)"
  fi
  echo "  中转密钥 (Relay) : ${RELAY_SECRET}"
  if [[ -n "$DOMAIN" ]]; then
    if [[ "$auto_tls_enabled" == "1" ]]; then
      if [[ "$tls_fallback_from_443" == "1" ]]; then
        echo "  443 保护状态     : 443 仍归 ${port443_owner} 独享（零影响）"
        echo "  中转地址 (就绪)  : ${preferred_url}  （请把 Mac 端该节点地址填为含 :${TLS_PORT} 端口！）"
      else
        echo "  中转地址 (就绪)  : ${preferred_url}  （原生 TLS 已自动启用，请确认安全组已放行 TCP ${TLS_PORT}）"
      fi
    else
      echo "  中转地址 (推荐)  : ${preferred_url}  （完成上方 443 反代/证书配置后可用）"
      echo "  中转地址 (直连)  : ws://${DOMAIN}:${RELAY_PORT}  （放行 TCP ${RELAY_PORT} 立即可用）"
    fi
  else
    echo "  中转地址 (直连)  : ws://${pub_ip}:${RELAY_PORT}  （放行 TCP ${RELAY_PORT} 立即可用）"
  fi
  echo "----------------------------------------------------------------"
  echo "  本 VPS 设备名    : ${final_name}（无桌面，Mac 连上自动进「概览监控 / Root 终端 / 文件」）"
  echo "  本 VPS 访问密钥  : ${final_secret}"
  echo "----------------------------------------------------------------"
  local join_relay_url="${preferred_url}"
  if [[ -n "$DOMAIN" && "$auto_tls_enabled" != "1" ]]; then
    join_relay_url="ws://${DOMAIN}:${RELAY_PORT}"
  fi
  echo "  其他海外 VPS 接入本中转（一行命令，默认公网直连优先、中转自动兜底）："
  echo "    curl -fsSL https://github.com/${REPO}/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh install-agent --relay \"${join_relay_url}\" --relay-secret \"${RELAY_SECRET}\" --group \"Overseas VPS\" --no-beacon"
  echo "----------------------------------------------------------------"
  echo "  下一步："
  echo "    1. 回到 Mac 端「偏好设置 → 中转 VPS」填写上方中转地址与密钥并保存，侧边栏自动出现「${final_name}」。"
  echo "    2. 点击「${final_name}」，填入上方「本 VPS 访问密钥」即可查看实时监控、Root 终端与全盘文件！"
  echo "    3. 在「偏好设置 → 中转 VPS」点「一键同步」，家里其他在线主机也会立即挂载此中转！"
  echo "================================================================"
}

do_enable_tls() {
  if [[ ! -x "$RELAY_BIN" ]]; then
    echo "本机尚未安装 wangcontrol-relay，请先运行 install-vps 或 install-relay。" >&2
    exit 1
  fi

  local cert="$TLS_CERT"
  local key="$TLS_KEY"
  local tls_mode="file"

  if [[ -z "$cert" || -z "$key" ]]; then
    # If --domain omitted, try auto-picking when exactly one acme.sh cert exists
    if [[ -z "$DOMAIN" && -d /root/.acme.sh ]]; then
      local found_doms=()
      local d bn
      for d in /root/.acme.sh/*_ecc; do
        [[ -d "$d" ]] || continue
        bn="$(basename "$d")"
        found_doms+=("${bn%_ecc}")
      done
      if [[ ${#found_doms[@]} -eq 1 ]]; then
        DOMAIN="${found_doms[0]}"
        echo "[TLS] 未指定 --domain，自动识别到证书域名：${DOMAIN}"
      fi
    fi

    if [[ -z "$DOMAIN" ]]; then
      echo "请指定域名或证书路径，例如：" >&2
      echo "  sudo wangcontrol-ctl enable-tls --domain us1.example.com" >&2
      echo "  或 sudo wangcontrol-ctl enable-tls --cert /path/fullchain.cer --key /path/domain.key" >&2
      exit 1
    fi

    if find_cert_pair_for_domain "$DOMAIN"; then
      cert="$FOUND_CERT"
      key="$FOUND_KEY"
      tls_mode="file"
    elif [[ "$TLS_PORT" == "443" ]]; then
      tls_mode="autocert"
    else
      echo "未在本机找到 ${DOMAIN} 的现成证书，且自定义端口 ${TLS_PORT} 无法使用内置 443 自动签发。" >&2
      echo "请改用 443 端口自动签发，或手动指定 --cert 与 --key。" >&2
      exit 1
    fi
  fi

  local sock proc proc_lc
  sock="$(detect_port_listener "$TLS_PORT")"
  proc="$(extract_proc_name "$sock")"
  proc_lc="$(echo "${proc:-}" | tr '[:upper:]' '[:lower:]')"
  if [[ -n "$sock" && "$proc_lc" != *wangcontrol-rel* && "$proc_lc" != *timcontrol-rela* ]]; then
    echo "错误：端口 ${TLS_PORT} 正被其他进程占用（${proc:-未知进程}），已安全中止，避免影响原有服务。" >&2
    echo "如需改用其他端口可加 --tls-port 8443，或通过现有反代转发到 127.0.0.1:${RELAY_PORT}。" >&2
    exit 1
  fi

  local local_loopback_port="$RELAY_PORT"
  if [[ "$TLS_PORT" == "$local_loopback_port" ]]; then
    local_loopback_port="17889"
  fi

  if [[ "$tls_mode" == "file" ]]; then
    if [[ ! -s "$cert" || ! -s "$key" ]]; then
      echo "证书或私钥文件不存在或为空：cert=${cert} key=${key}" >&2
      exit 1
    fi
    echo "[TLS 1/4] 检测到本机已有证书文件（将自动热重载续期证书）："
    echo "  Cert : ${cert}"
    echo "  Key  : ${key}"
    echo "[TLS 2/4] 写入原生 TLS 配置（公网 :${TLS_PORT} HTTPS/WSS + 本地回环 127.0.0.1:${local_loopback_port}）..."
    "$RELAY_BIN" --config "${CONFIG_DIR}/relay.json" \
      --listen ":${TLS_PORT}" \
      --local-listen "127.0.0.1:${local_loopback_port}" \
      --tls-cert "$cert" \
      --tls-key "$key" \
      --save --print-config >/dev/null
  else
    echo "[TLS 1/4] 本机暂无 ${DOMAIN} 现成证书，启用内置 Let's Encrypt 自动签发（TLS-ALPN-01，仅需 443 端口）..."
    mkdir -p "${CONFIG_DIR}/certs"
    chmod 700 "${CONFIG_DIR}/certs"
    echo "[TLS 2/4] 写入内置 Auto-TLS 配置（公网 :443 HTTPS/WSS + 本地回环 127.0.0.1:${local_loopback_port}）..."
    "$RELAY_BIN" --config "${CONFIG_DIR}/relay.json" \
      --listen ":443" \
      --local-listen "127.0.0.1:${local_loopback_port}" \
      --auto-tls-domain "$DOMAIN" \
      --auto-tls-cache "${CONFIG_DIR}/certs" \
      --save --print-config >/dev/null
  fi

  echo "[TLS 3/4] 放行系统防火墙 TCP ${TLS_PORT}..."
  open_firewall_tcp_port "$TLS_PORT"

  echo "[TLS 4/4] 重启 wangcontrol-relay 并校验 HTTPS 连通性..."
  systemctl restart wangcontrol-relay
  sleep 1
  if ! systemctl is-active --quiet wangcontrol-relay; then
    echo "错误：wangcontrol-relay 启动失败，最近日志如下：" >&2
    journalctl -u wangcontrol-relay -n 20 --no-pager >&2 || true
    exit 1
  fi

  local local_ok="0"
  local pub_ok="0"
  local pub_direct_ok="0"
  local pub_ip dns_ip
  pub_ip="$(detect_public_ip)"
  dns_ip="$(resolve_domain_ipv4 "$DOMAIN")"

  if [[ "$tls_mode" == "file" ]]; then
    if curl -kfsS --max-time 4 "https://127.0.0.1:${TLS_PORT}/health" >/dev/null 2>&1; then
      local_ok="1"
    fi
  else
    # Trigger immediate Let's Encrypt TLS-ALPN-01 issuance on first request
    echo "  → 正在触发 Let's Encrypt 自动签发 ${DOMAIN} 证书（约 3~10 秒）..."
  fi
  if [[ -n "$DOMAIN" ]]; then
    local test_url="https://${DOMAIN}/health"
    [[ "$TLS_PORT" != "443" ]] && test_url="https://${DOMAIN}:${TLS_PORT}/health"
    local wait_sec="6"
    [[ "$tls_mode" == "autocert" ]] && wait_sec="18"
    if curl -fsS --max-time "$wait_sec" "$test_url" >/dev/null 2>&1; then
      pub_ok="1"
      local_ok="1"
      pub_direct_ok="1"
    elif [[ "$pub_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      # Bypass stale DNS/DDNS to verify whether our actual public IP:port is reachable!
      if curl -fsS --max-time 5 --resolve "${DOMAIN}:${TLS_PORT}:${pub_ip}" "$test_url" >/dev/null 2>&1 || \
         curl -kfsS --max-time 5 "https://${pub_ip}:${TLS_PORT}/health" >/dev/null 2>&1; then
        pub_direct_ok="1"
        local_ok="1"
      fi
    fi
  fi

  local wss_url="wss://${DOMAIN:-你的域名}"
  [[ "$TLS_PORT" != "443" ]] && wss_url="${wss_url}:${TLS_PORT}"
  local rsec
  rsec="$(read_json_field "${CONFIG_DIR}/relay.json" "relay_secret")"

  echo ""
  echo "================================================================"
  if [[ "$tls_mode" == "autocert" ]]; then
    echo "  ✅ WANG Control 内置自动 TLS 中转已启用（免 Caddy/Nginx · 自动签发续期）"
  else
    echo "  ✅ WANG Control 原生 TLS 中转已启用（0 反代进程 · 自动热重载证书）"
  fi
  echo "----------------------------------------------------------------"
  echo "  公网监听     : :${TLS_PORT} (HTTPS / WSS)"
  echo "  本地回环     : 127.0.0.1:${RELAY_PORT} (本机 Agent 零延迟直连)"
  echo "  本机公网 IP  : ${pub_ip}"
  [[ -n "$DOMAIN" ]] && echo "  域名当前解析 : ${dns_ip:-未解析 (无 A 记录)}"
  if [[ "$tls_mode" == "autocert" ]]; then
    echo "  TLS 证书     : Let's Encrypt 自动签发/续期 (${CONFIG_DIR}/certs)"
  else
    echo "  TLS 证书     : ${cert}"
  fi
  echo "  中转地址     : ${wss_url}"
  [[ -n "$rsec" ]] && echo "  中转密钥     : ${rsec}"
  if [[ "$pub_ok" == "1" ]]; then
    echo "  连通性校验   : ✅ 公网 HTTPS 证书与端口完全打通！（${DOMAIN} → ${dns_ip:-$pub_ip}:${TLS_PORT}）"
  elif [[ -n "$DOMAIN" && -z "$dns_ip" ]]; then
    echo "  连通性校验   : ⚠️ 域名 ${DOMAIN} 尚未配置 A 记录！请将 DNS A 记录指向本机公网 IP：${pub_ip}"
  elif [[ -n "$DOMAIN" && -n "$dns_ip" && "$pub_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && "$dns_ip" != "$pub_ip" ]]; then
    if [[ "$pub_direct_ok" == "1" ]]; then
      echo "  连通性校验   : ⚠️ DNS/DDNS 未同步！${DOMAIN} 当前解析为 ${dns_ip}，但本机真实公网 IP 是 ${pub_ip}"
      echo "                 ✅ 已实测直连 ${pub_ip}:${TLS_PORT} 完全打通！刷新 DDNS/DNS 指向 ${pub_ip} 后客户端即自动变绿。"
    else
      echo "  连通性校验   : ⚠️ DNS/DDNS 不一致！${DOMAIN} 当前指向 ${dns_ip}，但本机真实公网 IP 是 ${pub_ip}"
      echo "                 → 请先更新 ${DOMAIN} 的 DNS/DDNS 指向 ${pub_ip}（若套了 CDN 代理，请确认开启 WebSocket 并允许回源）。"
    fi
  elif [[ "$tls_mode" == "autocert" ]]; then
    echo "  连通性校验   : ⚠️ 自动签发尚未完成 — DNS 已指向 ${dns_ip}，请确认云厂商安全组/上游防火墙已放行 TCP 443（无需 80 端口），放行后首次连接即自动签发！"
  elif [[ "$local_ok" == "1" ]]; then
    echo "  连通性校验   : ✅ 本机 ${TLS_PORT} TLS 正常；⚠️ 公网 ${pub_ip}:${TLS_PORT} 未通（可能是云厂商安全组未放行 TCP ${TLS_PORT}，或 NAT 机仅开放商家指定高位端口，可用 wangcontrol-ctl enable-tls --domain ${DOMAIN} --tls-port <端口> 切换，或直接作为纯被控机挂到已有中转免开端口）。"
  else
    echo "  连通性校验   : ⚠️ 请执行 journalctl -u wangcontrol-relay -n 20 查看日志"
  fi
  echo "================================================================"
}

do_add_relay() {
  local target_url="${ADD_RELAY_URL:-$RELAY_URL}"
  if [[ ! -x "$AGENT_BIN" ]]; then
    echo "本机尚未安装 wangcontrol-agent，请先运行安装命令。" >&2
    exit 1
  fi
  if [[ -z "$target_url" ]]; then
    echo "请指定中转地址，例如：sudo wangcontrol-ctl add-relay --relay wss://relay.example.com --relay-secret 你的密钥" >&2
    exit 1
  fi
  local args=(--config "${CONFIG_DIR}/agent.json" --add-relay "$target_url" --save --print-config)
  [[ -n "$RELAY_SECRET" ]] && args+=(--relay-secret "$RELAY_SECRET")
  "$AGENT_BIN" "${args[@]}" >/dev/null
  systemctl restart wangcontrol-agent 2>/dev/null || true
  echo "已追加/更新中转节点：${target_url}"
  echo "当前已配置的全部中转：$(read_agent_relays "${CONFIG_DIR}/agent.json")"
}

patch_migrated_json_file() {
  local json_path="$1"
  [[ -f "$json_path" ]] || return 0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
p, repo = sys.argv[1], sys.argv[2]
with open(p, "r", encoding="utf-8") as f:
    data = json.load(f)
changed = False
old_repo = (data.get("github_repo") or "").strip().lower()
if old_repo in ("", "ww7argentina-debug/timcontrol", "wwintj/timcontrol"):
    data["github_repo"] = repo
    changed = True
cache_dir = data.get("auto_tls_cache") or ""
if "/etc/timcontrol/certs" in cache_dir:
    data["auto_tls_cache"] = cache_dir.replace("/etc/timcontrol/certs", "/etc/wangcontrol/certs")
    changed = True
if changed:
    with open(p, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
' "$json_path" "$REPO" 2>/dev/null || {
      sed -i -e "s|ww7argentina-debug/timcontrol|${REPO}|g" \
             -e "s|wwintj/timcontrol|${REPO}|g" \
             -e "s|/etc/timcontrol/certs|/etc/wangcontrol/certs|g" "$json_path"
    }
  else
    sed -i -e "s|ww7argentina-debug/timcontrol|${REPO}|g" \
           -e "s|wwintj/timcontrol|${REPO}|g" \
           -e "s|/etc/timcontrol/certs|/etc/wangcontrol/certs|g" "$json_path"
  fi
  chmod 600 "$json_path" 2>/dev/null || true
}

do_migrate() {
  # If invoked inside WANG Control / TimControl Remote Terminal, our process lives inside
  # timcontrol-agent.service's cgroup and stopping that service would terminate us mid-flight!
  # Escape cleanly into an independent transient systemd unit so zero-touch remote migration succeeds.
  if [[ "${WANGCONTROL_MIGRATE_DETACHED:-0}" != "1" ]] && [[ -r /proc/self/cgroup ]] && grep -Eq '(timcontrol|wangcontrol)-agent\.service' /proc/self/cgroup 2>/dev/null; then
    if command -v systemd-run >/dev/null 2>&1; then
      local self_copy="/tmp/wangcontrol-migrate-runner.sh"
      if [[ -f "$0" ]]; then
        cp "$0" "$self_copy"
        chmod +x "$self_copy"
      else
        download_asset "wangcontrol-linux.sh" "$self_copy"
      fi
      echo "[WANG Control] 检测到正在远程终端内运行，已自动转入独立后台 systemd 任务执行无损迁移..."
      echo "  → 约 3~8 秒后新服务 wangcontrol-agent/relay 将自动上线，客户端会自动重连到 v1.0.0！"
      echo "  → 迁移日志：/var/log/wangcontrol-migrate.log"
      local unit_name="wangcontrol-migrate-$(date +%s)"
      local pass_args=(migrate --repo "$REPO")
      [[ -n "$TOKEN" ]] && pass_args+=(--token "$TOKEN")
      [[ "$FORCE" == "1" ]] && pass_args+=(--force)
      systemd-run --unit="$unit_name" --collect \
        --setenv=WANGCONTROL_MIGRATE_DETACHED=1 \
        --property=StandardOutput=append:/var/log/wangcontrol-migrate.log \
        --property=StandardError=append:/var/log/wangcontrol-migrate.log \
        /usr/bin/env bash "$self_copy" "${pass_args[@]}" >/dev/null 2>&1
      exit 0
    fi
  fi
  trap '' HUP PIPE

  local arch has_relay="0" has_agent="0" has_desktop="0"
  arch="$(detect_arch)"

  if [[ -x /usr/local/bin/timcontrol-relay || -f "${LEGACY_CONFIG_DIR}/relay.json" || -f /etc/systemd/system/timcontrol-relay.service || -x "$RELAY_BIN" || -f "${CONFIG_DIR}/relay.json" ]]; then
    has_relay="1"
  fi
  if [[ -x /usr/local/bin/timcontrol-agent || -f "${LEGACY_CONFIG_DIR}/agent.json" || -f /etc/systemd/system/timcontrol-agent.service || -x "$AGENT_BIN" || -f "${CONFIG_DIR}/agent.json" ]]; then
    has_agent="1"
  fi
  if [[ -f /etc/systemd/system/timcontrol-desktop.service || -f /etc/systemd/system/wangcontrol-desktop.service ]]; then
    has_desktop="1"
  fi

  if [[ "$has_relay" == "0" && "$has_agent" == "0" ]]; then
    echo "未在本机检测到旧版 TimControl 或 WANG Control 安装，请直接运行 install-agent 或 install-vps。" >&2
    exit 1
  fi

  echo "================================================================"
  echo "  WANG Control 无损迁移开始 ($(date '+%F %T'))"
  echo "  目标仓库: ${REPO} | 架构: ${arch} | Relay=${has_relay} Agent=${has_agent}"
  echo "================================================================"

  # Step 1: Download all required new binaries BEFORE stopping legacy services!
  save_env
  install_self_ctl
  if [[ "$has_relay" == "1" ]]; then
    echo "[迁移 1/5] 正在下载新版中转 wangcontrol-relay-linux-${arch}..."
    download_asset "wangcontrol-relay-linux-${arch}" "${RELAY_BIN}.new"
  fi
  if [[ "$has_agent" == "1" ]]; then
    echo "[迁移 1/5] 正在下载新版被控端 wangcontrol-agent-linux-${arch}..."
    download_asset "wangcontrol-agent-linux-${arch}" "${AGENT_BIN}.new"
  fi

  # Step 2: Gracefully stop legacy services so final traffic.json flushes & ports release cleanly
  echo "[迁移 2/5] 优雅停止旧版 timcontrol 服务..."
  for svc in timcontrol-agent timcontrol-relay timcontrol-desktop wangcontrol-agent wangcontrol-relay; do
    systemctl stop "$svc" 2>/dev/null || true
  done
  sleep 1

  # Move downloaded binaries into place
  if [[ "$has_relay" == "1" && -f "${RELAY_BIN}.new" ]]; then
    mv -f "${RELAY_BIN}.new" "$RELAY_BIN"
    chmod 0755 "$RELAY_BIN"
  fi
  if [[ "$has_agent" == "1" && -f "${AGENT_BIN}.new" ]]; then
    mv -f "${AGENT_BIN}.new" "$AGENT_BIN"
    chmod 0755 "$AGENT_BIN"
  fi

  # Step 3: Copy all legacy configs, traffic ledger, and TLS autocert cache to /etc/wangcontrol
  echo "[迁移 3/5] 无损复制配置文件、流量账本与 TLS 证书缓存到 ${CONFIG_DIR}..."
  mkdir -p "$CONFIG_DIR"
  if [[ -d "$LEGACY_CONFIG_DIR" ]]; then
    for fname in agent.json relay.json; do
      if [[ -f "${LEGACY_CONFIG_DIR}/${fname}" && ! -f "${CONFIG_DIR}/${fname}" ]]; then
        cp -a "${LEGACY_CONFIG_DIR}/${fname}" "${CONFIG_DIR}/${fname}"
      fi
    done
    # Always bring over traffic.json if missing or legacy is newer (flushed on stop)
    if [[ -f "${LEGACY_CONFIG_DIR}/traffic.json" ]]; then
      if [[ ! -f "${CONFIG_DIR}/traffic.json" || "${LEGACY_CONFIG_DIR}/traffic.json" -nt "${CONFIG_DIR}/traffic.json" ]]; then
        cp -a "${LEGACY_CONFIG_DIR}/traffic.json" "${CONFIG_DIR}/traffic.json"
      fi
    fi
    if [[ -d "${LEGACY_CONFIG_DIR}/certs" && ! -d "${CONFIG_DIR}/certs" ]]; then
      cp -a "${LEGACY_CONFIG_DIR}/certs" "${CONFIG_DIR}/certs"
      chmod 700 "${CONFIG_DIR}/certs" 2>/dev/null || true
    fi
  fi
  patch_migrated_json_file "${CONFIG_DIR}/agent.json"
  patch_migrated_json_file "${CONFIG_DIR}/relay.json"
  if [[ -f /etc/modules-load.d/timcontrol-uinput.conf ]]; then
    mv -f /etc/modules-load.d/timcontrol-uinput.conf /etc/modules-load.d/wangcontrol-uinput.conf 2>/dev/null || true
  fi

  # Step 4: Register new systemd units and remove legacy units/binaries
  echo "[迁移 4/5] 注册 wangcontrol systemd 服务并清理旧版单元..."
  if [[ "$has_relay" == "1" ]]; then
    cat >/etc/systemd/system/wangcontrol-relay.service <<EOF
[Unit]
Description=WANG Control VPS Rendezvous & Encrypted Relay Server
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
ExecStart=${RELAY_BIN} --config ${CONFIG_DIR}/relay.json
Restart=always
RestartSec=3
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  fi
  if [[ "$has_agent" == "1" ]]; then
    cat >/etc/systemd/system/wangcontrol-agent.service <<EOF
[Unit]
Description=WANG Control Full-Privilege Remote Desktop Agent
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=root
ExecStart=${AGENT_BIN} --config ${CONFIG_DIR}/agent.json
Restart=always
RestartSec=3
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  fi
  if [[ "$has_desktop" == "1" && -f /etc/X11/xorg-timcontrol-dummy.conf ]]; then
    mv -f /etc/X11/xorg-timcontrol-dummy.conf /etc/X11/xorg-wangcontrol-dummy.conf 2>/dev/null || true
    cat >/usr/local/bin/wangcontrol-start-desktop.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
export DISPLAY=:0
Xorg :0 -config /etc/X11/xorg-wangcontrol-dummy.conf -noreset +extension GLX +extension RANDR +extension RENDER +extension XTEST &
XPID=$!
sleep 2
exec dbus-launch --exit-with-session startxfce4
wait $XPID
EOF
    chmod +x /usr/local/bin/wangcontrol-start-desktop.sh
    cat >/etc/systemd/system/wangcontrol-desktop.service <<'EOF'
[Unit]
Description=WANG Control Headless Virtual Desktop (Xorg Dummy + XFCE4)
After=network.target
[Service]
Type=simple
ExecStart=/usr/local/bin/wangcontrol-start-desktop.sh
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
  fi

  for old_svc in timcontrol-agent timcontrol-relay timcontrol-desktop; do
    systemctl disable "$old_svc" 2>/dev/null || true
    rm -f "/etc/systemd/system/${old_svc}.service"
  done
  rm -f /usr/local/bin/timcontrol-agent /usr/local/bin/timcontrol-relay /usr/local/bin/timcontrol-ctl /usr/local/bin/timcontrol-start-desktop.sh
  systemctl daemon-reload

  # Step 5: Start wangcontrol-relay first (so local loopback is up), then wangcontrol-agent
  echo "[迁移 5/5] 启动新版 wangcontrol 服务..."
  if [[ "$has_desktop" == "1" && -f /etc/systemd/system/wangcontrol-desktop.service ]]; then
    systemctl enable --now wangcontrol-desktop 2>/dev/null || true
  fi
  if [[ "$has_relay" == "1" ]]; then
    systemctl enable --now wangcontrol-relay
    sleep 1
  fi
  if [[ "$has_agent" == "1" ]]; then
    systemctl enable --now wangcontrol-agent
    sleep 1
  fi

  echo ""
  echo "================================================================"
  echo "  ✅ WANG Control 无损迁移完成！"
  echo "----------------------------------------------------------------"
  do_status
  echo "----------------------------------------------------------------"
  echo "  旧配置已安全备份在 ${LEGACY_CONFIG_DIR}（确认运行正常后可手动 rm -rf ${LEGACY_CONFIG_DIR}）"
  echo "  以后管理请使用: sudo wangcontrol-ctl status | upgrade | enable-tls"
  echo "================================================================"
}

do_upgrade() {
  # Auto-migrate if legacy TimControl is installed but WANG Control isn't yet
  if [[ ! -x "$AGENT_BIN" && ! -x "$RELAY_BIN" ]] && [[ -x /usr/local/bin/timcontrol-agent || -x /usr/local/bin/timcontrol-relay ]]; then
    do_migrate
    return
  fi

  local arch upgraded=0
  arch="$(detect_arch)"
  save_env

  if [[ -x "$AGENT_BIN" ]]; then
    echo "[升级] 正在升级 wangcontrol-agent..."
    if [[ -f /etc/systemd/system/wangcontrol-agent.service ]] && grep -q 'graphical.target' /etc/systemd/system/wangcontrol-agent.service; then
      sed -i 's/After=network-online.target graphical.target/After=network-online.target/' /etc/systemd/system/wangcontrol-agent.service
      systemctl daemon-reload 2>/dev/null || true
    fi
    local extra=()
    [[ "$FORCE" == "1" ]] && extra+=(--force)
    [[ -n "$TOKEN" ]] && extra+=(--github-token "$TOKEN")
    if "$AGENT_BIN" --config "${CONFIG_DIR}/agent.json" --github-repo "$REPO" "${extra[@]}" upgrade; then
      upgraded=1
    else
      download_asset "wangcontrol-agent-linux-${arch}" "$AGENT_BIN"
      systemctl restart wangcontrol-agent 2>/dev/null || true
      upgraded=1
    fi
  fi

  if [[ -x "$RELAY_BIN" ]]; then
    echo "[升级] 正在升级 wangcontrol-relay..."
    local extra=()
    [[ "$FORCE" == "1" ]] && extra+=(--force)
    [[ -n "$TOKEN" ]] && extra+=(--github-token "$TOKEN")
    if "$RELAY_BIN" --config "${CONFIG_DIR}/relay.json" --github-repo "$REPO" "${extra[@]}" upgrade; then
      upgraded=1
    else
      download_asset "wangcontrol-relay-linux-${arch}" "$RELAY_BIN"
      systemctl restart wangcontrol-relay 2>/dev/null || true
      upgraded=1
    fi
  fi

  # Also refresh wangcontrol-ctl itself so new subcommands stay up to date
  download_asset "wangcontrol-linux.sh" "$CTL_BIN" 2>/dev/null || true

  if [[ "$upgraded" == "0" ]]; then
    echo "本机尚未安装被控端或中转服务，请先运行安装命令。"
    exit 1
  fi
  echo "=== 升级完成！==="
}

do_uninstall() {
  echo "[WANG Control] 正在停止并卸载服务..."
  for svc in wangcontrol-agent wangcontrol-relay timcontrol-agent timcontrol-relay; do
    if systemctl list-unit-files | grep -q "^${svc}.service"; then
      systemctl disable --now "$svc" 2>/dev/null || true
      rm -f "/etc/systemd/system/${svc}.service"
    fi
  done
  rm -f "$AGENT_BIN" "$RELAY_BIN" /usr/local/bin/timcontrol-agent /usr/local/bin/timcontrol-relay /usr/local/bin/timcontrol-ctl

  if [[ "$PURGE" == "1" ]]; then
    systemctl disable --now wangcontrol-desktop timcontrol-desktop 2>/dev/null || true
    rm -f /etc/systemd/system/wangcontrol-desktop.service /usr/local/bin/wangcontrol-start-desktop.sh /etc/X11/xorg-wangcontrol-dummy.conf
    rm -f /etc/systemd/system/timcontrol-desktop.service /usr/local/bin/timcontrol-start-desktop.sh /etc/X11/xorg-timcontrol-dummy.conf
    rm -rf "$CONFIG_DIR"
    echo "已彻底清理配置文件与虚拟桌面服务。"
  else
    echo "配置文件已保留在 ${CONFIG_DIR}（如需彻底清理请加 --purge）。"
  fi
  systemctl daemon-reload
  rm -f "$CTL_BIN"
  echo "=== WANG Control 已卸载完成！==="
}

do_status() {
  echo "=== WANG Control (Ubuntu) 状态 ==="
  if [[ -x "$AGENT_BIN" ]]; then
    echo -n "Agent 版本 : "; "$AGENT_BIN" --version 2>/dev/null || echo "unknown"
    echo -n "Agent 服务 : "; systemctl is-active wangcontrol-agent 2>/dev/null || echo "inactive"
    local ip sec name relays
    ip="$(detect_lan_ip)"
    sec="$(read_json_field "${CONFIG_DIR}/agent.json" "access_secret")"
    name="$(read_json_field "${CONFIG_DIR}/agent.json" "device_name")"
    relays="$(read_agent_relays "${CONFIG_DIR}/agent.json")"
    [[ -n "$name" ]] && echo "设备名称   : ${name}"
    [[ -n "$ip" ]] && echo "本机 IP    : ${ip}"
    [[ -n "$sec" ]] && echo "访问密钥   : ${sec}"
    [[ -n "$relays" ]] && echo "已配中转   : ${relays}"
    echo "桌面状态   : $(detect_desktop_status_hint)"
  fi
  if [[ -x "$RELAY_BIN" ]]; then
    echo -n "Relay 版本 : "; "$RELAY_BIN" --version 2>/dev/null || echo "unknown"
    echo -n "Relay 服务 : "; systemctl is-active wangcontrol-relay 2>/dev/null || echo "inactive"
    local raddr rladdr rsec rcert rauto
    raddr="$(read_json_field "${CONFIG_DIR}/relay.json" "listen_addr")"
    rladdr="$(read_json_field "${CONFIG_DIR}/relay.json" "local_addr")"
    rsec="$(read_json_field "${CONFIG_DIR}/relay.json" "relay_secret")"
    rcert="$(read_json_field "${CONFIG_DIR}/relay.json" "tls_cert")"
    rauto="$(read_json_field "${CONFIG_DIR}/relay.json" "auto_tls_domain")"
    [[ -n "$raddr" ]] && echo "中转监听   : ${raddr}"
    [[ -n "$rladdr" ]] && echo "本地回环   : ${rladdr}"
    [[ -n "$rcert" ]] && echo "原生 TLS   : 已有证书热重载 (${rcert})"
    [[ -n "$rauto" ]] && echo "内置 TLS   : Let's Encrypt 自动签发/续期 (${rauto})"
    [[ -n "$rsec" ]] && echo "中转密钥   : ${rsec}"
  fi
  if systemctl list-unit-files | grep -q "^wangcontrol-desktop.service"; then
    echo -n "虚拟桌面   : "; systemctl is-active wangcontrol-desktop 2>/dev/null || echo "inactive"
  fi
}

do_enable_relay() {
  do_install_relay "1"

  local pub_ip final_url tls_enabled="0" local_loopback_port="$RELAY_PORT"
  local explicit_cert_pair="0"
  if [[ -n "$TLS_CERT" && -n "$TLS_KEY" && -s "$TLS_CERT" && -s "$TLS_KEY" ]]; then
    explicit_cert_pair="1"
  fi
  pub_ip="$(detect_public_ip)"
  final_url="ws://${pub_ip}:${RELAY_PORT}"

  if [[ -n "$DOMAIN" ]]; then
    local sock_tls proc_tls proc_tls_lc
    sock_tls="$(detect_port_listener "$TLS_PORT")"
    proc_tls="$(extract_proc_name "$sock_tls")"
    proc_tls_lc="$(echo "${proc_tls:-}" | tr '[:upper:]' '[:lower:]')"
    if [[ -z "$sock_tls" || "$proc_tls_lc" == *wangcontrol-rel* || "$proc_tls_lc" == *timcontrol-rela* ]]; then
      if [[ "$explicit_cert_pair" == "1" ]] || find_cert_pair_for_domain "$DOMAIN" || [[ "$TLS_PORT" == "443" ]]; then
        do_enable_tls
        tls_enabled="1"
        final_url="wss://${DOMAIN}"
        [[ "$TLS_PORT" != "443" ]] && final_url="wss://${DOMAIN}:${TLS_PORT}"
        [[ "$TLS_PORT" == "$local_loopback_port" ]] && local_loopback_port="17889"
      else
        final_url="ws://${DOMAIN}:${RELAY_PORT}"
      fi
    elif [[ "$explicit_cert_pair" == "1" ]] || find_cert_pair_for_domain "$DOMAIN"; then
      local alt_port="17881"
      [[ "$alt_port" == "$RELAY_PORT" ]] && alt_port="17882"
      local alt_sock alt_proc alt_proc_lc
      alt_sock="$(detect_port_listener "$alt_port")"
      alt_proc="$(extract_proc_name "$alt_sock")"
      alt_proc_lc="$(echo "${alt_proc:-}" | tr '[:upper:]' '[:lower:]')"
      if [[ -z "$alt_sock" || "$alt_proc_lc" == *wangcontrol-rel* || "$alt_proc_lc" == *timcontrol-rela* ]]; then
        TLS_PORT="$alt_port"
        do_enable_tls
        tls_enabled="1"
        final_url="wss://${DOMAIN}:${TLS_PORT}"
      else
        final_url="ws://${DOMAIN}:${RELAY_PORT}"
      fi
    else
      final_url="ws://${DOMAIN}:${RELAY_PORT}"
    fi
  fi

  local local_url="ws://127.0.0.1:${local_loopback_port}"
  if [[ "$NO_AGENT_TOUCH" != "1" && -x "$AGENT_BIN" && -f "${CONFIG_DIR}/agent.json" ]]; then
    "$AGENT_BIN" --config "${CONFIG_DIR}/agent.json" --add-relay "$local_url" --relay-secret "$RELAY_SECRET" --save --print-config >/dev/null
    systemctl restart wangcontrol-agent 2>/dev/null || true
  fi

  echo "WANGCONTROL_RELAY_RESULT|url=${final_url}|secret=${RELAY_SECRET}|local_url=${local_url}|tls=${tls_enabled}"
}

do_disable_relay() {
  if [[ -f "${CONFIG_DIR}/agent.json" ]] && command -v python3 >/dev/null 2>&1; then
    if ! python3 -c '
import json, sys, urllib.parse
p, force = sys.argv[1], sys.argv[2] == "1"
with open(p, "r", encoding="utf-8") as f:
    d = json.load(f)
def is_lb(u):
    if not u:
        return False
    s = u if "://" in u else "ws://" + u
    h = (urllib.parse.urlparse(s).hostname or "").lower()
    return h in ("127.0.0.1", "localhost", "::1")
eps = []
ru = (d.get("relay_url") or "").strip()
rs = d.get("relay_secret") or ""
if ru:
    for part in ru.split(","):
        part = part.strip()
        if part and not is_lb(part):
            eps.append({"url": part, "secret": rs})
for r in (d.get("relays") or []):
    u = (r.get("url") or "").strip()
    if u and not is_lb(u):
        eps.append({"url": u, "secret": r.get("secret") or rs})
if not eps and not force and not d.get("enable_lan", False):
    sys.stderr.write("安全中止：agent.json 中没有其他备用中转，取消本机中转会导致失联（加 --force 可强制）。\n")
    sys.exit(2)
if eps:
    d["relay_url"] = eps[0]["url"]
    d["relay_secret"] = eps[0]["secret"]
    d["relays"] = eps[1:]
else:
    d["relay_url"] = ""
    d["relay_secret"] = ""
    d["relays"] = []
with open(p, "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2, ensure_ascii=False)
' "${CONFIG_DIR}/agent.json" "$FORCE"; then
      exit 1
    fi
    chmod 600 "${CONFIG_DIR}/agent.json" 2>/dev/null || true
    systemctl restart wangcontrol-agent 2>/dev/null || true
  fi

  systemctl disable --now wangcontrol-relay 2>/dev/null || true
  rm -f /etc/systemd/system/wangcontrol-relay.service "$RELAY_BIN" "${CONFIG_DIR}/relay.json"
  systemctl daemon-reload
  echo "=== 已取消本机中转服务并切换为普通公网 VPS ==="
}

case "$CMD" in
  install-vps)     do_install_vps ;;
  install-relay)   do_install_relay ;;
  install-agent)   do_install_agent ;;
  enable-relay)    do_enable_relay ;;
  disable-relay)   do_disable_relay ;;
  migrate)         do_migrate ;;
  enable-tls)      do_enable_tls ;;
  add-relay)       do_add_relay ;;
  detect-proxy)    detect_vps_proxy_and_tls ;;
  install-desktop) setup_headless_desktop ;;
  upgrade)         do_upgrade ;;
  uninstall)       do_uninstall ;;
  status)          do_status ;;
  *)
    cat <<EOF
WANG Control Ubuntu / Linux 一键管理工具

1) 局域网 Ubuntu/Debian 桌面一键安装（免手动 sudo，自动配置 X11 + 防火墙 + root 服务）:
   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh

2) 公网 1C1G VPS 一键安装（中转 + 零冗余无桌面被控端 + 自动检测 443/反代/证书/DNS）:
   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh install-vps --domain 你的域名

3) 从旧版 TimControl 一键无损迁移到 WANG Control（保留全部密钥/中转/证书/流量记录）:
   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh migrate

子命令用法:
  sudo wangcontrol-ctl install-vps     [--domain D] [--port 17880] [--name N] [--access-secret K] [--relay-secret S]
  sudo wangcontrol-ctl install-agent   [--name N] [--access-secret K] [--group G] [--relay URL --relay-secret S] [--no-lan] [--with-desktop]
  sudo wangcontrol-ctl install-relay   [--domain D] [--port 17880] [--secret S]
  sudo wangcontrol-ctl enable-relay    [--domain D] [--port 17880] [--relay-secret S]  将公网 VPS 升级为中转 VPS（保留原配置）
  sudo wangcontrol-ctl disable-relay   [--force]                                       取消本机中转并转为普通公网 VPS
  sudo wangcontrol-ctl migrate                                           从旧版 TimControl 无损迁移到 WANG Control
  sudo wangcontrol-ctl enable-tls      --domain D [--cert C --key K] [--tls-port 443]  一键启用原生 443 TLS（免 Caddy/Nginx）
  sudo wangcontrol-ctl add-relay       --relay URL [--relay-secret S]    为本机追加/更新备用中转
  sudo wangcontrol-ctl detect-proxy    [--domain D] [--port 17880]       自动检测 80/443 反代、面板与 SSL 证书
  sudo wangcontrol-ctl install-desktop                                   为无显示器服务器配置 1080p 虚拟桌面
  sudo wangcontrol-ctl upgrade         [--force]                         一键升级本机组件（保留配置）
  sudo wangcontrol-ctl uninstall       [--purge]                         一键卸载（加 --purge 连同配置清理）
  sudo wangcontrol-ctl status                                            查看服务状态、中转与访问密钥
EOF
    ;;
esac
