#!/bin/sh
set -eu

# Verified non-interactive POSIX installer for StitchDevKit public releases.
# Verifies SHA256SUMS + Ed25519 SHA256SUMS.sig against the pinned release public key
# (or an explicit --pubkey / DEVKIT_RELEASE_PUBKEY_FILE override) before downloading
# or extracting the release archive.
#
# Exit codes:
#   0  Success (installed, repaired/no-op, or uninstalled)
#   1  Local filesystem / extraction / dependency / runtime error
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
  --root-pubkey <file>      Offline Ed25519 root public key PEM for signed release-keys.json rotation (or DEVKIT_RELEASE_ROOT_PUBKEY_FILE)
  --repo <owner/name>       GitHub repository (default: max-listov/stitchdevkit)
  --no-install-bun          Never install Bun automatically (default behavior; warns if Bun is absent)
  --no-install-deps         Skip installing package production dependencies into <prefix>/package/node_modules
  --json                    Emit a single JSON summary line on stdout
  --uninstall               Remove the installed package and `devkit` shim non-interactively
  -h, --help                Show this help
EOF
}

PUBKEY="${DEVKIT_RELEASE_PUBKEY_FILE:-}"
ROOT_PUBKEY="${DEVKIT_RELEASE_ROOT_PUBKEY_FILE:-}"
PREFIX=""
PREFIX_EXPLICIT=0
BIN_DIR=""
LOCAL_DIR=""
VERSION=""
REPO="max-listov/stitchdevkit"
BASE_URL_OVERRIDE=""
ALLOW_LOOPBACK_HTTP=0
NO_INSTALL_BUN=0
NO_INSTALL_DEPS=0
JSON_OUTPUT=0
UNINSTALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --pubkey)
      [ "$#" -ge 2 ] || { echo "error: --pubkey requires a value" >&2; exit 2; }
      PUBKEY="$2"
      shift 2
      ;;
    --root-pubkey)
      [ "$#" -ge 2 ] || { echo "error: --root-pubkey requires a value" >&2; exit 2; }
      ROOT_PUBKEY="$2"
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
    --no-install-deps)
      NO_INSTALL_DEPS=1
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
  _dp_os_raw="$(uname -s)"
  _dp_arch_raw="$(uname -m)"
  case "$_dp_os_raw" in
    Darwin) _dp_os_norm="darwin" ;;
    Linux) _dp_os_norm="linux" ;;
    *) _dp_os_norm="$_dp_os_raw" ;;
  esac
  case "$_dp_arch_raw" in
    arm64|aarch64) _dp_arch_norm="arm64" ;;
    x86_64|amd64) _dp_arch_norm="x64" ;;
    *) _dp_arch_norm="$_dp_arch_raw" ;;
  esac
  printf '%s-%s' "$_dp_os_norm" "$_dp_arch_norm"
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
  _JSON_IN="$1" awk 'BEGIN {
    s = ENVIRON["_JSON_IN"];
    out = "";
    n = length(s);
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1);
      if (c == "\\") out = out "\\\\";
      else if (c == "\"") out = out "\\\"";
      else if (c == "\n") out = out "\\n";
      else if (c == "\r") out = out "\\r";
      else if (c == "\t") out = out "\\t";
      else out = out c;
    }
    printf "%s", out;
  }'
}

shell_single_quote() {
  _SQ_IN="$1" awk 'BEGIN {
    s = ENVIRON["_SQ_IN"];
    out = "\x27";
    n = length(s);
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1);
      if (c == "\x27") out = out "\x27\\\x27\x27";
      else out = out c;
    }
    printf "%s\x27", out;
  }'
}

json_string_or_null() {
  if [ -z "$1" ]; then
    printf 'null'
  else
    printf '"%s"' "$(json_escape "$1")"
  fi
}

WARNINGS_JSON=""
add_warning() {
  _aw_escaped="$(json_escape "$1")"
  if [ -z "$WARNINGS_JSON" ]; then
    WARNINGS_JSON="\"${_aw_escaped}\""
  else
    WARNINGS_JSON="${WARNINGS_JSON},\"${_aw_escaped}\""
  fi
}

