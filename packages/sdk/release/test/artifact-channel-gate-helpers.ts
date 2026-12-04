import { generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type CliBuildManifest, type CliTrustRoot, signCliManifest } from 'stitchkit/cli';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import {
  defineReleaseArtifactChannel,
  type ReleaseArtifactChannel,
} from '../src/artifact-channel/contract.ts';

export const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';

export const TEST_KEYS = (() => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'gate-test-key';
  return {
    keyId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    trust: {
      keys: {
        [keyId]: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    } satisfies CliTrustRoot,
  };
})();

export function sampleManifest(overrides?: Partial<CliBuildManifest>): CliBuildManifest {
  const base: CliBuildManifest = {
    name: 'example-cli',
    version: '1.2.0',
    commit: SHA_A,
    builtAt: '2026-12-03T00:00:00.000Z',
    assets: [
      {
        platform: 'darwin',
        arch: 'arm64',
        url: 'https://api.example.com/cli/channels/stable/example-cli-darwin-arm64.gz',
        compression: 'gzip',
        size: 1024,
        sha256: '0'.repeat(64),
      },
    ],
    ...overrides,
  };
  if (overrides && 'signature' in overrides) {
    return base;
  }
  return {
    ...base,
    signature: signCliManifest(base, {
      keyId: TEST_KEYS.keyId,
      privateKey: TEST_KEYS.privateKeyPem,
    }),
  };
}

export function makeChannel(
  overrides?: Partial<ReleaseArtifactChannel>,
): ReleaseArtifactChannel {
  return defineReleaseArtifactChannel({
    id: 'cli',
    artifactName: 'example-cli',
    label: 'CLI',
    manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
    readDeployedCommit: async () => SHA_A,
    versionAt: async () => '1.2.0',
    manualRecovery: 'bun run cli:publish',
    ...overrides,
  });
}

export async function initGitRepo(root: string): Promise<string> {
  await requireProcess(['git', 'init', '-q', '-b', 'main'], root);
  await requireProcess(['git', 'config', 'user.email', 'ci@example.com'], root);
  await requireProcess(['git', 'config', 'user.name', 'CI'], root);
  await mkdir(path.join(root, 'packages/cli'), { recursive: true });
  await mkdir(path.join(root, 'packages/other'), { recursive: true });
  await writeFile(path.join(root, '.gitignore'), 'packages/cli/*.ignored\n');
  await writeFile(path.join(root, 'packages/cli/index.ts'), 'export const v = 1;\n');
  await writeFile(path.join(root, 'packages/other/readme.txt'), 'hello\n');
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-q', '-m', 'initial'], root);
  const head = await requireProcess(['git', 'rev-parse', 'HEAD'], root);
  return head.trim();
}
