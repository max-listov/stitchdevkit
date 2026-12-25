#!/bin/sh
set -eu

# Verified non-interactive POSIX installer for StitchDevKit public releases.
# Verifies SHA256SUMS + Ed25519 SHA256SUMS.sig against the pinned release public key
# (or an explicit --pubkey / DEVKIT_RELEASE_PUBKEY_FILE override) before downloading
# or extracting the release archive.
#
# Exit codes (the release contract every product of the family installs by):
#   0  Done: installed, updated, repaired, already there, or uninstalled
#   1  Failed: local filesystem / extraction / dependency / runtime error
#   2  Refused by a rule: usage, unsupported platform, an older version than the installed one,
#      or another installation running at the same time
#   3  Not verified: network, Ed25519 signature, SHA-256 checksum, or another version than asked for
#
# With --json the last line of stdout is the report. The last line of stderr is the reason of a
# failure.

DEFAULT_RELEASE_KEY_ID="stitchdevkit-release-2026-ed25519"
DEFAULT_RELEASE_PUBLIC_KEY_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=
-----END PUBLIC KEY-----'

usage() {
  cat <<'EOF'
Usage:
  install.sh [options]
  install.sh --bootstrap-host-apps [host-apps options] [options]
  install.sh --uninstall [--prefix <dir>] [--bin-dir <dir>] [--json]

Options:
  --version <X.Y.Z|vX.Y.Z>  Release version/tag to install from GitHub Releases (default: latest)
  --from <release-dir>      Take the release from a local directory instead of GitHub, verified the same way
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

Host-apps bootstrap options (require --bootstrap-host-apps):
  --bootstrap-host-apps                 Run devkit-apps-install immediately after verified extraction
  --node-id <id>                        Stable node identity for apps-profile.json
  --environment <env>                   Node environment (e.g. production, development)
  --profile <systemd|launchd>           Primary supervisor mode for this node
  --github-releases <owner/repo>        Override github-releases update source (defaults to --repo)
  --target-root <abs-path>              Stage host-apps installation under a custom absolute root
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
BOOTSTRAP_HOST_APPS=0
BOOTSTRAP_HAS_OPTION=0
BOOTSTRAP_NODE_ID=""
BOOTSTRAP_ENVIRONMENT=""
BOOTSTRAP_PROFILE=""
BOOTSTRAP_TARGET_ROOT=""
BOOTSTRAP_GITHUB_RELEASES=""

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
    --from)
      [ "$#" -ge 2 ] || { echo "error: --from requires a value" >&2; exit 2; }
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
    --bootstrap-host-apps)
      BOOTSTRAP_HOST_APPS=1
      shift
      ;;
    --node-id)
      [ "$#" -ge 2 ] || { echo "error: --node-id requires a value" >&2; exit 2; }
      [ -n "$2" ] || { echo "error: --node-id must not be empty" >&2; exit 2; }
      BOOTSTRAP_NODE_ID="$2"
      BOOTSTRAP_HAS_OPTION=1
      shift 2
      ;;
    --environment)
      [ "$#" -ge 2 ] || { echo "error: --environment requires a value" >&2; exit 2; }
      [ -n "$2" ] || { echo "error: --environment must not be empty" >&2; exit 2; }
      BOOTSTRAP_ENVIRONMENT="$2"
      BOOTSTRAP_HAS_OPTION=1
      shift 2
      ;;
    --profile)
      [ "$#" -ge 2 ] || { echo "error: --profile requires a value" >&2; exit 2; }
      [ -n "$2" ] || { echo "error: --profile must not be empty" >&2; exit 2; }
      case "$2" in
        systemd|launchd) ;;
        *)
          echo "error: unsupported --profile '$2'; supported values: systemd, launchd" >&2
          exit 2
          ;;
      esac
      BOOTSTRAP_PROFILE="$2"
      BOOTSTRAP_HAS_OPTION=1
      shift 2
      ;;
    --target-root)
      [ "$#" -ge 2 ] || { echo "error: --target-root requires a value" >&2; exit 2; }
      [ -n "$2" ] || { echo "error: --target-root must not be empty" >&2; exit 2; }
      BOOTSTRAP_TARGET_ROOT="$2"
      BOOTSTRAP_HAS_OPTION=1
      shift 2
      ;;
    --github-releases)
      [ "$#" -ge 2 ] || { echo "error: --github-releases requires a value" >&2; exit 2; }
      [ -n "$2" ] || { echo "error: --github-releases must not be empty" >&2; exit 2; }
      BOOTSTRAP_GITHUB_RELEASES="$2"
      BOOTSTRAP_HAS_OPTION=1
      shift 2
      ;;
    --adapters|--pm2-command|--observed-pm2-scope)
      echo "error: $1 was removed; configure systemd or launchd via --profile" >&2
      exit 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      echo "error: unknown argument: $1" >&2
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

if [ "$BOOTSTRAP_HAS_OPTION" -eq 1 ] && [ "$BOOTSTRAP_HOST_APPS" -ne 1 ]; then
  echo "error: host-apps bootstrap options require --bootstrap-host-apps" >&2
  exit 2