emit_json_summary() {
  _ejs_prev="$1"
  _ejs_inst="$2"
  _ejs_changed="$3"
  _ejs_path="$4"
  _ejs_configured="$5"
  _ejs_warnings="$6"
  printf '{"tool":"stitchdevkit","previousVersion":%s,"installedVersion":%s,"changed":%s,"path":"%s","configured":%s,"warnings":[%s]}\n' \
    "$(json_string_or_null "$_ejs_prev")" \
    "$(json_string_or_null "$_ejs_inst")" \
    "$_ejs_changed" \
    "$(json_escape "$_ejs_path")" \
    "$_ejs_configured" \
    "$_ejs_warnings"
}

read_package_field() {
  _rpf_file="$1"
  _rpf_field="$2"
  [ -f "$_rpf_file" ] || return 0
  if command -v bun >/dev/null 2>&1; then
    bun -e '
      import { readFileSync } from "node:fs";
      const pkg = JSON.parse(readFileSync(process.argv[1], "utf8"));
      const keys = process.argv[2].split(".");
      let cur = pkg;
      for (const k of keys) cur = cur && typeof cur === "object" ? cur[k] : undefined;
      if (typeof cur === "string") process.stdout.write(cur);
    ' "$_rpf_file" "$_rpf_field" 2>/dev/null || true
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
    ' "$_rpf_file" "$_rpf_field" 2>/dev/null || true
    return 0
  fi
  if [ "$_rpf_field" = "version" ]; then
    sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$_rpf_file" | head -n 1
  fi
}

read_state_value() {
  _rsv_file="$1"
  _rsv_key="$2"
  [ -f "$_rsv_file" ] || return 0
  awk -F '=' -v k="$_rsv_key" '$1 == k { print substr($0, length(k) + 2); exit }' "$_rsv_file"
}

PREVIOUS_VERSION="$(read_package_field "$PREFIX/package/package.json" "version")"

if [ "$UNINSTALL" -eq 1 ]; then
  CHANGED="false"
  SHIM_PATH="$BIN_DIR/devkit"
  if [ -e "$PREFIX/package" ]; then
    rm -rf "${PREFIX:?}/package"
    CHANGED="true"
  fi
  if [ -f "$PREFIX/.install-state" ]; then
    rm -f "$PREFIX/.install-state"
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
    emit_json_summary "$PREVIOUS_VERSION" "" "$CHANGED" "$PREFIX" "false" ""
  else
    if [ "$CHANGED" = "true" ]; then
      echo "uninstalled stitchdevkit from $PREFIX"
    else
      echo "stitchdevkit is not installed at $PREFIX"
    fi
  fi
  exit 0
fi

if [ -n "$PUBKEY" ] && [ -n "$ROOT_PUBKEY" ]; then
  echo "error: pass either --pubkey or --root-pubkey, not both" >&2
  exit 2
fi
if [ -n "$PUBKEY" ] && [ ! -f "$PUBKEY" ]; then
  echo "error: Ed25519 public key file not found: $PUBKEY" >&2
  exit 2
fi
if [ -n "$ROOT_PUBKEY" ] && [ ! -f "$ROOT_PUBKEY" ]; then
  echo "error: Ed25519 root public key file not found: $ROOT_PUBKEY" >&2
  exit 2
fi
if [ -n "$LOCAL_DIR" ] && [ -n "$VERSION" ]; then
  echo "error: pass either --dir or --version, not both" >&2
  exit 2
fi
if [ -n "$BASE_URL_OVERRIDE" ]; then
  _bu_rest="${BASE_URL_OVERRIDE#*://}"
  _bu_authority="${_bu_rest%%/*}"
  case "$_bu_authority" in
    *@*)
      echo "error: --base-url must not include userinfo credentials" >&2
      exit 2
      ;;
  esac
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
  _cf_url="$1"
  _cf_dest="$2"
  if [ "$ALLOW_LOOPBACK_HTTP" -eq 1 ] && [ -n "$BASE_URL_OVERRIDE" ]; then
    if ! curl --proto '=https,=http' --proto-redir '=https,=http' -fsSL "$_cf_url" -o "$_cf_dest"; then
      echo "error: failed to download $_cf_url" >&2
      exit 3
    fi
  else
    if ! curl --proto '=https' --proto-redir '=https' -fsSL "$_cf_url" -o "$_cf_dest"; then
      echo "error: failed to download $_cf_url" >&2
      exit 3
    fi
  fi
}

