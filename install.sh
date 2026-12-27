#!/usr/bin/env bash
# Installe ou met à jour alwaysProtected en une commande, sur un Raspberry Pi ou une VM Linux avec systemd.
#
#   curl -fsSL <adresse de ce fichier> | sudo bash
#   curl -fsSL <adresse de ce fichier> | sudo bash -s -- --tunnel JETON_CLOUDFLARE
#
# Variables : GITHUB_TOKEN (dépôt privé), VERSION (ex. v0.1.0, par défaut la dernière).
set -euo pipefail

REPO=louisoff84/alwaysProtected
ARCHIVE=alwaysprotected-serveur.tar.gz

die() { echo "Erreur : $*" >&2; exit 1; }

github() { # github TYPE_ACCEPTÉ ADRESSE
  local auth=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $GITHUB_TOKEN"); fi
  curl -fsSL --retry 3 "${auth[@]}" -H "Accept: $1" "$2"
}

need() { # installe les outils absents d'une VM minimale
  local missing=() c
  for c in curl tar gzip awk sha256sum; do command -v "$c" >/dev/null || missing+=("$c"); done
  [ ${#missing[@]} -gt 0 ] || return 0
  echo "Installation des outils manquants : ${missing[*]}"
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq curl ca-certificates tar gzip gawk coreutils
  elif command -v dnf >/dev/null; then dnf install -y -q curl ca-certificates tar gzip gawk coreutils
  else die "installez d'abord : ${missing[*]}"; fi
}

asset() { # asset NOM : télécharge un fichier de la publication
  local url
  url="$(awk -F'"' -v want="$1" '$2=="url" && $4 ~ /\/releases\/assets\// {u=$4} $2=="name" && $4==want {print u; exit}' "$tmp/release.json")"
  [ -n "$url" ] || die "$1 est absent de la publication."
  github application/octet-stream "$url" > "$tmp/$1"
}

tunnel() { # relie le serveur à Cloudflare, puis ferme l'accès direct au port
  local arch
  case "$(dpkg --print-architecture 2>/dev/null || uname -m)" in
    arm64|aarch64) arch=arm64 ;; armhf|armv7l) arch=armhf ;; amd64|x86_64) arch=amd64 ;; *) die "architecture non prise en charge par cloudflared." ;;
  esac
  if ! command -v cloudflared >/dev/null; then
    echo "Installation de cloudflared…"
    curl -fsSL --retry 3 "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$arch" -o "$tmp/cloudflared"
    install -m 755 "$tmp/cloudflared" /usr/local/bin/cloudflared
  fi
  if [ -e /etc/systemd/system/cloudflared.service ]; then echo "Un tunnel cloudflared existe déjà : il est conservé."
  else "$(command -v cloudflared)" service install "$1"; fi
  grep -qs '^HOST=' /etc/alwaysprotected.env || echo HOST=127.0.0.1 >> /etc/alwaysprotected.env
}

main() {
  local token="" sum
  while [ $# -gt 0 ]; do
    case "$1" in
      --tunnel) token="${2:-}"; [ -n "$token" ] || die "--tunnel attend le jeton du tunnel Cloudflare."; shift 2 ;;
      *) die "option inconnue : $1" ;;
    esac
  done
  [ "$(id -u)" = 0 ] || die "à lancer avec sudo."
  [ -d /run/systemd/system ] || die "systemd est requis (Debian, Ubuntu, Raspberry Pi OS, Fedora…)."
  need
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT

  local where=latest
  if [ -n "${VERSION:-}" ]; then where="tags/$VERSION"; fi
  github application/vnd.github+json "https://api.github.com/repos/$REPO/releases/$where" > "$tmp/release.json" \
    || die "publication introuvable. Si le dépôt est privé, vérifiez GITHUB_TOKEN (droit « Contents : Read-only »)."
  echo "Version : $(awk -F'"' '$2=="tag_name" {print $4; exit}' "$tmp/release.json")"
  asset "$ARCHIVE"
  asset SHA256SUMS
  sum="$(awk -v f="./$ARCHIVE" '$2==f {print $1}' "$tmp/SHA256SUMS")"
  [ -n "$sum" ] || die "somme de contrôle absente."
  echo "$sum  $tmp/$ARCHIVE" | sha256sum -c --quiet || die "fichier téléchargé corrompu."
  tar -xzf "$tmp/$ARCHIVE" -C "$tmp" --no-same-owner

  if [ -n "$token" ]; then tunnel "$token"; fi
  bash "$tmp/alwaysprotected/deploy/install-server.sh"
}

# Tout est lu avant d'être exécuté : une connexion coupée ne lance pas une moitié de script.
main "$@" < /dev/null
