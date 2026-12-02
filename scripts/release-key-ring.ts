#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  ReleaseKeyRingSchema,
  signReleaseKeyRing,
  verifySignedReleaseKeyRing,
} from '../packages/sdk/release/src/node/update/release-key-ring.ts';
import { OffsetInstantSchema } from '../packages/sdk/src/wire-primitives.ts';

function usage(): string {
  return [
    'Usage:',
    '  bun scripts/release-key-ring.ts sign --ring <input.json> --root-key <root-private.pem> --out-dir <dir>',
    '  bun scripts/release-key-ring.ts verify --dir <dir> --root-pubkey <root-public.pem> --repo <owner/name> [--now <iso>]',
  ].join('\n');
}

function readOption(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

function parseNowOption(
  args: readonly string[],
): { ok: true; now?: Date } | { ok: false; message: string } {
  const index = args.indexOf('--now');
  if (index === -1) return { ok: true };
  const raw = args[index + 1];
  if (!raw || raw.startsWith('--')) {
    return {
      ok: false,
      message: 'release-key-ring-invalid-now: --now requires an ISO-8601 timestamp',
    };
  }
  const parsed = OffsetInstantSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      message: `release-key-ring-invalid-now: invalid --now timestamp "${raw}"`,
    };
  }
  const date = new Date(parsed.data);
  if (Number.isNaN(date.getTime())) {
    return {
      ok: false,
      message: `release-key-ring-invalid-now: invalid --now timestamp "${raw}"`,
    };
  }
  return { ok: true, now: date };
}

/** Run the offline release key-ring CLI (`sign` / `verify`) and return a process exit code. */
export async function runReleaseKeyRingCli(
  args: readonly string[],
  io: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => console.log(line));
  const err = io.stderr ?? ((line: string) => console.error(line));
  const [command, ...rest] = args;
  if (command === 'sign') {
    const ringInput = readOption(rest, '--ring');
    const rootKeyPath = readOption(rest, '--root-key');
    const outDir = readOption(rest, '--out-dir');
    if (!ringInput || !rootKeyPath || !outDir) {
      err(usage());
      return 2;
    }
    const ring = ReleaseKeyRingSchema.parse(
      JSON.parse(await readFile(path.resolve(ringInput), 'utf8')),
    );
    const rootPrivateKeyPem = await readFile(path.resolve(rootKeyPath), 'utf8');
    const signed = signReleaseKeyRing({ ring, rootPrivateKeyPem });
    const targetDir = path.resolve(outDir);
    await writeFileAtomic(path.join(targetDir, RELEASE_KEYS_FILE), signed.ringText, {
      mode: 0o644,
    });
    await writeFileAtomic(
      path.join(targetDir, RELEASE_KEYS_SIG_FILE),
      signed.signatureBytes,
      { mode: 0o644 },
    );
    out(
      `✓ signed ${RELEASE_KEYS_FILE} v${ring.version} (${ring.keys.length} key(s)) in ${targetDir}`,
    );
    return 0;
  }
  if (command === 'verify') {
    const dir = readOption(rest, '--dir');
    const rootPubPath = readOption(rest, '--root-pubkey');
    const repository = readOption(rest, '--repo');
    if (!dir || !rootPubPath || !repository) {
      err(usage());
      return 2;
    }
    const parsedNow = parseNowOption(rest);
    if (!parsedNow.ok) {
      err(parsedNow.message);
      return 2;
    }
    const targetDir = path.resolve(dir);
    const [ringBytes, signatureBytes, rootPublicKeyPem] = await Promise.all([
      readFile(path.join(targetDir, RELEASE_KEYS_FILE)),
      readFile(path.join(targetDir, RELEASE_KEYS_SIG_FILE)),
      readFile(path.resolve(rootPubPath), 'utf8'),
    ]);
    const verified = verifySignedReleaseKeyRing({
      ringBytes: new Uint8Array(ringBytes),
      signatureBytes: new Uint8Array(signatureBytes),
      rootPublicKeyPem,
      repository,
      ...(parsedNow.now !== undefined ? { now: parsedNow.now } : {}),
    });
    out(
      JSON.stringify(
        {
          status: 'verified',
          version: verified.ring.version,
          repository: verified.ring.repository,
          ringSha256: verified.ringSha256,
          rootKeyFingerprint: verified.rootKeyFingerprint,
          activeKeys: verified.ring.keys
            .filter(
              (entry) =>
                entry.status === 'active' &&
                !verified.ring.revokedKeyIds.includes(entry.keyId),
            )
            .map((entry) => entry.keyId),
        },
        null,
        2,
      ),
    );
    return 0;
  }
  err(usage());
  return 2;
}

if (import.meta.main) {
  process.exit(await runReleaseKeyRingCli(Bun.argv.slice(2)));
}
