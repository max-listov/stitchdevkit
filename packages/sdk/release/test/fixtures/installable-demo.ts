import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * A product of one shell file with an installer that follows the release contract, and the ways an
 * installer breaks it. Every defect is one the proof has to see.
 */
export const InstallerDefectSchema = z.enum([
  'no-signature-check',
  'no-checksum-check',
  'downgrades',
  'no-lock',
  'mkdir-lock',
  'no-report',
  'no-reason',
  'not-atomic',
  'ignores-version',
  'one-signature-only',
  'runtime-by-name',
  'takes-any-file',
  'trusts-exit-code',
]);
export type InstallerDefect = z.infer<typeof InstallerDefectSchema>;

const keys = generateKeyPairSync('ed25519');

export const demoPrivateKey = keys.privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();

export const demoProduct = {
  id: 'demo-tool',
  label: 'Demo Tool',
  repository: 'example/demo-tool',
  command: 'demo-tool',
  publicKeys: {
    'demo-2026': keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  },
};

const VERIFY = `
const { createPublicKey, verify } = require('node:crypto');
const { readFileSync } = require('node:fs');
const [, sums, signature, key, only] = process.argv;
const bytes = readFileSync(signature);
const parts = only === 'one' ? [bytes] : Array.from({ length: bytes.length / 64 }, (_, i) => bytes.subarray(i * 64, i * 64 + 64));
process.exit(parts.some((part) => verify(null, readFileSync(sums), createPublicKey(readFileSync(key)), part)) ? 0 : 1);
`;

function installer(defects: readonly InstallerDefect[]): string {
  const has = (defect: InstallerDefect) => defects.includes(defect);
  const unless = (defect: InstallerDefect, line: string) => (has(defect) ? ':' : line);
  return `#!/bin/bash
set -eu
VERSION='' PUBKEY='' FROM=''
while [ $# -gt 0 ]; do case "$1" in
  --version) VERSION="$2"; shift 2;; --pubkey) PUBKEY="$2"; shift 2;; --from) FROM="$2"; shift 2;;
  --no-install-bun|--json) shift;; *) echo "unknown $1" >&2; exit 2;;
esac; done
say() { ${has('no-reason') ? ':' : 'echo "$1" >&2'}; }
ROOT="$HOME/.local/share/demo-tool"; BIN="$HOME/.local/bin/demo-tool"
mkdir -p "$ROOT" "$HOME/.local/bin"
exec 9>"$ROOT/lock"
${has('mkdir-lock') ? `mkdir "$ROOT/lock.d" 2>/dev/null || { say 'another installation is running'; exit 2; }; trap 'rmdir "$ROOT/lock.d"' EXIT` : unless('no-lock', `bun -e 'const {dlopen}=require("bun:ffi");const l=dlopen(process.platform==="darwin"?"libSystem.B.dylib":"libc.so.6",{flock:{args:["int","int"],returns:"int"}});process.exit(l.symbols.flock(9,6)===0?0:1)' 9>&9 || { say 'another installation is running'; exit 2; }`)}
sleep 0.4
if [ -z "$FROM" ]; then
  FROM="$ROOT/download"; mkdir -p "$FROM"
  for FILE in SHA256SUMS SHA256SUMS.sig manifest.json demo-tool.sh; do
    STATUS="$(curl --silent --fail --retry 3 --write-out '%{http_code}' --output "$FROM/$FILE" "https://github.com/example/demo-tool/releases/download/v$VERSION/$FILE")" || STATUS=000
    case "$STATUS" in ${has('trusts-exit-code') ? '[1-9]*' : '2??'}) ;; *) say 'the release cannot be read'; exit 3 ;; esac
  done
fi
${unless(
  'no-signature-check',
  `bun -e "$(cat <<'JS'
${VERIFY}
JS
)" "$FROM/SHA256SUMS" "$FROM/SHA256SUMS.sig" "$PUBKEY" ${has('one-signature-only') ? 'one' : 'any'} 2>/dev/null || { say 'the signature does not match'; exit 3; }`,
)}
${unless('no-checksum-check', `( cd "$FROM" && { sha256sum -c SHA256SUMS || shasum -a 256 -c SHA256SUMS; } >/dev/null 2>&1 ) || { say 'a checksum does not match'; exit 3; }`)}
NEW="$(sed -n 's/^VERSION=//p' "$FROM/demo-tool.sh")"
grep -q '"channel": "proof"' "$FROM/manifest.json" || { say 'the manifest lost the field of the product'; exit 1; }
${unless('ignores-version', `[ "$NEW" = "$VERSION" ] || { say "the release is $NEW"; exit 3; }`)}
OLD=''
if [ -x "$BIN" ]; then OLD="$("$BIN" --version)"; fi
case "$OLD" in ''|[0-9]*) ;; *) ${has('takes-any-file') ? "OLD=''" : `say "$BIN is somebody's own"; exit 2`} ;; esac
if [ -n "$OLD" ] && [ "$OLD" != "$NEW" ] && [ "$(printf '%s\\n%s\\n' "$OLD" "$NEW" | sort -V | head -1)" = "$NEW" ]; then
  ${unless('downgrades', `say "$OLD is newer"; exit 2`)}
fi
if [ "$OLD" = "$NEW" ]; then ACTION=noop; elif [ -z "$OLD" ]; then ACTION=installed; else ACTION=updated; fi
if [ "$ACTION" != noop ]; then
  ${has('not-atomic') ? 'rm -f "$BIN"; sleep 0.4' : ':'}
  cp "$FROM/demo-tool.sh" "$BIN.$$"; chmod 755 "$BIN.$$"; mv "$BIN.$$" "$BIN"
fi
if [ -n "$OLD" ]; then FROM_VERSION="\\"$OLD\\""; else FROM_VERSION=null; fi
${unless('no-report', `printf '{"tool":"demo-tool","action":"%s","fromVersion":%s,"toVersion":"%s"}\\n' "$ACTION" "$FROM_VERSION" "$NEW"`)}
`;
}

/** The files of one release, not yet sealed. */
export async function writeDemoRelease(
  folder: string,
  version: string,
  defects: readonly InstallerDefect[] = [],
): Promise<string> {
  await mkdir(folder, { recursive: true });
  const tool = `#!/bin/bash
VERSION=${version}
${defects.includes('runtime-by-name') ? 'bun --version >/dev/null || exit 127' : ':'}
case "$1" in
  --version) echo "$VERSION";;
  status) printf '{"tool":"demo-tool","version":"%s","configured":false,"daemonState":"not-applicable","update":null}\\n' "$VERSION";;
esac
`;
  await writeFile(path.join(folder, 'demo-tool.sh'), tool);
  await writeFile(path.join(folder, 'install.sh'), installer(defects));
  await chmod(path.join(folder, 'install.sh'), 0o755);
  return folder;
}

export function demoDeclaration(version: string) {
  return {
    version,
    builtAt: '2026-01-01T00:00:00Z',
    requires: [],
    assets: [{ name: 'demo-tool.sh', platform: 'any', arch: 'any', kind: 'package' }],
  };
}
