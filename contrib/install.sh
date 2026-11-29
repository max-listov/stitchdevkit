#!/usr/bin/env bash
set -euo pipefail

# Verified non-interactive installer for StitchDevKit public releases.
# Verifies SHA256SUMS + Ed25519 SHA256SUMS.sig against the pinned release public key
# (or an explicit --pubkey / DEVKIT_RELEASE_PUBKEY_FILE override) before downloading
# or extracting the release archive.
#
# Exit codes:
#   0  Success (installed, repaired/no-op, or uninstalled)
#   1  Local filesystem / extraction / runtime error
#   2  Usage error or unsupported platform
#   3  Network, Ed25519 signature, or SHA-256 checksum verification failure

DEFAULT_RELEASE_KEY_ID="stitchdevkit-release-2026-ed25519"
DEFAULT_RELEASE_PUBLIC_KEY_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=
-----END PUBLIC KEY-----'

usage() {
  cat <<'EOF'
Usage:
  install.sh [options]
  install.sh --uninstall [--prefix <dir>] [--bin-dir <dir>] [--json]

Options:
  --version <X.Y.Z|vX.Y.Z>  Release version/tag to install from GitHub Releases (default: latest)
  --dir <release-dir>       Local directory containing SHA256SUMS, SHA256SUMS.sig and archive
  --prefix <dir>            Install root (default: ~/.local/share/stitchdevkit)
  --bin-dir <dir>           Shim directory for `devkit` (default: ~/.local/bin, or <prefix>/bin when --prefix is set alone)
  --pubkey <file>           Ed25519 SPKI public key PEM override (default: pinned key, or DEVKIT_RELEASE_PUBKEY_FILE)
  --repo <owner/name>       GitHub repository (default: max-listov/stitchdevkit)
  --no-install-bun          Never install Bun automatically (default behavior; warns if Bun is absent)
  --json                    Emit a single JSON summary line on stdout
  --uninstall               Remove the installed package and `devkit` shim non-interactively
  -h, --help                Show this help
EOF
}

PUBKEY="${DEVKIT_RELEASE_PUBKEY_FILE:-}"
PREFIX=""
PREFIX_EXPLICIT=0
BIN_DIR=""
LOCAL_DIR=""
VERSION=""
REPO="max-listov/stitchdevkit"
BASE_URL_OVERRIDE=""
ALLOW_LOOPBACK_HTTP=0
NO_INSTALL_BUN=0
JSON_OUTPUT=0
UNINSTALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --pubkey)
      [ "$#" -ge 2 ] || { echo "error: --pubkey requires a value" >&2; exit 2; }
      PUBKEY="$2"
      shift 2
      ;;
    --prefix)
      [ "$#" -ge 2 ] || { echo "error: --prefix requires a value" >&2; exit 2; }
      PREFIX="$2"
      PREFIX_EXPLICIT=1
      shift 2
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || { echo "error: --bin-dir requires a value" >&2; exit 2; }
      BIN_DIR="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || { echo "error: --dir requires a value" >&2; exit 2; }
      LOCAL_DIR="$2"
      shift 2
      ;;
    --version)
      [ "$#" -ge 2 ] || { echo "error: --version requires a value" >&2; exit 2; }
      VERSION="$2"
      shift 2
      ;;
    --repo)
      [ "$#" -ge 2 ] || { echo "error: --repo requires a value" >&2; exit 2; }
      REPO="$2"
      shift 2
      ;;
    --base-url)
      [ "$#" -ge 2 ] || { echo "error: --base-url requires a value" >&2; exit 2; }
      BASE_URL_OVERRIDE="$2"
      shift 2
      ;;
    --allow-loopback-http)
      ALLOW_LOOPBACK_HTTP=1
      shift
      ;;
    --no-install-bun)
      NO_INSTALL_BUN=1
      shift
      ;;
    --json)
      JSON_OUTPUT=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