fi
# Bun's own installer puts it here, and a terminal that was open before does not have it on PATH.
if ! command -v bun >/dev/null 2>&1; then
  _bun_home="${BUN_INSTALL:-${HOME:-}/.bun}/bin"
  if [ -x "$_bun_home/bun" ]; then
    PATH="${PATH:-/usr/bin:/bin}:$_bun_home"
    export PATH
  fi
fi

if [ "$BOOTSTRAP_HOST_APPS" -eq 1 ]; then
  if [ "$UNINSTALL" -eq 1 ]; then
    echo "error: --bootstrap-host-apps cannot be combined with --uninstall" >&2
    exit 2
  fi
  if [ "$NO_INSTALL_DEPS" -eq 1 ]; then
    echo "error: --bootstrap-host-apps cannot be combined with --no-install-deps" >&2
    exit 2
  fi
  if [ -n "$BOOTSTRAP_TARGET_ROOT" ]; then
    case "$BOOTSTRAP_TARGET_ROOT" in
      /*) ;;
      *)
        echo "error: --target-root must be an absolute path: $BOOTSTRAP_TARGET_ROOT" >&2
        exit 2
        ;;
    esac
  fi
  if ! command -v bun >/dev/null 2>&1; then
    echo "error: --bootstrap-host-apps requires bun on PATH" >&2
    exit 1
  fi
fi

resolve_abs_file_path() {
  _rafp_dir="$(dirname -- "$1")"
  _rafp_base="$(basename -- "$1")"
  _rafp_abs_dir="$(cd -- "$_rafp_dir" && pwd -P)"
  if [ "$_rafp_abs_dir" = "/" ]; then
    printf '/%s' "$_rafp_base"
  else
    printf '%s/%s' "$_rafp_abs_dir" "$_rafp_base"
  fi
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

while [ "$PREFIX" != "/" ] && [ "${PREFIX%/}" != "$PREFIX" ]; do
  PREFIX="${PREFIX%/}"
done

if [ -z "$BIN_DIR" ]; then
  if [ "$PREFIX_EXPLICIT" -eq 1 ]; then
    BIN_DIR="${PREFIX}/bin"
  else
    BIN_DIR="${HOME}/.local/bin"
  fi
fi

while [ "$BIN_DIR" != "/" ] && [ "${BIN_DIR%/}" != "$BIN_DIR" ]; do
  BIN_DIR="${BIN_DIR%/}"
done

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
WARNINGS_TEXT=""
add_warning() {
  WARNINGS_TEXT="${WARNINGS_TEXT:+$WARNINGS_TEXT
}warning: $1"
  _aw_escaped="$(json_escape "$1")"
  if [ -z "$WARNINGS_JSON" ]; then
    WARNINGS_JSON="\"${_aw_escaped}\""
  else
    WARNINGS_JSON="${WARNINGS_JSON},\"${_aw_escaped}\""
  fi
}

# The report. tool, action, fromVersion and toVersion are the contract; the rest is DevKit's own.
emit_report() {
  _er_action="$1"
  _er_from="$2"
  _er_to="$3"
  _er_repaired="$4"
  _er_path="$5"
  _er_configured="$6"
  _er_warnings="$7"
  printf '{"tool":"stitchdevkit","action":"%s","fromVersion":%s,"toVersion":%s,"repaired":%s,"path":"%s","configured":%s,"warnings":[%s]}\n' \
    "$_er_action" \
    "$(json_string_or_null "$_er_from")" \
    "$(json_string_or_null "$_er_to")" \
    "$_er_repaired" \
    "$(json_escape "$_er_path")" \
    "$_er_configured" \
    "$_er_warnings"
}

# SemVer 2.0.0 precedence: prints lt, eq or gt for $1 against $2, or nothing when either is no version.
compare_versions() {
  _CV_A="$1" _CV_B="$2" awk '
    function parse(raw, out,   core, dash, n) {
      sub(/\+.*$/, "", raw)
      dash = index(raw, "-")
      out["pre"] = dash ? substr(raw, dash + 1) : ""
      core = dash ? substr(raw, 1, dash - 1) : raw
      if (core !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) return 0
      if (dash && out["pre"] !~ /^[0-9A-Za-z.-]+$/) return 0
      n = split(core, _numbers, ".")
      for (_i = 1; _i <= n; _i++) out[_i] = _numbers[_i] + 0
      return 1
    }
    function order(x, y) { return x < y ? "lt" : (x > y ? "gt" : "eq") }
    BEGIN {
      if (!parse(ENVIRON["_CV_A"], a) || !parse(ENVIRON["_CV_B"], b)) exit
      for (i = 1; i <= 3; i++) if (a[i] != b[i]) { print order(a[i], b[i]); exit }
      if (a["pre"] == b["pre"]) { print "eq"; exit }
      if (a["pre"] == "") { print "gt"; exit }
      if (b["pre"] == "") { print "lt"; exit }
      na = split(a["pre"], pa, "."); nb = split(b["pre"], pb, ".")
      for (i = 1; i <= na && i <= nb; i++) {
        if (pa[i] == pb[i]) continue
        an = pa[i] ~ /^[0-9]+$/; bn = pb[i] ~ /^[0-9]+$/
        if (an && bn) { print order(pa[i] + 0, pb[i] + 0); exit }
        if (an != bn) { print an ? "lt" : "gt"; exit }
        print order(pa[i] "", pb[i] ""); exit
      }
      print order(na, nb)
    }'
}

# When a process started, so a number the system gave to another process later is not taken for it.
# Empty when the machine cannot say.
process_start() {
  if [ -r "/proc/$1/stat" ]; then
    _ps_boot="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
    printf '%s:%s' "$_ps_boot" "$(awk '{ sub(/^.*\) /, ""); print $20; exit }' "/proc/$1/stat" 2>/dev/null || true)"
  elif command -v ps >/dev/null 2>&1; then
    TZ=UTC LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null || true
  fi
}

# Whether the process that wrote the lock $1 still runs.
install_lock_is_held() {
  _ilh_pid=""
  _ilh_start=""
  {
    IFS= read -r _ilh_pid || true
    IFS= read -r _ilh_start || true
  } 2>/dev/null < "$1" || true
  [ -n "$_ilh_pid" ] && kill -0 "$_ilh_pid" 2>/dev/null \
    && [ "$(process_start "$_ilh_pid")" = "$_ilh_start" ]
}

# Create $1 with the owner in it, or fail when it exists. The shell itself opens the file, so exactly
# one of two runs succeeds. The mkdir command is no lock: the one of uutils (Ubuntu 26.04) looks first
# and answers success to both when the folder appears between its look and its call.
create_install_lock() {
  ( set -C; printf '%s\n%s\n' "$$" "$2" > "$1" ) 2>/dev/null
}

# One installation at a time per prefix. The lock is a file beside the prefix, so a refused run
# leaves the prefix itself untouched; the lock of a process that is gone is taken over.
LOCK_FILE=""
acquire_install_lock() {
  _ail_parent="${PREFIX%/*}"
  if [ "$_ail_parent" = "$PREFIX" ]; then _ail_parent="."; fi
  _ail_lock="${_ail_parent}/.${PREFIX##*/}.install-lock"
  _ail_tries=0
  # Read before the lock is taken, so a lock stands without its owner for one write and no longer.
  _ail_start="$(process_start "$$")"
  mkdir -p "${_ail_parent:-/}"
  while ! create_install_lock "$_ail_lock" "$_ail_start"; do
    if [ ! -e "$_ail_lock" ] && [ ! -w "${_ail_parent:-/}" ]; then
      echo "error: cannot create the install lock $_ail_lock" >&2
      exit 1
    fi
    if install_lock_is_held "$_ail_lock"; then
      echo "error: another installation of stitchdevkit into $PREFIX is running (pid $_ilh_pid)" >&2
      exit 2
    fi
    _ail_tries=$((_ail_tries + 1))
    if [ "$_ail_tries" -gt 30 ]; then
      echo "error: the install lock $_ail_lock cannot be taken; if no installation runs, remove it and ${_ail_lock}.takeover" >&2
      exit 2
    fi
    # Only one run removes a dead lock, and it looks once more: the one it judged may be gone already
    # and a live one in its place. A lock without an owner may be one write from having it.
    if [ -e "$_ail_lock" ] && create_install_lock "${_ail_lock}.takeover" "$_ail_start"; then
      if [ ! -s "$_ail_lock" ]; then sleep 0.2 2>/dev/null || sleep 1; fi
      if ! install_lock_is_held "$_ail_lock"; then rm -f "$_ail_lock"; fi
      rm -f "${_ail_lock}.takeover"
    else
      sleep 0.1 2>/dev/null || sleep 1
    fi
  done
  LOCK_FILE="$_ail_lock"
}