# Fetch an optional asset: returns 0 if downloaded, 1 if HTTP 404, exits 3 on any other error.
curl_fetch_optional() {
  _cfo_url="$1"
  _cfo_dest="$2"
  _cfo_code=""
  if [ "$ALLOW_LOOPBACK_HTTP" -eq 1 ] && [ -n "$BASE_URL_OVERRIDE" ]; then
    _cfo_code="$(curl --proto '=https,=http' --proto-redir '=https,=http' -sSL -o "$_cfo_dest" -w '%{http_code}' "$_cfo_url")" || {
      rm -f "$_cfo_dest"
      echo "error: failed to download $_cfo_url" >&2
      exit 3
    }
  else
    _cfo_code="$(curl --proto '=https' --proto-redir '=https' -sSL -o "$_cfo_dest" -w '%{http_code}' "$_cfo_url")" || {
      rm -f "$_cfo_dest"
      echo "error: failed to download $_cfo_url" >&2
      exit 3
    }
  fi
  if [ "$_cfo_code" = "200" ]; then
    return 0
  fi
  rm -f "$_cfo_dest"
  if [ "$_cfo_code" = "404" ]; then
    return 1
  fi
  echo "error: unexpected HTTP $_cfo_code fetching $_cfo_url" >&2
  exit 3
}