detect_platform() {
  if [ -n "${DEVKIT_INSTALL_PLATFORM:-}" ]; then
    printf '%s' "$DEVKIT_INSTALL_PLATFORM"
    return 0
  fi
  local os_raw arch_raw os_norm arch_norm
  os_raw="$(uname -s)"
  arch_raw="$(uname -m)"
  case "$os_raw" in
    Darwin) os_norm="darwin" ;;
    Linux) os_norm="linux" ;;
    *) os_norm="$os_raw" ;;
  esac
  case "$arch_raw" in
    arm64|aarch64) arch_norm="arm64" ;;
    x86_64|amd64) arch_norm="x64" ;;
    *) arch_norm="$arch_raw" ;;
  esac
  printf '%s-%s' "$os_norm" "$arch_norm"
}

PLATFORM="$(detect_platform)"
case "$PLATFORM" in
  darwin-arm64|darwin-x64|linux-arm64|linux-x64) ;;
  *)
    echo "error: unsupported platform '$PLATFORM'; supported platforms: darwin-arm64, darwin-x64, linux-arm64, linux-x64" >&2
    exit 2
    ;;
esac

if [ -z "$PREFIX" ]; then
  if [ -z "${HOME:-}" ]; then
    echo "error: HOME is unset; pass --prefix <dir>" >&2
    exit 2
  fi
  PREFIX="${HOME}/.local/share/stitchdevkit"
fi

if [ -z "$BIN_DIR" ]; then
  if [ "$PREFIX_EXPLICIT" -eq 1 ]; then
    BIN_DIR="${PREFIX}/bin"
  else
    BIN_DIR="${HOME}/.local/bin"
  fi
fi

json_escape() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s' "$value"
}

json_string_or_null() {
  if [ -z "$1" ]; then
    printf 'null'
  else
    printf '"%s"' "$(json_escape "$1")"
  fi
}

emit_json_summary() {
  local prev_ver="$1"
  local inst_ver="$2"
  local changed_bool="$3"
  local install_path="$4"
  local configured_bool="$5"
  shift 5
  local warnings_json="["
  local first=1
  local w
  for w in "$@"; do
    [ -n "$w" ] || continue
    if [ "$first" -eq 0 ]; then
      warnings_json="${warnings_json},"
    fi
    warnings_json="${warnings_json}\"$(json_escape "$w")\""
    first=0
  done
  warnings_json="${warnings_json}]"
  printf '{"tool":"stitchdevkit","previousVersion":%s,"installedVersion":%s,"changed":%s,"path":"%s","configured":%s,"warnings":%s}\n' \
    "$(json_string_or_null "$prev_ver")" \
    "$(json_string_or_null "$inst_ver")" \
    "$changed_bool" \
    "$(json_escape "$install_path")" \
    "$configured_bool" \
    "$warnings_json"
}

read_package_field() {
  local pkg_file="$1"
  local field="$2"
  [ -f "$pkg_file" ] || return 0
  if command -v bun >/dev/null 2>&1; then
    bun -e '
      import { readFileSync } from "node:fs";
      const pkg = JSON.parse(readFileSync(process.argv[1], "utf8"));
      const keys = process.argv[2].split(".");
      let cur = pkg;
      for (const k of keys) cur = cur && typeof cur === "object" ? cur[k] : undefined;
      if (typeof cur === "string") process.stdout.write(cur);
    ' "$pkg_file" "$field" 2>/dev/null || true
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const keys = process.argv[2].split(".");
      let cur = pkg;
      for (const k of keys) cur = cur && typeof cur === "object" ? cur[k] : undefined;
      if (typeof cur === "string") process.stdout.write(cur);
    ' "$pkg_file" "$field" 2>/dev/null || true
    return 0
  fi
  if [ "$field" = "version" ]; then
    sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg_file" | head -n 1
  fi
}

PREVIOUS_VERSION="$(read_package_field "$PREFIX/package/package.json" "version")"