release_install_lock() {
  if [ -n "$LOCK_FILE" ]; then
    rm -f "$LOCK_FILE" 2>/dev/null || true
    LOCK_FILE=""
  fi
}

# A run that was killed between its two renames left the previous version under its backup name.
recover_interrupted_install() {
  for _rii_backup in "$PREFIX"/.package.backup.*; do
    [ -d "$_rii_backup" ] && [ ! -L "$_rii_backup" ] || continue
    if [ ! -e "$PREFIX/package" ] && [ ! -L "$PREFIX/package" ]; then
      mv "$_rii_backup" "$PREFIX/package"
    else
      rm -rf "$_rii_backup"
    fi
  done
  for _rii_left in "$PREFIX"/.package.staging.* "$PREFIX"/.stage.wrap.*; do
    if [ -d "$_rii_left" ] && [ ! -L "$_rii_left" ]; then
      rm -rf "$_rii_left"
    fi
  done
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
  case "$_rpf_field" in
    version|name)
      _rpf_val="$(sed -n "s/^[[:space:]]*\"${_rpf_field}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$_rpf_file" | head -n 1)"
      if [ -z "$_rpf_val" ]; then
        _rpf_val="$(_RPF_KEY="$_rpf_field" awk '
          BEGIN { pat = "\"" ENVIRON["_RPF_KEY"] "\"[ \t]*:[ \t]*\"[^\"]*\"" }
          match($0, pat) {
            m = substr($0, RSTART, RLENGTH)
            sub(/^"[^"]*"[ \t]*:[ \t]*"/, "", m)
            sub(/"$/, "", m)
            print m
            exit
          }
        ' "$_rpf_file")"
      fi
      printf '%s' "$_rpf_val"
      ;;
  esac
}