verify_key_ring_and_signature() {
  _vkr_ring="$1"
  _vkr_ring_sig="$2"
  _vkr_root_pub="$3"
  _vkr_sums="$4"
  _vkr_sums_sig="$5"
  _vkr_repo="$6"
  _vkr_now="${DEVKIT_KEY_RING_NOW:-}"
  _vkr_script='
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const [ringPath, ringSigPath, rootPubPath, sumsPath, sumsSigPath, expectedRepo, nowOverride] = process.argv.slice(1);
    const fail = (msg) => { process.stderr.write("error: " + msg + "\n"); process.exit(3); };
    const ringBytes = fs.readFileSync(ringPath);
    const ringSig = fs.readFileSync(ringSigPath);
    const rootPub = fs.readFileSync(rootPubPath, "utf8");
    const sumsBytes = fs.readFileSync(sumsPath);
    const sumsSig = fs.readFileSync(sumsSigPath);
    let rootKey;
    try {
      rootKey = crypto.createPublicKey(rootPub);
      if (rootKey.asymmetricKeyType !== "ed25519") fail("root key is not ed25519");
    } catch { fail("invalid root public key"); }
    if (!crypto.verify(null, ringBytes, rootKey, ringSig)) {
      fail("Ed25519 signature verification failed for release-keys.json.sig");
    }
    let ring;
    try { ring = JSON.parse(ringBytes.toString("utf8")); } catch { fail("invalid release-keys.json"); }
    if (!ring || typeof ring !== "object" || ring.schema !== "stitch-release-keys/v1" || ring.tool !== "stitchdevkit") {
      fail("invalid release-keys.json schema");
    }
    if (!Number.isInteger(ring.version) || ring.version <= 0) {
      fail("invalid release-keys.json version");
    }
    if (ring.repository !== expectedRepo) {
      fail("release-keys.json repository mismatch (got " + ring.repository + ", expected " + expectedRepo + ")");
    }
    const nowMs = nowOverride ? Date.parse(nowOverride) : Date.now();
    if (!Number.isFinite(nowMs)) fail("invalid DEVKIT_KEY_RING_NOW timestamp");
    const issuedMs = Date.parse(ring.issuedAt);
    const expiresMs = Date.parse(ring.expiresAt);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || issuedMs >= expiresMs) {
      fail("invalid release-keys.json validity window");
    }
    if (nowMs < issuedMs) fail("release-keys.json is not yet valid");
    if (nowMs > expiresMs) fail("release-keys.json has expired");
    if (!Array.isArray(ring.keys) || ring.keys.length === 0) fail("release-keys.json has no keys");
    if (!Array.isArray(ring.revokedKeyIds)) fail("release-keys.json revokedKeyIds must be an array");
    const revoked = new Set();
    for (const id of ring.revokedKeyIds) {
      if (typeof id !== "string" || id.length === 0) fail("invalid entry in release-keys.json revokedKeyIds");
      revoked.add(id);
    }
    const seenKeyIds = new Set();
    for (const entry of ring.keys) {
      if (!entry || typeof entry !== "object" || typeof entry.keyId !== "string" || entry.keyId.length === 0) {
        fail("release-keys.json contains a key with missing keyId");
      }
      if (seenKeyIds.has(entry.keyId)) fail("duplicate keyId in release-keys.json: " + entry.keyId);
      seenKeyIds.add(entry.keyId);
      if (entry.status !== "active" && entry.status !== "revoked") {
        fail("invalid key status in release-keys.json for " + entry.keyId);
      }
    }
    let matchedFailure = null;
    for (const entry of ring.keys) {
      let ok = false;
      try {
        const pub = crypto.createPublicKey(entry.publicKeyPem);
        if (pub.asymmetricKeyType === "ed25519") ok = crypto.verify(null, sumsBytes, pub, sumsSig);
      } catch { ok = false; }
      if (!ok) continue;
      if (entry.status !== "active" || revoked.has(entry.keyId)) {
        matchedFailure = matchedFailure || ("signing key " + entry.keyId + " is revoked");
        continue;
      }
      const nb = Date.parse(entry.notBefore);
      const na = Date.parse(entry.notAfter);
      if (!Number.isFinite(nb) || !Number.isFinite(na) || nb >= na) {
        matchedFailure = matchedFailure || ("signing key " + entry.keyId + " has invalid validity window");
        continue;
      }
      if (nowMs < nb) { matchedFailure = matchedFailure || ("signing key " + entry.keyId + " is not yet valid"); continue; }
      if (nowMs > na) { matchedFailure = matchedFailure || ("signing key " + entry.keyId + " has expired"); continue; }
      process.exit(0);
    }
    fail(matchedFailure || "SHA256SUMS.sig does not match any active key in release-keys.json");
  '
  if command -v bun >/dev/null 2>&1; then
    bun -e "$_vkr_script" "$_vkr_ring" "$_vkr_ring_sig" "$_vkr_root_pub" "$_vkr_sums" "$_vkr_sums_sig" "$_vkr_repo" "$_vkr_now"
    return $?
  fi
  if command -v node >/dev/null 2>&1; then
    node -e "$_vkr_script" "$_vkr_ring" "$_vkr_ring_sig" "$_vkr_root_pub" "$_vkr_sums" "$_vkr_sums_sig" "$_vkr_repo" "$_vkr_now"
    return $?
  fi
  echo "error: Bun or Node is required to verify signed release-keys.json key rings" >&2
  return 3
}

verify_ed25519_signature() {
  _ves_sums="$1"
  _ves_sig="$2"
  _ves_pub="$3"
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
    ' "$_ves_sums" "$_ves_pub" "$_ves_sig" >/dev/null 2>&1; then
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
    ' "$_ves_sums" "$_ves_pub" "$_ves_sig" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if command -v openssl >/dev/null 2>&1; then
    _ves_ossl="$(openssl version 2>/dev/null || true)"
    case "$_ves_ossl" in
      LibreSSL*)
        echo "error: stock macOS LibreSSL does not support Ed25519 -rawin; install Bun or Node to verify signatures" >&2
        return 1
        ;;
    esac
    if openssl pkeyutl -verify -pubin -inkey "$_ves_pub" -rawin \
      -in "$_ves_sums" -sigfile "$_ves_sig" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  echo "error: Bun, Node, or OpenSSL 3+ is required for Ed25519 signature verification" >&2
  return 1
}

read_sha256_expected() {
  _rse_sums="$1"
  _rse_name="$2"
  awk -v name="$_rse_name" '$2 == name { print $1; exit }' "$_rse_sums"
}