if [ "$UNINSTALL" -eq 1 ]; then
  CHANGED="false"
  SHIM_PATH="$BIN_DIR/devkit"
  if [ -e "$PREFIX/package" ]; then
    rm -rf "${PREFIX:?}/package"
    CHANGED="true"
  fi
  if [ -f "$SHIM_PATH" ] && grep -q 'stitchdevkit-install-shim' "$SHIM_PATH" 2>/dev/null; then
    rm -f "$SHIM_PATH"
    CHANGED="true"
  fi
  if [ -d "$PREFIX/bin" ]; then
    rmdir "$PREFIX/bin" 2>/dev/null || true
  fi
  if [ -d "$PREFIX" ]; then
    rmdir "$PREFIX" 2>/dev/null || true
  fi
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    emit_json_summary "$PREVIOUS_VERSION" "" "$CHANGED" "$PREFIX" "false"
  else
    if [ "$CHANGED" = "true" ]; then
      echo "uninstalled stitchdevkit from $PREFIX"
    else
      echo "stitchdevkit is not installed at $PREFIX"
    fi
  fi
  exit 0
fi

if [ -n "$PUBKEY" ] && [ ! -f "$PUBKEY" ]; then
  echo "error: Ed25519 public key file not found: $PUBKEY" >&2
  exit 2
fi
if [ -n "$LOCAL_DIR" ] && [ -n "$VERSION" ]; then
  echo "error: pass either --dir or --version, not both" >&2
  exit 2
fi
if [ -n "$BASE_URL_OVERRIDE" ]; then
  case "$BASE_URL_OVERRIDE" in
    https://*) ;;
    http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*|http://\[::1\]:*|http://\[::1\]/*)
      if [ "$ALLOW_LOOPBACK_HTTP" -ne 1 ]; then
        echo "error: loopback HTTP requires --allow-loopback-http" >&2
        exit 2
      fi
      ;;
    *)
      echo "error: --base-url must use https:// (or loopback http:// with --allow-loopback-http)" >&2
      exit 2
      ;;
  esac
fi

curl_fetch() {
  local url="$1"
  local dest="$2"
  if [ "$ALLOW_LOOPBACK_HTTP" -eq 1 ] && [ -n "$BASE_URL_OVERRIDE" ]; then
    if ! curl --proto '=https,=http' --proto-redir '=https,=http' -fsSL "$url" -o "$dest"; then
      echo "error: failed to download $url" >&2
      exit 3
    fi
  else
    if ! curl --proto '=https' --proto-redir '=https' -fsSL "$url" -o "$dest"; then
      echo "error: failed to download $url" >&2
      exit 3
    fi
  fi
}

verify_ed25519_signature() {
  local sums_file="$1"
  local sig_file="$2"
  local pubkey_file="$3"
  if command -v bun >/dev/null 2>&1; then
    if bun -e '
      import { verify } from "node:crypto";
      import { readFileSync } from "node:fs";
      const ok = verify(
        null,
        readFileSync(process.argv[1]),
        readFileSync(process.argv[2], "utf8"),
        readFileSync(process.argv[3]),
      );
      process.exit(ok ? 0 : 1);
    ' "$sums_file" "$pubkey_file" "$sig_file" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if command -v node >/dev/null 2>&1; then
    if node -e '
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const ok = crypto.verify(
        null,
        fs.readFileSync(process.argv[1]),
        fs.readFileSync(process.argv[2], "utf8"),
        fs.readFileSync(process.argv[3]),
      );
      process.exit(ok ? 0 : 1);
    ' "$sums_file" "$pubkey_file" "$sig_file" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if command -v openssl >/dev/null 2>&1; then
    local ossl_ver
    ossl_ver="$(openssl version 2>/dev/null || true)"
    case "$ossl_ver" in
      LibreSSL*)
        echo "error: stock macOS LibreSSL does not support Ed25519 -rawin; install Bun or Node to verify signatures" >&2
        return 1
        ;;
    esac
    if openssl pkeyutl -verify -pubin -inkey "$pubkey_file" -rawin \
      -in "$sums_file" -sigfile "$sig_file" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  echo "error: Bun, Node, or OpenSSL 3+ is required for Ed25519 signature verification" >&2
  return 1
}

verify_sha256_line() {
  local workdir="$1"
  local sums_file="$2"
  local asset_name="$3"
  local expected
  expected="$(awk -v name="$asset_name" '$2 == name { print $1 }' "$sums_file")"
  if [ -z "$expected" ]; then
    echo "error: $asset_name is not listed in SHA256SUMS" >&2
    return 1
  fi
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$workdir/$asset_name" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$workdir/$asset_name" | awk '{ print $1 }')"
  elif command -v bun >/dev/null 2>&1; then
    actual="$(bun -e '
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"));
    ' "$workdir/$asset_name")"
  else
    echo "error: sha256sum, shasum, or bun is required for checksum verification" >&2
    return 1
  fi
  if [ "$actual" != "$expected" ]; then
    echo "error: checksum mismatch for $asset_name (expected $expected, got $actual)" >&2
    return 1
  fi
}