read_state_value() {
  _rsv_file="$1"
  _rsv_key="$2"
  [ -f "$_rsv_file" ] || return 0
  awk -F '=' -v k="$_rsv_key" '$1 == k { print substr($0, length(k) + 2); exit }' "$_rsv_file"
}

is_safe_rel_path() {
  _isrp_val="$1"
  [ -n "$_isrp_val" ] || return 1
  case "$_isrp_val" in
    /*|..|../*|*/..|*/../*) return 1 ;;
  esac
  _isrp_stripped="${_isrp_val#./}"
  [ -n "$_isrp_stripped" ] || return 1
  case "$_isrp_stripped" in
    /*|..|../*|*/..|*/../*) return 1 ;;
  esac
  return 0
}

shim_targets_prefix() {
  _stp_shim="$1"
  _stp_prefix="$2"
  [ -f "$_stp_shim" ] && [ ! -L "$_stp_shim" ] || return 1
  _stp_quoted_prefix="$(shell_single_quote "${_stp_prefix}/package/")"
  _STP_QUOTED_PREFIX="$_stp_quoted_prefix" awk '
    BEGIN {
      qp = ENVIRON["_STP_QUOTED_PREFIX"]
      entry_prefix = substr(qp, 1, length(qp) - 1)
    }
    $0 == "# stitchdevkit-install-shim" { has_marker = 1 }
    # `exec bun` is the shim of 0.332.0 and earlier.
    substr($0, 1, 9) == "exec bun " || substr($0, 1, 12) == "exec \"$bun\" " {
      line_prefix = (substr($0, 1, 9) == "exec bun " ? "exec bun " : "exec \"$bun\" ") entry_prefix
      if (substr($0, 1, length(line_prefix)) != line_prefix) next
      rest = substr($0, length(line_prefix) + 1)
      if (length(rest) > 6 && substr(rest, length(rest) - 5) == "\047 \"$@\"") {
        has_exec = 1
      }
    }
    END { exit !(has_marker && has_exec) }
  ' "$_stp_shim" 2>/dev/null
}

verify_owned_package_dir() {
  _vopd_action="$1"
  _vopd_dir="$2"
  if [ -L "$_vopd_dir" ] || [ ! -d "$_vopd_dir" ]; then
    echo "error: refusing to $_vopd_action: $_vopd_dir is not a regular directory" >&2
    return 1
  fi
  if [ ! -r "$_vopd_dir" ] || [ ! -x "$_vopd_dir" ]; then
    echo "error: refusing to $_vopd_action: $_vopd_dir is not readable" >&2
    return 1
  fi
  if [ -L "$_vopd_dir/package.json" ] || [ ! -f "$_vopd_dir/package.json" ]; then
    echo "error: refusing to $_vopd_action: $_vopd_dir does not contain a regular package.json" >&2
    return 1
  fi
  if [ ! -r "$_vopd_dir/package.json" ]; then
    echo "error: refusing to $_vopd_action: $_vopd_dir/package.json is not readable" >&2
    return 1
  fi
  _vopd_pkg_name="$(read_package_field "$_vopd_dir/package.json" "name")"
  if [ -z "$_vopd_pkg_name" ]; then
    echo "error: refusing to $_vopd_action: $_vopd_dir/package.json has no readable package name" >&2
    return 1
  fi
  if [ "$_vopd_pkg_name" != "stitchdevkit" ]; then
    echo "error: refusing to $_vopd_action: $_vopd_dir belongs to '$_vopd_pkg_name', not 'stitchdevkit'" >&2
    return 1
  fi
  return 0
}

trap 'exit 130' INT
trap 'exit 143' TERM
trap release_install_lock EXIT
acquire_install_lock
recover_interrupted_install

PREVIOUS_VERSION=""
if [ -d "$PREFIX/package" ] && [ ! -L "$PREFIX/package" ] && [ -f "$PREFIX/package/package.json" ] && [ ! -L "$PREFIX/package/package.json" ]; then
  PREVIOUS_VERSION="$(read_package_field "$PREFIX/package/package.json" "version")"
fi

if [ "$UNINSTALL" -eq 1 ]; then
  CHANGED="false"
  SHIM_PATH="$BIN_DIR/devkit"
  HAS_PACKAGE=0
  if [ -e "$PREFIX/package" ] || [ -L "$PREFIX/package" ]; then
    HAS_PACKAGE=1
  fi
  HAS_STATE=0
  if [ -e "$PREFIX/.install-state" ] || [ -L "$PREFIX/.install-state" ]; then
    HAS_STATE=1
  fi
  HAS_MATCHING_SHIM=0
  if shim_targets_prefix "$SHIM_PATH" "$PREFIX"; then
    HAS_MATCHING_SHIM=1
  fi

  STATE_VALID=0
  if [ "$HAS_STATE" -eq 1 ]; then
    if [ -L "$PREFIX/.install-state" ]; then
      echo "error: refusing to uninstall: $PREFIX/.install-state is a symbolic link" >&2
      exit 1
    fi
    if [ ! -f "$PREFIX/.install-state" ]; then
      echo "error: refusing to uninstall: $PREFIX/.install-state is not a regular file" >&2
      exit 1
    fi
    _uninstall_state_sha="$(read_state_value "$PREFIX/.install-state" "tarball_sha256")"
    if [ -z "$_uninstall_state_sha" ]; then
      echo "error: refusing to uninstall: $PREFIX/.install-state is missing tarball_sha256" >&2
      exit 1
    fi
    STATE_VALID=1
  fi

  if [ "$HAS_PACKAGE" -eq 1 ]; then
    verify_owned_package_dir "uninstall" "$PREFIX/package" || exit 1
    if [ "$STATE_VALID" -ne 1 ] && [ "$HAS_MATCHING_SHIM" -ne 1 ]; then
      echo "error: refusing to uninstall: $PREFIX/package lacks both a valid .install-state and a matching stitchdevkit shim at $SHIM_PATH" >&2
      exit 1
    fi
  fi

  if [ "$HAS_PACKAGE" -eq 1 ]; then
    rm -rf "${PREFIX:?}/package"
    CHANGED="true"
  fi
  if [ "$HAS_STATE" -eq 1 ]; then
    rm -f "$PREFIX/.install-state"
    CHANGED="true"
  fi
  if [ "$HAS_MATCHING_SHIM" -eq 1 ]; then
    rm -f "$SHIM_PATH"
    CHANGED="true"
  fi
  if [ "$CHANGED" = "true" ]; then
    if [ -d "$PREFIX/bin" ] && [ ! -L "$PREFIX/bin" ]; then
      rmdir "$PREFIX/bin" 2>/dev/null || true
    fi
    if [ -d "$PREFIX" ] && [ ! -L "$PREFIX" ]; then
      rmdir "$PREFIX" 2>/dev/null || true
    fi
  fi
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    _uninstall_action="noop"
    if [ "$CHANGED" = "true" ]; then _uninstall_action="uninstalled"; fi
    emit_report "$_uninstall_action" "$PREVIOUS_VERSION" "" "false" "$PREFIX" "false" ""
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
    if (sumsSig.length !== 64 && sumsSig.length !== 128) {
      fail("SHA256SUMS.sig is " + sumsSig.length + " bytes; expected one Ed25519 signature (64) or two (128)");
    }
    const sumsSigs = [sumsSig.subarray(0, 64), sumsSig.subarray(64)].filter((one) => one.length === 64);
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
        if (pub.asymmetricKeyType === "ed25519") {
          ok = sumsSigs.some((one) => crypto.verify(null, sumsBytes, pub, one));
        }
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

# SHA256SUMS.sig holds one Ed25519 signature (64 bytes), or two in a row while the release key is
# being changed. The release is authentic when either one verifies against the key given.
verify_release_signature() {
  _vrs_size="$(wc -c < "$2" | tr -d '[:space:]')"
  case "$_vrs_size" in
    64|128) ;;
    *)
      echo "error: SHA256SUMS.sig is $_vrs_size bytes; expected one Ed25519 signature (64) or two (128)" >&2
      return 1
      ;;
  esac
  _vrs_skip=0
  while [ $((_vrs_skip * 64)) -lt "$_vrs_size" ]; do
    dd if="$2" of="$WORKDIR/signature.one" bs=64 skip="$_vrs_skip" count=1 2>/dev/null || return 1
    if verify_ed25519_signature "$1" "$WORKDIR/signature.one" "$3"; then
      return 0
    fi
    _vrs_skip=$((_vrs_skip + 1))
  done
  return 1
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
  release_install_lock
}
trap cleanup EXIT

EXPLICIT_PUBKEY="$PUBKEY"
EXPLICIT_ROOT_PUBKEY="$ROOT_PUBKEY"
if [ -n "$EXPLICIT_PUBKEY" ]; then
  EXPLICIT_PUBKEY="$(resolve_abs_file_path "$EXPLICIT_PUBKEY")"
fi
if [ -n "$EXPLICIT_ROOT_PUBKEY" ]; then
  EXPLICIT_ROOT_PUBKEY="$(resolve_abs_file_path "$EXPLICIT_ROOT_PUBKEY")"
fi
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
  if ! verify_release_signature "$WORKDIR/SHA256SUMS" "$WORKDIR/SHA256SUMS.sig" "$PUBKEY"; then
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

RELEASE_VERSION="${TARBALL_NAME#stitchdevkit-}"
RELEASE_VERSION="${RELEASE_VERSION%.tgz}"
# The signature covers the checksums and says nothing of the version asked for: an older signed set
# served under a newer tag verifies too.
if [ -n "$VERSION" ] && [ "$RELEASE_VERSION" != "${VERSION#v}" ]; then
  echo "error: the signed release is $RELEASE_VERSION, not ${VERSION#v}" >&2
  exit 3
fi

TARBALL_SHA256="$(read_sha256_expected "$WORKDIR/SHA256SUMS" "$TARBALL_NAME")"
if [ -z "$TARBALL_SHA256" ]; then
  echo "error: missing SHA-256 entry for $TARBALL_NAME" >&2
  exit 3
fi

HAS_BUN=0
BUN_PATH=""
if command -v bun >/dev/null 2>&1; then
  HAS_BUN=1
  BUN_PATH="$(command -v bun)"
  case "$BUN_PATH" in
    # The Bun of a project goes with its dependencies, and a relative path means another file elsewhere.
    */node_modules/*) BUN_PATH="" ;;
    /*) ;;
    *) BUN_PATH="" ;;
  esac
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

case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *) add_warning "$BIN_DIR is not on PATH; add it there to start devkit by its name, or call $BIN_DIR/devkit" ;;
esac

SHIM_PATH="$BIN_DIR/devkit"
STATE_FILE="$PREFIX/.install-state"

# The Bun an installed shim starts, or nothing for the shim of 0.332.0 and earlier.
read_shim_bun() {
  sed -n "s/^bun='\([^']*\)'$/\1/p" "$1" | head -n 1
}

# An installer started with another Bun first on PATH does not replace one that works.
if shim_targets_prefix "$SHIM_PATH" "$PREFIX"; then
  _shim_bun="$(read_shim_bun "$SHIM_PATH")"
  if [ -n "$_shim_bun" ] && [ -x "$_shim_bun" ]; then
    BUN_PATH="$_shim_bun"
  fi
fi

# The shim names the Bun by its path: a terminal of a clean machine has no Bun on PATH. The commands
# devkit starts look for `bun` there too, so the folder is added last when PATH holds none.
render_shim_file() {
  _rsf_target="$1"
  _rsf_rel="$2"
  _rsf_entry="$(shell_single_quote "${PREFIX}/package/${_rsf_rel#./}")"
  cat > "$_rsf_target" <<EOF
#!/bin/sh
# stitchdevkit-install-shim
set -eu
bun=$(shell_single_quote "$BUN_PATH")
if [ ! -x "\$bun" ]; then
  bun="\$(command -v bun || printf '%s' "\${BUN_INSTALL:-\${HOME:-}/.bun}/bin/bun")"
fi
if [ ! -x "\$bun" ]; then
  echo "devkit: Bun is not installed; it was looked for on PATH and at \$bun" >&2
  exit 127
fi
command -v bun >/dev/null 2>&1 || export PATH="\${PATH:-/usr/bin:/bin}:\${bun%/*}"
exec "\$bun" ${_rsf_entry} "\$@"
EOF
  chmod 755 "$_rsf_target"
}

# Refuse before writing anything to PREFIX or BIN_DIR if an existing package entry is not owned by stitchdevkit.
if [ -e "$PREFIX/package" ] || [ -L "$PREFIX/package" ]; then
  verify_owned_package_dir "install" "$PREFIX/package" || exit 1
fi
if [ -n "$PREVIOUS_VERSION" ] && [ "$(compare_versions "$RELEASE_VERSION" "$PREVIOUS_VERSION")" = "lt" ]; then
  echo "error: stitchdevkit $PREVIOUS_VERSION is installed; refusing to replace it with the older $RELEASE_VERSION" >&2
  exit 2
fi

# Fast-path idempotency check: skip download/extract/bun-install when the exact signed archive,
# package metadata, CLI entrypoint, shim and required node_modules state are already intact on disk.
FAST_MATCH=0
if [ -n "$PREVIOUS_VERSION" ] \
  && [ -d "$PREFIX/package" ] && [ ! -L "$PREFIX/package" ] \
  && [ -f "$PREFIX/package/package.json" ] && [ ! -L "$PREFIX/package/package.json" ] \
  && [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ] \
  && [ -x "$SHIM_PATH" ] && [ -f "$SHIM_PATH" ] && [ ! -L "$SHIM_PATH" ]; then
  _cur_name="$(read_package_field "$PREFIX/package/package.json" "name")"
  _state_sha="$(read_state_value "$STATE_FILE" "tarball_sha256")"
  _state_deps="$(read_state_value "$STATE_FILE" "deps_installed")"
  if [ "$_cur_name" = "stitchdevkit" ] && [ "$_state_sha" = "$TARBALL_SHA256" ]; then
    _deps_ok=0
    if [ "$NEED_DEPS" -eq 0 ]; then
      _deps_ok=1
    elif [ "$_state_deps" = "1" ] && [ -d "$PREFIX/package/node_modules" ] && [ ! -L "$PREFIX/package/node_modules" ]; then
      _deps_ok=1
    fi
    if [ "$_deps_ok" -eq 1 ]; then
      _cur_rel="$(read_package_field "$PREFIX/package/package.json" "bin.devkit")"
      if [ -z "$_cur_rel" ]; then
        _cur_rel="release/src/devkit-cli.js"
      fi
      if is_safe_rel_path "$_cur_rel"; then
        _entry_path="$PREFIX/package/${_cur_rel#./}"
        if [ -f "$_entry_path" ] && [ ! -L "$_entry_path" ] && [ -r "$_entry_path" ] && [ -s "$_entry_path" ]; then
          _check_shim="$WORKDIR/shim.expected"
          render_shim_file "$_check_shim" "$_cur_rel"
          if cmp -s "$_check_shim" "$SHIM_PATH" 2>/dev/null; then
            _bootstrap_fast_ok=1
            if [ "$BOOTSTRAP_HOST_APPS" -eq 1 ]; then
              _cur_apps_rel="$(read_package_field "$PREFIX/package/package.json" "entrypoints.apps-install")"
              if [ -z "$_cur_apps_rel" ]; then
                _cur_apps_rel="release/src/host-apps/install-cli.js"
              fi
              if ! is_safe_rel_path "$_cur_apps_rel"; then
                _bootstrap_fast_ok=0
              else
                _cur_apps_entry="$PREFIX/package/${_cur_apps_rel#./}"
                if [ ! -f "$_cur_apps_entry" ] || [ -L "$_cur_apps_entry" ] || [ ! -s "$_cur_apps_entry" ]; then
                  _bootstrap_fast_ok=0
                fi
              fi
            fi
            if [ "$_bootstrap_fast_ok" -eq 1 ]; then
              if [ "$HAS_BUN" -eq 1 ] && [ "$NEED_DEPS" -eq 1 ]; then
                if "$SHIM_PATH" --version >/dev/null 2>&1; then
                  FAST_MATCH=1
                fi
              else
                FAST_MATCH=1
              fi
            fi
          fi
        fi
      fi
    fi
  fi
fi

if [ "$FAST_MATCH" -eq 1 ]; then
  INSTALLED_VERSION="$PREVIOUS_VERSION"
  CHANGED="false"
else
  if [ -n "$LOCAL_DIR" ]; then
    # Every file the signature covers, not the archive alone: a set with one foreign file is not the
    # release that was signed.
    awk '{ print $2 }' "$WORKDIR/SHA256SUMS" > "$WORKDIR/names"
    while IFS= read -r _listed; do
      case "$_listed" in
        ''|*/*|.*)
          echo "error: unsafe file name in SHA256SUMS: $_listed" >&2
          exit 3
          ;;
      esac
      if [ ! -f "$LOCAL_DIR/$_listed" ]; then
        echo "error: $_listed listed in SHA256SUMS is missing from $LOCAL_DIR" >&2
        exit 3
      fi
      if ! verify_sha256_line "$LOCAL_DIR" "$WORKDIR/SHA256SUMS" "$_listed"; then
        exit 3
      fi
    done < "$WORKDIR/names"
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
  if [ "$INSTALLED_VERSION" != "$RELEASE_VERSION" ]; then
    echo "error: $TARBALL_NAME holds stitchdevkit $INSTALLED_VERSION" >&2
    exit 3
  fi
  DEVKIT_BIN_REL="$(read_package_field "$STAGE_PKG/package.json" "bin.devkit")"
  if [ -z "$DEVKIT_BIN_REL" ]; then
    DEVKIT_BIN_REL="release/src/devkit-cli.js"
  fi
  if ! is_safe_rel_path "$DEVKIT_BIN_REL"; then
    echo "error: extracted archive declares unsafe bin.devkit path: $DEVKIT_BIN_REL" >&2
    exit 1
  fi
  _staged_entry="$STAGE_PKG/${DEVKIT_BIN_REL#./}"
  if [ ! -f "$_staged_entry" ] || [ -L "$_staged_entry" ] || [ ! -s "$_staged_entry" ]; then
    echo "error: extracted archive lacks non-empty CLI entrypoint: $DEVKIT_BIN_REL" >&2
    exit 1
  fi

  # 4. Install production dependencies inside the staged package before swapping into place.
  DEPS_INSTALLED=0
  if [ "$NEED_DEPS" -eq 1 ]; then
    if ! (cd "$STAGE_PKG" && bun install --production --no-save --ignore-scripts --prefer-offline) >"$WORKDIR/bun-install.log" 2>&1; then
      cat "$WORKDIR/bun-install.log" >&2
      echo "error: failed to install StitchDevKit runtime dependencies via bun install" >&2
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
  if [ -e "$PREFIX/package" ] || [ -L "$PREFIX/package" ]; then
    verify_owned_package_dir "install" "$PREFIX/package" || exit 1
    BACKUP_DIR="$PREFIX/.package.backup.$$"
    rm -rf "$BACKUP_DIR"
    # Said before the rename: a signal between the two would drop the backup as a leftover.
    SWAPPED=1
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

