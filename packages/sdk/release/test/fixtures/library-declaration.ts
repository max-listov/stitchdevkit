import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type {
  LibraryReleaseDeclaration,
  VerifyAssets,
} from '../../src/library/contract.ts';

/*
 * A library of two tags for the publication primitive's tests: `v<version>` carries the library and
 * its client at a version of its own, `tools-v<version>` its tools. Neutral names, real Ed25519 keys.
 */
const tempRoot = temporaryRoots();

/** An Ed25519 key pair, as a release signing key is made. */
function keyPair() {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: String(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })),
    publicKeyPem: String(pair.publicKey.export({ type: 'spki', format: 'pem' })),
  };
}
export const pinned = keyPair();
export const foreign = keyPair();

/** `SHA256SUMS.sig` checked under one pinned public key, as a library's own check is. */
export const verifyUnder =
  (publicKeyPem: string): VerifyAssets =>
  async (directory) => {
    const sums = await readFile(path.join(directory, 'SHA256SUMS'));
    const signature = await readFile(path.join(directory, 'SHA256SUMS.sig'));
    if (!verify(null, sums, createPublicKey(publicKeyPem), signature))
      throw new Error(
        'assets-signature-foreign: SHA256SUMS.sig does not verify under the pinned key',
      );
  };

export const fresh = async () => ({ status: 'fresh' });
export const stale = async () => ({ status: 'stale', reason: '1 file modified' });
export const REPOSITORY = 'owner/example-lib';
export const VERSION = '1.2.0';

/** Two tags: the library with its client at a version of its own, and its tools. */
export function declaration(
  input: { receipt?: typeof fresh; verify?: VerifyAssets } = {},
): LibraryReleaseDeclaration {
  return {
    journal: { projectId: 'example-lib', registry: 'npm', packageName: 'example-lib' },
    forge: { repository: REPOSITORY },
    stageEntry: 'scripts/release/stage.ts',
    tags: [
      {
        prefix: 'v',
        packages: [
          { name: 'example-lib' },
          { name: '@example/client', manifest: 'packages/client/package.json' },
        ],
        latest: true,
      },
      {
        prefix: 'tools-v',
        packages: [{ name: 'example-tools', manifest: 'packages/tools/package.json' }],
        latest: false,
      },
    ],
    tagMessage: (tag) => `example ${tag.name}`,
    proofs: [
      { kind: 'workflow-run', workflow: 'ci.yml', start: 'ci', settle: 'evidence' },
      {
        kind: 'node-receipt',
        stage: 'gate',
        command: ['bun', 'run', 'check'],
        receipt: input.receipt ?? fresh,
      },
    ],
    assets: {
      builtOn: 'node',
      stage: 'assemble',
      signer: {
        kind: 'node-key',
        keyId: 'example-2026',
        privateKey: async () => '/keys/x.pem',
      },
      build: async () => {},
      directory: (tag) => `dist/${tag}`,
      notes: async ({ tag }) => `notes of ${tag}`,
      verify: input.verify ?? verifyUnder(pinned.publicKeyPem),
    },
    githubRelease: { order: 'draft-first', openedBy: 'stage' },
    npm: { kind: 'dispatch', workflow: 'publish.yml', inputs: ({ tag }) => ({ tag }) },
    after: [{ name: 'rollout', run: async () => {} }],
  };
}

export const ARCHIVES = [
  'example-lib-1.2.0.tgz',
  'example-client-0.9.0.tgz',
  'example-tools-0.4.0.tgz',
];

/** The manifests of the packages with versions of their own. */
export async function manifests(root: string): Promise<void> {
  const versions: [string, string][] = [
    ['client', '0.9.0'],
    ['tools', '0.4.0'],
  ];
  for (const [name, version] of versions) {
    await mkdir(path.join(root, 'packages', name), { recursive: true });
    await writeFile(
      path.join(root, 'packages', name, 'package.json'),
      JSON.stringify({ version }),
    );
  }
}

export const checkout = async () => {
  const root = await tempRoot('library-checkout-');
  await manifests(root);
  return root;
};
