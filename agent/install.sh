#!/usr/bin/env bash
# Installe l'agent alwaysProtected sur une machine Linux avec systemd.
# Usage : sudo bash install.sh --url https://monitoring.example.com --token JETON [--lecture-seule]
set -euo pipefail

url="" token="" repair=on
while [ $# -gt 0 ]; do
  case "$1" in
    --url) url="${2%/}"; shift 2 ;;
    --token) token="$2"; shift 2 ;;
    --lecture-seule) repair=off; shift ;;
    *) echo "Option inconnue : $1" >&2; exit 1 ;;
  esac
done
[[ "$url" =~ ^https?://[^[:space:]]+$ && "$token" =~ ^[0-9a-f]{64}$ ]] || { echo "--url et --token sont requis (voir le site alwaysProtected)." >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "À lancer avec sudo." >&2; exit 1; }
[ -d /run/systemd/system ] || { echo "systemd est requis." >&2; exit 1; }

node_ok() { command -v node >/dev/null && node -e 'process.exit(parseInt(process.versions.node) >= 18 ? 0 : 1)'; }
if ! node_ok; then
  echo "Installation de Node.js…"
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq nodejs; fi
  node_ok || { echo "Node.js 18 ou plus récent est requis : installez-le depuis https://nodejs.org puis relancez." >&2; exit 1; }
fi

install -d -m 755 /opt/alwaysprotected-agent
curl -fsSL "$url/agent.mjs" -o /opt/alwaysprotected-agent/agent.mjs.new
node --check --input-type=module < /opt/alwaysprotected-agent/agent.mjs.new
mv /opt/alwaysprotected-agent/agent.mjs.new /opt/alwaysprotected-agent/agent.mjs
(umask 077; printf 'AP_SERVER=%s\nAP_TOKEN=%s\nAP_REPAIR=%s\n' "$url" "$token" "$repair" > /etc/alwaysprotected-agent.env)

# Les réparations (systemctl, Docker, redémarrage) exigent root. En lecture seule, l'agent tourne sans privilège.
user=""
if [ "$repair" = off ]; then
  user="DynamicUser=yes"
  if getent group docker >/dev/null; then user="$user"$'\n'"SupplementaryGroups=docker"; fi
fi
cat > /etc/systemd/system/alwaysprotected-agent.service <<UNIT
[Unit]
Description=Agent alwaysProtected
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/alwaysprotected-agent.env
ExecStart=$(command -v node) --max-old-space-size=48 --max-semi-space-size=1 /opt/alwaysprotected-agent/agent.mjs
Restart=always
RestartSec=10
Nice=10
$user

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --quiet alwaysprotected-agent
systemctl restart alwaysprotected-agent
echo "Agent installé (réparations : $repair). Journal : journalctl -u alwaysprotected-agent -f"
