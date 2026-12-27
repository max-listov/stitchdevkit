import path from 'node:path';
import { requireExitZero, runFiniteCommand } from '../packages/sdk/src/command.ts';
import {
  readReleaseOriginPrivateKey,
  releaseOriginPublicKey,
} from '../packages/sdk/src/release-origin-identity.ts';
import {
  promoteReleaseOrigin,
  stageReleaseOrigin,
} from '../packages/sdk/src/release-origin-publish.ts';
import { acquireRunScratch } from '../packages/sdk/src/run-scratch.ts';
import { packRelease } from './pack-release.ts';

function usage(): never {
  throw new Error(
    'Usage: bun run origin:publish <origin-root> --private-key <pem> --producer <id> --tag vX.Y.Z --expires <ISO> --retention <ISO>',
  );
}

const args = Bun.argv.slice(2);
const originRoot = args[0];
if (!originRoot || originRoot.startsWith('--')) usage();
const parsed = new Map<string, string>();
for (let index = 1; index < args.length; index += 2) {
  const flag = args[index];
  const value = args[index + 1];
  if (!flag?.startsWith('--') || !value || value.startsWith('--')) usage();
  if (parsed.has(flag)) usage();
  parsed.set(flag, value);
}
for (const flag of parsed.keys()) {
  if (
    !['--private-key', '--producer', '--tag', '--expires', '--retention'].includes(flag)
  ) {
    usage();
  }
}
const required = (flag: string): string => {
  const value = parsed.get(flag);
  if (!value) usage();
  return value;
};

const root = path.resolve(import.meta.dir, '..');
const scratch = await acquireRunScratch({ prefix: 'devkit-origin-publish' });
const temporary = scratch.root;
try {
  const suiteRoot = path.join(temporary, 'suite');
  const tag = required('--tag');
  const packed = await packRelease({
    root,
    outputRoot: suiteRoot,
    expectedTag: tag,
    libraryCacheRoot: null,
  });
  const sourceArchivePath = path.join(
    temporary,
    `stitchdevkit-source-${packed.version}.tar.gz`,
  );
  requireExitZero(
    await runFiniteCommand({
      argv: ['git', 'archive', '--format=tar.gz', `--output=${sourceArchivePath}`, tag],
      cwd: root,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 * 1024 } },
      timeoutMs: 120_000,
    }),
    `git archive ${tag}`,
  );
  const privateKeyPem = await readReleaseOriginPrivateKey(required('--private-key'));
  const staged = await stageReleaseOrigin({
    originRoot: path.resolve(originRoot),
    suiteManifestPath: packed.manifestPath,
    sourceArchivePath,
    privateKeyPem,
    producerId: required('--producer'),
    expiresAt: required('--expires'),
    retentionUntil: required('--retention'),
  });
  const manifest = await promoteReleaseOrigin({
    originRoot: path.resolve(originRoot),
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: releaseOriginPublicKey(privateKeyPem),
  });
  console.log(
    JSON.stringify(
      {
        originPromotion: {
          version: manifest.version,
          sourceSha: manifest.sourceSha,
          suiteDigest: manifest.suiteDigest,
          releaseDigest: manifest.releaseDigest,
          producerKeyId: manifest.producer.keyId,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await scratch.release();
}
