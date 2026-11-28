#!/usr/bin/env bash
set -euo pipefail

# Verified installer for public release tarballs.
# Verifies SHA256SUMS + Ed25519 SHA256SUMS.sig against the embedded release public key
# (or an explicit --pubkey / DEVKIT_RELEASE_PUBKEY_FILE override) before extraction.

DEFAULT_RELEASE_PUBLIC_KEY_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=
-----END PUBLIC KEY-----'

usage() {
  cat <<'EOF'
Usage: install.sh --prefix <install-dir> (--dir <release-dir> | --version <vX.Y.Z> [--repo <owner/name>]) [--pubkey <ed25519-pub.pem>]

Options:
  --pubkey <file>    Optional Ed25519 public key PEM override (default: embedded release key, or DEVKIT_RELEASE_PUBKEY_FILE)
  --prefix <dir>     Destination directory for the verified package extraction
  --dir <dir>        Local directory containing the release tarball, SHA256SUMS and SHA256SUMS.sig
  --version <tag>    Release tag (e.g. v0.293.0) to download from GitHub Releases
  --repo <owner/org> GitHub repository (default: max-listov/stitchdevkit)
  -h, --help         Show this help
EOF
}

PUBKEY="${DEVKIT_RELEASE_PUBKEY_FILE:-}"
PREFIX=""
LOCAL_DIR=""
VERSION=""
REPO="max-listov/stitchdevkit"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --pubkey)
      PUBKEY="${2:-}"
      shift 2
      ;;
    --prefix)
      PREFIX="${2:-}"
      shift 2
      ;;
    --dir)
      LOCAL_DIR="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --repo)
      REPO="${2:-}"
      shift 2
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

if [ -n "$PUBKEY" ] && [ ! -f "$PUBKEY" ]; then
  echo "error: Ed25519 public key file not found: $PUBKEY" >&2
  exit 2
fi
if [ -z "$PREFIX" ]; then
  echo "error: destination directory is required (--prefix <dir>)" >&2
  exit 2
fi
if [ -n "$LOCAL_DIR" ] && [ -n "$VERSION" ]; then
  echo "error: pass either --dir or --version, not both" >&2
  exit 2
fi
if [ -z "$LOCAL_DIR" ] && [ -z "$VERSION" ]; then
  echo "error: pass --dir <release-dir> or --version <vX.Y.Z>" >&2
  exit 2
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "error: openssl is required for Ed25519 signature verification" >&2
  exit 1
fi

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
  local actual
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$workdir/$asset_name" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$workdir/$asset_name" | awk '{ print $1 }')"
  else
    echo "error: sha256sum or shasum is required" >&2
    return 1
  fi
  if [ "$actual" != "$expected" ]; then
    echo "error: checksum mismatch for $asset_name (expected $expected, got $actual)" >&2
    return 1
  fi
}

WORKDIR="$(mktemp -d)"
cleanup() {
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
  cp "$LOCAL_DIR"/SHA256SUMS "$WORKDIR/SHA256SUMS"
  cp "$LOCAL_DIR"/SHA256SUMS.sig "$WORKDIR/SHA256SUMS.sig"
  TARBALL_NAME="$(awk '/\.tgz$/ { print $2; exit }' "$WORKDIR/SHA256SUMS")"
  if [ -z "$TARBALL_NAME" ]; then
    echo "error: no .tgz archive listed in SHA256SUMS" >&2
    exit 1
  fi
  case "$TARBALL_NAME" in
    */*|*..*)
      echo "error: unsafe archive name in SHA256SUMS: $TARBALL_NAME" >&2
      exit 1
      ;;
  esac
  cp "$LOCAL_DIR/$TARBALL_NAME" "$WORKDIR/$TARBALL_NAME"
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "error: curl is required for GitHub Releases download" >&2
    exit 1
  fi
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
  curl -fsSL "$BASE_URL/SHA256SUMS" -o "$WORKDIR/SHA256SUMS"
  curl -fsSL "$BASE_URL/SHA256SUMS.sig" -o "$WORKDIR/SHA256SUMS.sig"
  TARBALL_NAME="$(awk '/\.tgz$/ { print $2; exit }' "$WORKDIR/SHA256SUMS")"
  if [ -z "$TARBALL_NAME" ]; then
    echo "error: no .tgz archive listed in SHA256SUMS" >&2
    exit 1
  fi
  case "$TARBALL_NAME" in
    */*|*..*)
      echo "error: unsafe archive name in SHA256SUMS: $TARBALL_NAME" >&2
      exit 1
      ;;
  esac
  curl -fsSL "$BASE_URL/$TARBALL_NAME" -o "$WORKDIR/$TARBALL_NAME"
fi

# 1. Verify Ed25519 signature over SHA256SUMS before trusting any checksum.
if ! openssl pkeyutl -verify -pubin -inkey "$PUBKEY" -rawin \
  -in "$WORKDIR/SHA256SUMS" -sigfile "$WORKDIR/SHA256SUMS.sig" >/dev/null 2>&1; then
  echo "error: Ed25519 signature verification failed for SHA256SUMS.sig" >&2
  exit 1
fi

# 2. Verify archive SHA-256 against signed SHA256SUMS.
verify_sha256_line "$WORKDIR" "$WORKDIR/SHA256SUMS" "$TARBALL_NAME"

# 3. Extract verified archive atomically into destination prefix.
STAGE_DIR="$WORKDIR/extracted"
mkdir -p "$STAGE_DIR"
tar -xzf "$WORKDIR/$TARBALL_NAME" -C "$STAGE_DIR"
if [ ! -f "$STAGE_DIR/package/package.json" ]; then
  echo "error: extracted archive lacks package/package.json" >&2
  exit 1
fi

mkdir -p "$PREFIX"
rm -rf "${PREFIX:?}/package"
mv "$STAGE_DIR/package" "$PREFIX/package"
echo "installed verified $TARBALL_NAME into $PREFIX/package"