if [ "$BOOTSTRAP_HOST_APPS" -eq 1 ]; then
  _apps_bin_rel="$(read_package_field "$PREFIX/package/package.json" "entrypoints.apps-install")"
  if [ -z "$_apps_bin_rel" ]; then
    _apps_bin_rel="release/src/host-apps/install-cli.js"
  fi
  if ! is_safe_rel_path "$_apps_bin_rel"; then
    echo "error: installed package declares unsafe entrypoints.apps-install path: $_apps_bin_rel" >&2
    exit 1
  fi
  _apps_entry="$PREFIX/package/${_apps_bin_rel#./}"
  if [ ! -f "$_apps_entry" ] || [ -L "$_apps_entry" ] || [ ! -s "$_apps_entry" ]; then
    echo "error: installed package lacks non-empty host-apps installer: $_apps_bin_rel" >&2
    exit 1
  fi
  _bootstrap_repo="${BOOTSTRAP_GITHUB_RELEASES:-$REPO}"
  set -- "$_apps_entry" --github-releases "$_bootstrap_repo"
  if [ -n "$EXPLICIT_PUBKEY" ]; then
    set -- "$@" --update-public-key "$EXPLICIT_PUBKEY"
  elif [ -n "$EXPLICIT_ROOT_PUBKEY" ]; then
    set -- "$@" --update-root-public-key "$EXPLICIT_ROOT_PUBKEY"
  fi
  if [ -n "$BOOTSTRAP_NODE_ID" ]; then
    set -- "$@" --node-id "$BOOTSTRAP_NODE_ID"
  fi
  if [ -n "$BOOTSTRAP_ENVIRONMENT" ]; then
    set -- "$@" --environment "$BOOTSTRAP_ENVIRONMENT"
  fi
  if [ -n "$BOOTSTRAP_PROFILE" ]; then
    set -- "$@" --profile "$BOOTSTRAP_PROFILE"
  fi
  if [ -n "$BOOTSTRAP_TARGET_ROOT" ]; then
    set -- "$@" --target-root "$BOOTSTRAP_TARGET_ROOT"
  fi
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    if ! bun --no-env-file "$@" >"$WORKDIR/bootstrap-stdout.json"; then
      echo "error: host-apps bootstrap failed" >&2
      exit 1
    fi
  else
    if ! bun --no-env-file "$@"; then
      echo "error: host-apps bootstrap failed" >&2
      exit 1
    fi
  fi
