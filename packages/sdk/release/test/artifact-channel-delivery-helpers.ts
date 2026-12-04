import { generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type CliBuildManifest, type CliTrustRoot, signCliManifest } from 'stitchkit/cli';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';

export const GZIP_PAYLOAD = new Uint8Array([
  0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

export function createSigningPair(): {
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly trust: CliTrustRoot;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'test-ed25519-key';
  return {
    keyId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    trust: {
      keys: {
        [keyId]: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    },
  };
}

export function createSignedManifest(
  origin: string,
  version: string,
  commit: string,
  signing: ReturnType<typeof createSigningPair>,
  overrides?: Partial<CliBuildManifest>,
): CliBuildManifest {
  const base: CliBuildManifest = {
    name: 'example-cli',
    version,
    commit,
    builtAt: '2026-12-03T00:00:00.000Z',
    assets: [
      {
        platform: 'linux',
        arch: 'x64',
        url: `${origin}/cli/channels/stable/example-cli-linux-x64.gz`,
        compression: 'gzip',
        size: GZIP_PAYLOAD.byteLength,
        sha256: '1'.repeat(64),
      },
    ],
    ...overrides,
  };
  return {
    ...base,
    signature: signCliManifest(base, {
      keyId: signing.keyId,
      privateKey: signing.privateKeyPem,
    }),
  };
}

export async function createBareRepoFixture(root: string): Promise<{
  readonly bareRepo: string;
  readonly shaV1: string;
  readonly shaV2: string;
}> {
  const work = path.join(root, 'work');
  const bareRepo = path.join(root, 'repo.git');
  await mkdir(work, { recursive: true });
  await requireProcess(['git', 'init', '-q', '--bare', bareRepo], root);
  await requireProcess(['git', 'init', '-q', '-b', 'main'], work);
  await requireProcess(['git', 'config', 'user.email', 'ci@example.com'], work);
  await requireProcess(['git', 'config', 'user.name', 'CI'], work);
  await writeFile(path.join(work, '.gitignore'), '.devkit/archives/\n');
  await writeFile(path.join(work, 'version.txt'), '1.0.0\n');
  await requireProcess(['git', 'add', '.'], work);
  await requireProcess(['git', 'commit', '-q', '-m', 'v1'], work);
  const shaV1 = (await requireProcess(['git', 'rev-parse', 'HEAD'], work)).trim();

  await writeFile(path.join(work, 'version.txt'), '1.1.0\n');
  await requireProcess(['git', 'add', 'version.txt'], work);
  await requireProcess(['git', 'commit', '-q', '-m', 'v2'], work);
  const shaV2 = (await requireProcess(['git', 'rev-parse', 'HEAD'], work)).trim();

  await requireProcess(['git', 'remote', 'add', 'origin', bareRepo], work);
  await requireProcess(['git', 'push', '-q', 'origin', 'main'], work);
  return { bareRepo, shaV1, shaV2 };
}

export async function createSingleCommitRepoFixture(repo: string): Promise<string> {
  await mkdir(repo, { recursive: true });
  await requireProcess(['git', 'init', '-q', '-b', 'main'], repo);
  await requireProcess(['git', 'config', 'user.email', 'ci@example.com'], repo);
  await requireProcess(['git', 'config', 'user.name', 'CI'], repo);
  await writeFile(path.join(repo, 'README.md'), 'init\n');
  await requireProcess(['git', 'add', '.'], repo);
  await requireProcess(['git', 'commit', '-q', '-m', 'init'], repo);
  return (await requireProcess(['git', 'rev-parse', 'HEAD'], repo)).trim();
}
