import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildSignedReleaseFixture,
  INSTALL_SCRIPT,
} from './fixtures/install-script-fixture.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('install.sh takes a release signed by one key or by two, and refuses every other signature file', async () => {
  const root = await tempRoot('install-two-signatures-');
  const release = await buildSignedReleaseFixture(root, 'two');
  const sums = await readFile(path.join(release.releaseDir, 'SHA256SUMS'));
  const signatureFile = path.join(release.releaseDir, 'SHA256SUMS.sig');
  const own = await readFile(signatureFile);
  const other = sign(null, sums, generateKeyPairSync('ed25519').privateKey);
  const install = async (name: string, signature: Uint8Array) => {
    await writeFile(signatureFile, signature);
    const prefix = path.join(root, name);
    const run = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--from',
        release.releaseDir,
        '--pubkey',
        release.pubKeyPath,
        '--prefix',
        prefix,
        '--no-install-deps',
        '--json',
      ],
      root,
    );
    const placed = await Bun.file(path.join(prefix, 'package/package.json')).exists();
    return { code: run.exitCode, stderr: run.stderr, placed };
  };
  const accepted: Record<string, Uint8Array> = {
    one: own,
    'own-first': Buffer.concat([own, other]),
    'own-second': Buffer.concat([other, own]),
  };
  for (const [name, signature] of Object.entries(accepted))
    expect(await install(name, signature)).toMatchObject({ code: 0, placed: true });
  const refused: Record<string, { signature: Uint8Array; reason: string }> = {
    foreign: { signature: other, reason: 'signature verification failed' },
    'both-foreign': {
      signature: Buffer.concat([other, other]),
      reason: 'signature verification failed',
    },
    tail: { signature: Buffer.concat([own, Buffer.alloc(1)]), reason: 'is 65 bytes' },
    three: { signature: Buffer.concat([own, own, own]), reason: 'is 192 bytes' },
    empty: { signature: Buffer.alloc(0), reason: 'is 0 bytes' },
  };
  for (const [name, { signature, reason }] of Object.entries(refused)) {
    const answer = await install(name, signature);
    expect(answer).toMatchObject({ code: 3, placed: false });
    expect(answer.stderr).toContain(reason);
  }
});