fi

CONFIGURED="false"
_profile_root=""
if [ -n "$BOOTSTRAP_TARGET_ROOT" ]; then
  _profile_root="$BOOTSTRAP_TARGET_ROOT"
elif [ -n "${DEVKIT_NODE_ROOT:-}" ]; then
  _profile_root="$DEVKIT_NODE_ROOT"
fi
while [ -n "$_profile_root" ] && [ "$_profile_root" != "/" ] && [ "${_profile_root%/}" != "$_profile_root" ]; do
  _profile_root="${_profile_root%/}"
done
if [ "$PLATFORM" = "darwin-arm64" ] || [ "$PLATFORM" = "darwin-x64" ]; then
  _rooted_home="${HOME:-}"
  if [ -n "$_profile_root" ] && [ "$_profile_root" != "/" ]; then
    _rooted_home="${_profile_root}/${_rooted_home#/}"
  fi
  PROFILE_CANDIDATE="${_rooted_home}/Library/Application Support/StitchDevKit/apps/profile.json"
else
  if [ -n "$_profile_root" ] && [ "$_profile_root" != "/" ]; then
    PROFILE_CANDIDATE="${_profile_root}/etc/stitchdevkit/apps-profile.json"
  else
    PROFILE_CANDIDATE="/etc/stitchdevkit/apps-profile.json"
  fi
fi
if [ -f "$PROFILE_CANDIDATE" ] && grep -q '"surfaceUpdateSource"' "$PROFILE_CANDIDATE" 2>/dev/null; then
  CONFIGURED="true"
fi

ACTION="noop"
REPAIRED="false"
if [ -z "$PREVIOUS_VERSION" ]; then
  ACTION="installed"
elif [ "$PREVIOUS_VERSION" != "$INSTALLED_VERSION" ]; then
  ACTION="updated"
elif [ "$CHANGED" = "true" ]; then
  # The same version was put back whole: nothing changed for whoever asked for it.
  REPAIRED="true"
fi

if [ "$JSON_OUTPUT" -eq 1 ]; then
  emit_report \
    "$ACTION" \
    "$PREVIOUS_VERSION" \
    "$INSTALLED_VERSION" \
    "$REPAIRED" \
    "$SHIM_PATH" \
    "$CONFIGURED" \
    "$WARNINGS_JSON"
else
  echo "$ACTION: verified $TARBALL_NAME ($INSTALLED_VERSION) in $PREFIX/package (shim: $SHIM_PATH)"
  if [ -n "$WARNINGS_TEXT" ]; then
    printf '%s\n' "$WARNINGS_TEXT" >&2
  fi
fi