verify_sha256_line() {
  _vsl_workdir="$1"
  _vsl_sums="$2"
  _vsl_asset="$3"
  _vsl_expected="$(read_sha256_expected "$_vsl_sums" "$_vsl_asset")"
  if [ -z "$_vsl_expected" ]; then
    echo "error: $_vsl_asset is not listed in SHA256SUMS" >&2
    return 1
  fi
  _vsl_actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    _vsl_out="$(sha256sum "$_vsl_workdir/$_vsl_asset")" || return 1
    _vsl_actual="${_vsl_out%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    _vsl_out="$(shasum -a 256 "$_vsl_workdir/$_vsl_asset")" || return 1
    _vsl_actual="${_vsl_out%% *}"
  elif command -v bun >/dev/null 2>&1; then
    _vsl_actual="$(bun -e '
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"));
    ' "$_vsl_workdir/$_vsl_asset")" || return 1
  else
    echo "error: sha256sum, shasum, or bun is required for checksum verification" >&2
    return 1
  fi
  if [ "$_vsl_actual" != "$_vsl_expected" ]; then
    echo "error: checksum mismatch for $_vsl_asset (expected $_vsl_expected, got $_vsl_actual)" >&2
    return 1
  fi
}

WORKDIR="$(mktemp -d)"
STAGE_WRAP=""
STAGE_PKG=""
SHIM_TMP=""
STATE_TMP=""
BACKUP_DIR=""
SWAPPED=0