WORKDIR="$(mktemp -d)"
BACKUP_DIR=""
SWAPPED=0

cleanup() {
  local exit_status=$?
  if [ "$exit_status" -ne 0 ] && [ "$SWAPPED" -eq 1 ] && [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    rm -rf "${PREFIX:?}/package" 2>/dev/null || true
    mv "$BACKUP_DIR" "$PREFIX/package" 2>/dev/null || true
  elif [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    rm -rf "$BACKUP_DIR" 2>/dev/null || true
  fi
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

if [ -z "$PUBKEY" ]; then
  PUBKEY="$WORKDIR/release-public.pem"
  printf '%s\n' "$DEFAULT_RELEASE_PUBLIC_KEY_PEM" > "$PUBKEY"
fi

if [ -n "$LOCAL_DIR" ]; then
  if [ ! -d "$LOCAL_DIR" ]; then
    echo "error: release directory does not exist: $LOCAL_DIR" >&2
    exit 1
  fi
  if [ ! -f "$LOCAL_DIR/SHA256SUMS" ] || [ ! -f "$LOCAL_DIR/SHA256SUMS.sig" ]; then
    echo "error: release directory must contain SHA256SUMS and SHA256SUMS.sig" >&2
    exit 3
  fi
  cp "$LOCAL_DIR/SHA256SUMS" "$WORKDIR/SHA256SUMS"
  cp "$LOCAL_DIR/SHA256SUMS.sig" "$WORKDIR/SHA256SUMS.sig"
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "error: curl is required for GitHub Releases download" >&2
    exit 3
  fi
  if [ -n "$BASE_URL_OVERRIDE" ]; then
    BASE_URL="${BASE_URL_OVERRIDE%/}"
  else
    if [ -z "$VERSION" ]; then
      EFFECTIVE_URL="$(curl --proto '=https' --proto-redir '=https' -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")" || {
        echo "error: failed to resolve latest release for ${REPO}" >&2
        exit 3
      }
      VERSION="${EFFECTIVE_URL##*/}"
      if [ -z "$VERSION" ] || [ "$VERSION" = "latest" ]; then
        echo "error: could not parse latest release tag from ${EFFECTIVE_URL}" >&2
        exit 3
      fi
    fi
    case "$VERSION" in
      v*) TAG="$VERSION" ;;
      *) TAG="v$VERSION" ;;
    esac
    BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  fi
  curl_fetch "$BASE_URL/SHA256SUMS" "$WORKDIR/SHA256SUMS"
  curl_fetch "$BASE_URL/SHA256SUMS.sig" "$WORKDIR/SHA256SUMS.sig"
fi

# 1. Verify Ed25519 signature over SHA256SUMS BEFORE downloading or trusting any release archive.
if ! verify_ed25519_signature "$WORKDIR/SHA256SUMS" "$WORKDIR/SHA256SUMS.sig" "$PUBKEY"; then
  echo "error: Ed25519 signature verification failed for SHA256SUMS.sig (keyId: $DEFAULT_RELEASE_KEY_ID)" >&2
  exit 3
fi

TARBALL_NAME="$(awk '/\.tgz$/ { print $2; exit }' "$WORKDIR/SHA256SUMS")"
if [ -z "$TARBALL_NAME" ]; then
  echo "error: no .tgz archive listed in SHA256SUMS" >&2
  exit 3
