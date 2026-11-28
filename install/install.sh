#!/bin/sh
# HyperGrid CLI (hg) installer for Linux and macOS.
#
#   curl -fsSL https://get.hypergrid.pl/cli | sh
#
# Downloads the binary for this system, verifies its SHA-256 checksum and
# installs it to ~/.hypergrid/bin/hg. No root access needed.
#
# Environment:
#   HG_VERSION=0.4.0         pin a version instead of the latest
#   HG_INSTALL_DIR=...       install somewhere other than ~/.hypergrid/bin
#   HG_INSTALL_BASE=...      download from another address (testing)
#   HG_NO_MODIFY_PATH=1      do not add the folder to PATH
set -eu

BASE="${HG_INSTALL_BASE:-https://get.hypergrid.pl/cli}"
DIR="${HG_INSTALL_DIR:-$HOME/.hypergrid/bin}"

say() { printf '%s\n' "$*"; }
fail() { printf 'Błąd: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail "ten skrypt działa na Linux i macOS. Na Windows: irm https://get.hypergrid.pl/cli.ps1 | iex" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "nieobsługiwany procesor: $(uname -m) (są x64 i arm64)" ;;
esac
# Rosetta: a shell under x86 emulation on an Apple chip should still get arm64.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi
target="$os-$arch"

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --proto '=https' --tlsv1.2 "$1" -o "$2"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q --https-only "$1" -O "$2"; }
else
  fail "potrzebny jest curl albo wget"
fi
case "$BASE" in https://*) ;; http://localhost* | http://127.0.0.1*)
  fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"; else wget -q "$1" -O "$2"; fi; } ;;
  *) fail "adres plików musi zaczynać się od https://" ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  hash() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  hash() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  fail "potrzebny jest sha256sum albo shasum"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

# SHA256SUMS lines: "<sha256>  <url>". The url is absolute (GitHub Releases) or
# relative to $BASE.
if [ -n "${HG_VERSION:-}" ]; then
  fetch "$BASE/v${HG_VERSION#v}/SHA256SUMS" "$tmp/SHA256SUMS" ||
    fetch "https://github.com/HyperGridCloud/cli/releases/download/cli-v${HG_VERSION#v}/SHA256SUMS" "$tmp/SHA256SUMS" ||
    fail "nie ma wersji $HG_VERSION"
else
  fetch "$BASE/SHA256SUMS" "$tmp/SHA256SUMS" || fail "nie mogę pobrać listy plików z $BASE"
fi
line="$(grep -E "[ /]hg-$target\.gz\$" "$tmp/SHA256SUMS" | head -n 1 || true)"
[ -n "$line" ] || fail "brak pliku dla $target"
want="$(printf '%s' "$line" | awk '{print $1}')"
file="$(printf '%s' "$line" | awk '{print $2}')"
case "$file" in
  https://*) url="$file" ;;
  *) url="$BASE/$file" ;;
esac

say "Pobieram HyperGrid CLI ($target)…"
fetch "$url" "$tmp/hg.gz" || fail "pobieranie się nie udało"
got="$(hash "$tmp/hg.gz")"
[ "$got" = "$want" ] || fail "suma kontrolna się nie zgadza (plik uszkodzony albo podmieniony); nic nie zainstalowałem"
gunzip -c "$tmp/hg.gz" > "$tmp/hg"
chmod 755 "$tmp/hg"
version="$(HG_NO_UPDATE_CHECK=1 "$tmp/hg" --version)" || fail "pobrany plik się nie uruchamia na tym systemie"

mkdir -p "$DIR"
mv -f "$tmp/hg" "$DIR/hg"
say "✔ Zainstalowano hg $version w $DIR/hg"

case ":$PATH:" in
  *":$DIR:"*) on_path=1 ;;
  *) on_path=0 ;;
esac
if [ "$on_path" = 0 ] && [ -z "${HG_NO_MODIFY_PATH:-}" ]; then
  line="export PATH=\"$DIR:\$PATH\""
  for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
    if [ -f "$rc" ] || [ "$rc" = "$HOME/.profile" ]; then
      grep -qs "$DIR" "$rc" || printf '\n# HyperGrid CLI\n%s\n' "$line" >> "$rc"
    fi
  done
  if [ -d "$HOME/.config/fish" ]; then
    mkdir -p "$HOME/.config/fish/conf.d"
    printf 'fish_add_path %s\n' "$DIR" > "$HOME/.config/fish/conf.d/hypergrid.fish"
  fi
  say "Dopisałem $DIR do PATH. Otwórz nowy terminal albo wpisz:"
  say "  $line"
fi
say ""
say "Na początek: hg login"