cleanup() {
  _cleanup_rc=$?
  if [ "$_cleanup_rc" -ne 0 ] && [ "$SWAPPED" -eq 1 ] && [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    rm -rf "${PREFIX:?}/package" 2>/dev/null || true
    mv "$BACKUP_DIR" "$PREFIX/package" 2>/dev/null || true
  elif [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    rm -rf "$BACKUP_DIR" 2>/dev/null || true
  fi
  if [ -n "$STAGE_PKG" ] && [ -e "$STAGE_PKG" ]; then
    rm -rf "$STAGE_PKG" 2>/dev/null || true
  fi
  if [ -n "$STAGE_WRAP" ] && [ -e "$STAGE_WRAP" ]; then
    rm -rf "$STAGE_WRAP" 2>/dev/null || true
  fi
  if [ -n "$SHIM_TMP" ] && [ -e "$SHIM_TMP" ]; then
    rm -f "$SHIM_TMP" 2>/dev/null || true
  fi
  if [ -n "$STATE_TMP" ] && [ -e "$STATE_TMP" ]; then
    rm -f "$STATE_TMP" 2>/dev/null || true
  fi
  if [ -n "$WORKDIR" ] && [ -e "$WORKDIR" ]; then
    rm -rf "$WORKDIR" 2>/dev/null || true
  fi
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

if [ -z "$PUBKEY" ]; then
  PUBKEY="$WORKDIR/release-public.pem"
  printf '%s\n' "$DEFAULT_RELEASE_PUBLIC_KEY_PEM" > "$PUBKEY"
fi

HAS_KEY_RING=0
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
  _kr_json_present=0
  _kr_sig_present=0
  [ -f "$LOCAL_DIR/release-keys.json" ] && _kr_json_present=1
  [ -f "$LOCAL_DIR/release-keys.json.sig" ] && _kr_sig_present=1
  if [ "$_kr_json_present" -ne "$_kr_sig_present" ]; then
    echo "error: incomplete key ring in $LOCAL_DIR (release-keys.json and release-keys.json.sig must both be present)" >&2
    exit 3
  fi
  if [ "$_kr_json_present" -eq 1 ]; then
    cp "$LOCAL_DIR/release-keys.json" "$WORKDIR/release-keys.json"
    cp "$LOCAL_DIR/release-keys.json.sig" "$WORKDIR/release-keys.json.sig"
    HAS_KEY_RING=1
  fi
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
  if [ -n "$ROOT_PUBKEY" ]; then
    curl_fetch "$BASE_URL/release-keys.json" "$WORKDIR/release-keys.json"
    curl_fetch "$BASE_URL/release-keys.json.sig" "$WORKDIR/release-keys.json.sig"
    HAS_KEY_RING=1
  else
    _kr_json_present=0
    _kr_sig_present=0
    if curl_fetch_optional "$BASE_URL/release-keys.json" "$WORKDIR/release-keys.json"; then
      _kr_json_present=1
    fi
    if curl_fetch_optional "$BASE_URL/release-keys.json.sig" "$WORKDIR/release-keys.json.sig"; then
      _kr_sig_present=1
    fi
    if [ "$_kr_json_present" -ne "$_kr_sig_present" ]; then
      echo "error: incomplete key ring at $BASE_URL (release-keys.json and release-keys.json.sig must both be present)" >&2
      exit 3
    fi
    if [ "$_kr_json_present" -eq 1 ]; then
      HAS_KEY_RING=1
    fi
  fi
fi

# 1. Verify Ed25519 signature over SHA256SUMS BEFORE downloading or trusting any release archive.
if [ -n "$ROOT_PUBKEY" ]; then
  if [ "$HAS_KEY_RING" -ne 1 ]; then
    echo "error: --root-pubkey requires release-keys.json and release-keys.json.sig" >&2
    exit 3
  fi
  if ! verify_key_ring_and_signature "$WORKDIR/release-keys.json" "$WORKDIR/release-keys.json.sig" "$ROOT_PUBKEY" "$WORKDIR/SHA256SUMS" "$WORKDIR/SHA256SUMS.sig" "$REPO"; then
    exit 3
  fi
else
  if ! verify_ed25519_signature "$WORKDIR/SHA256SUMS" "$WORKDIR/SHA256SUMS.sig" "$PUBKEY"; then
    echo "error: Ed25519 signature verification failed for SHA256SUMS.sig (keyId: $DEFAULT_RELEASE_KEY_ID)" >&2
    exit 3
  fi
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

TARBALL_SHA256="$(read_sha256_expected "$WORKDIR/SHA256SUMS" "$TARBALL_NAME")"
if [ -z "$TARBALL_SHA256" ]; then
  echo "error: missing SHA-256 entry for $TARBALL_NAME" >&2
  exit 3
fi

HAS_BUN=0
if command -v bun >/dev/null 2>&1; then
  HAS_BUN=1
else
  if [ "$NO_INSTALL_BUN" -eq 1 ]; then
    add_warning "bun is not on PATH (--no-install-bun set); install Bun separately to execute devkit"
  else
    add_warning "bun is not on PATH; install Bun separately to execute devkit"
  fi
fi

NEED_DEPS=0
if [ "$HAS_BUN" -eq 1 ] && [ "$NO_INSTALL_DEPS" -eq 0 ]; then
  NEED_DEPS=1
fi

SHIM_PATH="$BIN_DIR/devkit"
STATE_FILE="$PREFIX/.install-state"

render_shim_file() {
  _rsf_target="$1"
  _rsf_rel="$2"
  _rsf_entry="$(shell_single_quote "${PREFIX}/package/${_rsf_rel#./}")"
  cat > "$_rsf_target" <<EOF
#!/bin/sh
# stitchdevkit-install-shim
set -eu
exec bun ${_rsf_entry} "\$@"
EOF
  chmod 755 "$_rsf_target"
}

# Fast-path idempotency check: skip download/extract/bun-install when the exact signed archive,
# shim and required node_modules state are already intact on disk.
FAST_MATCH=0
if [ -n "$PREVIOUS_VERSION" ] && [ -f "$STATE_FILE" ] && [ -x "$SHIM_PATH" ]; then
  _state_sha="$(read_state_value "$STATE_FILE" "tarball_sha256")"
  _state_deps="$(read_state_value "$STATE_FILE" "deps_installed")"
  if [ "$_state_sha" = "$TARBALL_SHA256" ]; then
    _deps_ok=0
    if [ "$NEED_DEPS" -eq 0 ]; then
      _deps_ok=1
    elif [ "$_state_deps" = "1" ] && [ -d "$PREFIX/package/node_modules" ]; then
      _deps_ok=1
    fi
    if [ "$_deps_ok" -eq 1 ]; then
      _cur_rel="$(read_package_field "$PREFIX/package/package.json" "bin.devkit")"
      if [ -z "$_cur_rel" ]; then
        _cur_rel="release/src/devkit-cli.js"
      fi
      _check_shim="$WORKDIR/shim.expected"
      render_shim_file "$_check_shim" "$_cur_rel"
      if cmp -s "$_check_shim" "$SHIM_PATH" 2>/dev/null; then
        FAST_MATCH=1
      fi
    fi
  fi
fi

if [ "$FAST_MATCH" -eq 1 ]; then
  INSTALLED_VERSION="$PREVIOUS_VERSION"
  CHANGED="false"
else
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

  # 3. Extract verified archive on the SAME filesystem as PREFIX so swap is an atomic rename(2).
  mkdir -p "$PREFIX" "$BIN_DIR"
  STAGE_WRAP="$PREFIX/.stage.wrap.$$"
  STAGE_PKG="$PREFIX/.package.staging.$$"
  rm -rf "$STAGE_WRAP" "$STAGE_PKG"
  mkdir -p "$STAGE_WRAP"
  tar -xzf "$WORKDIR/$TARBALL_NAME" -C "$STAGE_WRAP"
  if [ ! -f "$STAGE_WRAP/package/package.json" ]; then
    echo "error: extracted archive lacks package/package.json" >&2
    exit 1
  fi
  mv "$STAGE_WRAP/package" "$STAGE_PKG"
  rmdir "$STAGE_WRAP"
  STAGE_WRAP=""

  INSTALLED_VERSION="$(read_package_field "$STAGE_PKG/package.json" "version")"
  DEVKIT_BIN_REL="$(read_package_field "$STAGE_PKG/package.json" "bin.devkit")"
  if [ -z "$DEVKIT_BIN_REL" ]; then
    DEVKIT_BIN_REL="release/src/devkit-cli.js"
  fi

  # 4. Install production dependencies inside the staged package before swapping into place.
  DEPS_INSTALLED=0
  if [ "$NEED_DEPS" -eq 1 ]; then
    if ! (cd "$STAGE_PKG" && bun install --production --no-save --ignore-scripts --prefer-offline) >"$WORKDIR/bun-install.log" 2>&1; then
      echo "error: failed to install StitchDevKit runtime dependencies via bun install" >&2
      cat "$WORKDIR/bun-install.log" >&2
      exit 1
    fi
    DEPS_INSTALLED=1
  fi

  # 5. Atomic same-FS swap into PREFIX/package with backup/rollback, shim and state file.
  SHIM_TMP="$BIN_DIR/.devkit.tmp.$$"
  render_shim_file "$SHIM_TMP" "$DEVKIT_BIN_REL"

  STATE_TMP="$PREFIX/.install-state.tmp.$$"
  printf 'tarball_sha256=%s\ndeps_installed=%s\n' "$TARBALL_SHA256" "$DEPS_INSTALLED" > "$STATE_TMP"

  CHANGED="true"
  if [ -d "$PREFIX/package" ]; then
    BACKUP_DIR="$PREFIX/.package.backup.$$"
    rm -rf "$BACKUP_DIR"
    mv "$PREFIX/package" "$BACKUP_DIR"
  fi
  SWAPPED=1
  mv "$STAGE_PKG" "$PREFIX/package"
  STAGE_PKG=""
  mv "$SHIM_TMP" "$SHIM_PATH"
  SHIM_TMP=""
  mv "$STATE_TMP" "$STATE_FILE"
  STATE_TMP=""
  if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    rm -rf "$BACKUP_DIR"
    BACKUP_DIR=""
  fi
  SWAPPED=0
fi

CONFIGURED="false"
if [ -n "${DEVKIT_NODE_ROOT:-}" ]; then
  PROFILE_CANDIDATE="${DEVKIT_NODE_ROOT}/etc/stitchdevkit/host-apps.json"
elif [ "$PLATFORM" = "darwin-arm64" ] || [ "$PLATFORM" = "darwin-x64" ]; then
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
    "$WARNINGS_JSON"
else
  echo "installed verified $TARBALL_NAME ($INSTALLED_VERSION) into $PREFIX/package (shim: $SHIM_PATH)"
fi