fi
case "$TARBALL_NAME" in
  */*|*..*)
    echo "error: unsafe archive name in SHA256SUMS: $TARBALL_NAME" >&2
    exit 3
    ;;
esac

if [ -n "$LOCAL_DIR" ]; then
  if [ ! -f "$LOCAL_DIR/$TARBALL_NAME" ]; then
    echo "error: archive $TARBALL_NAME listed in SHA256SUMS is missing from $LOCAL_DIR" >&2
    exit 3
  fi
  cp "$LOCAL_DIR/$TARBALL_NAME" "$WORKDIR/$TARBALL_NAME"
else
  curl_fetch "$BASE_URL/$TARBALL_NAME" "$WORKDIR/$TARBALL_NAME"
fi

# 2. Verify archive SHA-256 against signed SHA256SUMS.
if ! verify_sha256_line "$WORKDIR" "$WORKDIR/SHA256SUMS" "$TARBALL_NAME"; then
  exit 3
fi

# 3. Extract verified archive into staging directory.
STAGE_DIR="$WORKDIR/extracted"
mkdir -p "$STAGE_DIR"
tar -xzf "$WORKDIR/$TARBALL_NAME" -C "$STAGE_DIR"
if [ ! -f "$STAGE_DIR/package/package.json" ]; then
  echo "error: extracted archive lacks package/package.json" >&2
  exit 1
fi

INSTALLED_VERSION="$(read_package_field "$STAGE_DIR/package/package.json" "version")"
DEVKIT_BIN_REL="$(read_package_field "$STAGE_DIR/package/package.json" "bin.devkit")"
if [ -z "$DEVKIT_BIN_REL" ]; then
  DEVKIT_BIN_REL="release/src/devkit-cli.js"
fi

WARNINGS=()
if ! command -v bun >/dev/null 2>&1; then
  if [ "$NO_INSTALL_BUN" -eq 1 ]; then
    WARNINGS+=("bun is not on PATH (--no-install-bun set); install Bun separately to execute devkit")
  else
    WARNINGS+=("bun is not on PATH; install Bun separately to execute devkit")
  fi
fi

# 4. Atomic swap into PREFIX/package with backup/rollback and atomic devkit shim write.
mkdir -p "$PREFIX" "$BIN_DIR"
SHIM_PATH="$BIN_DIR/devkit"
SHIM_TMP="$BIN_DIR/.devkit.tmp.$$"

cat > "$SHIM_TMP" <<EOF
#!/usr/bin/env bash
# stitchdevkit-install-shim
set -euo pipefail
exec bun "${PREFIX}/package/${DEVKIT_BIN_REL#./}" "\$@"
EOF
chmod 755 "$SHIM_TMP"

CHANGED="true"
if [ -n "$PREVIOUS_VERSION" ] && [ "$PREVIOUS_VERSION" = "$INSTALLED_VERSION" ] && [ -x "$SHIM_PATH" ]; then
  if cmp -s "$SHIM_TMP" "$SHIM_PATH" 2>/dev/null; then
    CHANGED="false"
  fi
fi

if [ -d "$PREFIX/package" ]; then
  BACKUP_DIR="$PREFIX/.package.backup.$$"
  rm -rf "$BACKUP_DIR"
  mv "$PREFIX/package" "$BACKUP_DIR"
fi
SWAPPED=1
mv "$STAGE_DIR/package" "$PREFIX/package"
mv "$SHIM_TMP" "$SHIM_PATH"
if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
  rm -rf "$BACKUP_DIR"
  BACKUP_DIR=""
fi
SWAPPED=0

CONFIGURED="false"
if [ "$PLATFORM" = "darwin-arm64" ] || [ "$PLATFORM" = "darwin-x64" ]; then
  PROFILE_CANDIDATE="${HOME:-}/Library/Application Support/stitchdevkit/host-apps.json"
else
  PROFILE_CANDIDATE="/etc/stitchdevkit/host-apps.json"
fi
if [ -f "$PROFILE_CANDIDATE" ] && grep -q '"surfaceUpdateSource"' "$PROFILE_CANDIDATE" 2>/dev/null; then
  CONFIGURED="true"
fi

if [ "$JSON_OUTPUT" -eq 1 ]; then
  emit_json_summary \
    "$PREVIOUS_VERSION" \
    "$INSTALLED_VERSION" \
    "$CHANGED" \
    "$SHIM_PATH" \
    "$CONFIGURED" \
    "${WARNINGS[@]+"${WARNINGS[@]}"}"
else
  echo "installed verified $TARBALL_NAME ($INSTALLED_VERSION) into $PREFIX/package (shim: $SHIM_PATH)"
fi
