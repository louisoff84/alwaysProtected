#!/usr/bin/env bash
# Installe ou met à jour le serveur alwaysProtected, par exemple sur un Raspberry Pi.
# À lancer depuis le dossier du projet : sudo bash deploy/install-server.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "À lancer avec sudo." >&2; exit 1; }
[ -d node_modules/qrcode-generator ] || { echo "Dépendances absentes : utilisez l'archive de la page Releases, ou lancez « npm ci --omit=dev »." >&2; exit 1; }

dest=/opt/alwaysprotected
install -d -m 755 "$dest"

# Raspberry Pi OS fournit souvent un Node.js trop ancien : on installe la version officielle à part, sans toucher au système.
node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; }
node="$(command -v node || true)"
# Un Node.js installé dans un dossier personnel (nvm) serait invisible pour le service.
case "$(readlink -f "${node:-/}")" in /root/*|/home/*) node="" ;; esac
if [ -z "$node" ] || ! node_ok "$node"; then node="$dest/node/bin/node"; fi
if ! node_ok "$node"; then
  # Un système 32 bits peut tourner sur un noyau 64 bits : on se fie au système, pas au noyau.
  case "$(dpkg --print-architecture 2>/dev/null || uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    armhf|armv7l) arch=armv7l; [ "$(uname -m)" != armv6l ] || { echo "Raspberry Pi 1 et Zero (ARMv6) : Node.js 22 n'existe pas pour ce modèle." >&2; exit 1; } ;;
    amd64|x86_64) arch=x64 ;;
    *) echo "Architecture non prise en charge." >&2; exit 1 ;;
  esac
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  base=https://nodejs.org/dist/latest-v22.x
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/sums"
  name="$(awk '{print $2}' "$tmp/sums" | grep -E "^node-v[0-9.]+-linux-$arch\.tar\.gz$")"
  echo "Téléchargement de $name…"
  curl -fsSL "$base/$name" -o "$tmp/$name"
  (cd "$tmp" && grep "  $name\$" sums | sha256sum -c --quiet)
  rm -rf "$dest/node"; install -d "$dest/node"
  tar -xzf "$tmp/$name" -C "$dest/node" --strip-components=1 --no-same-owner
fi

id alwaysprotected >/dev/null 2>&1 || useradd --system --home-dir /var/lib/alwaysprotected --shell /usr/sbin/nologin alwaysprotected
for d in src public agent node_modules; do rm -rf "${dest:?}/$d"; cp -R "$d" "$dest/$d"; done
cp package.json "$dest/"
chown -R root:root "$dest"; chmod -R a+rX "$dest"

cat > /etc/systemd/system/alwaysprotected.service <<UNIT
[Unit]
Description=Serveur alwaysProtected
After=network-online.target
Wants=network-online.target

[Service]
User=alwaysprotected
StateDirectory=alwaysprotected
StateDirectoryMode=0700
Environment=DATA_DIR=/var/lib/alwaysprotected
EnvironmentFile=-/etc/alwaysprotected.env
ExecStart=$node --disable-warning=ExperimentalWarning --max-old-space-size=96 --max-semi-space-size=1 $dest/src/main.mjs
Restart=always
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes

[Install]
WantedBy=multi-user.target
UNIT
cat > /usr/local/bin/alwaysprotected-reset-password <<SCRIPT
#!/bin/sh
set -e
[ "\$(id -u)" = 0 ] || { echo "À lancer avec sudo." >&2; exit 1; }
systemctl stop alwaysprotected
runuser -u alwaysprotected -- env DATA_DIR=/var/lib/alwaysprotected $node --disable-warning=ExperimentalWarning $dest/src/main.mjs reset-password || true
systemctl start alwaysprotected
sleep 3
journalctl -u alwaysprotected -n 5 --no-pager -o cat
SCRIPT
chmod 755 /usr/local/bin/alwaysprotected-reset-password
systemctl daemon-reload
systemctl enable --quiet alwaysprotected
systemctl restart alwaysprotected
sleep 3
systemctl is-active --quiet alwaysprotected || { journalctl -u alwaysprotected -n 20 --no-pager; exit 1; }
if grep -qs '^HOST=127' /etc/alwaysprotected.env; then
  echo "Serveur démarré, accessible par l'adresse de votre tunnel."
else
  echo "Serveur démarré : http://$(hostname -I 2>/dev/null | awk '{print $1}'):8420"
  echo "Sur une VM exposée à Internet, bloquez le port 8420 et passez par un tunnel : cette adresse n'est pas chiffrée."
fi
journalctl -u alwaysprotected -n 20 --no-pager -o cat | grep 'Code de démarrage' | tail -1 || true
