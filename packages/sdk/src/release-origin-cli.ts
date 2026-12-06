#!/usr/bin/env -S bun --no-env-file

import { issueConsumerUpdateAuthority } from './consumer-update/issue-update-authority.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
} from './release-origin-identity.ts';
import {
  materializeReleaseOriginSource,
  materializeReleaseOriginSuite,
} from './release-origin-materialize.ts';
import {
  promoteReleaseOrigin,
  revokeReleaseOrigin,
  stageReleaseOrigin,
} from './release-origin-publish.ts';
import { readReleaseOrigin } from './release-origin-read.ts';

function options(args: readonly string[]): Map<string, string> {
  const parsed = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag?.startsWith('--') || !value || value.startsWith('--')) usage();
    if (parsed.has(flag)) usage();
    parsed.set(flag, value);
  }
  return parsed;
}

function required(parsed: ReadonlyMap<string, string>, flag: string): string {
  const value = parsed.get(flag);
  if (!value) usage();
  return value;
}

function allowOnly(
  parsed: ReadonlyMap<string, string>,
  allowed: readonly string[],
): void {
  for (const flag of parsed.keys()) if (!allowed.includes(flag)) usage();
}

function usage(): never {
  throw new Error(
    'Usage: stitchdevkit-origin <keygen|stage|promote|read|fetch-suite|fetch-source|revoke|update-admission> [exact options]',
  );
}

async function main(): Promise<void> {
  const command = Bun.argv[2];
  const parsed = options(Bun.argv.slice(3));
  if (command === 'update-admission') {
    allowOnly(parsed, [
      '--consumer-root',
      '--updater-root',
      '--quiescence-evidence',
      '--private-key',
      '--expires',
      '--output',
    ]);
    console.log(
      JSON.stringify(
        await issueConsumerUpdateAuthority({
          consumerRoot: required(parsed, '--consumer-root'),
          updaterRoot: required(parsed, '--updater-root'),
          evidencePath: required(parsed, '--quiescence-evidence'),
          privateKeyPath: required(parsed, '--private-key'),
          expiresAt: required(parsed, '--expires'),
          outputPath: required(parsed, '--output'),
        }),
      ),
    );
    return;
  }
  if (command === 'keygen') {
    allowOnly(parsed, ['--private-key', '--public-key']);
    console.log(
      JSON.stringify(
        await generateReleaseOriginIdentity({
          privateKeyPath: required(parsed, '--private-key'),
          publicKeyPath: required(parsed, '--public-key'),
        }),
      ),
    );
    return;
  }
  if (command === 'stage') {
    allowOnly(parsed, [
      '--origin',
      '--suite',
      '--source',
      '--private-key',
      '--producer',
      '--expires',
      '--retention',
    ]);
    const result = await stageReleaseOrigin({
      originRoot: required(parsed, '--origin'),
      suiteManifestPath: required(parsed, '--suite'),
      sourceArchivePath: required(parsed, '--source'),
      privateKeyPem: await readReleaseOriginPrivateKey(required(parsed, '--private-key')),
      producerId: required(parsed, '--producer'),
      expiresAt: required(parsed, '--expires'),
      retentionUntil: required(parsed, '--retention'),
    });
    console.log(
      JSON.stringify({
        status: 'staged',
        version: result.manifest.version,
        releaseDigest: result.manifest.releaseDigest,
        stagedManifestPath: result.stagedManifestPath,
      }),
    );
    return;
  }
  if (command === 'promote') {
    allowOnly(parsed, ['--origin', '--staged', '--trust-key']);
    const manifest = await promoteReleaseOrigin({
      originRoot: required(parsed, '--origin'),
      stagedManifestPath: required(parsed, '--staged'),
      publicKeyPem: await readReleaseOriginPublicKey(required(parsed, '--trust-key')),
    });
    console.log(
      JSON.stringify({
        status: 'promoted',
        version: manifest.version,
        releaseDigest: manifest.releaseDigest,
      }),
    );
    return;
  }
  if (command === 'read' || command === 'fetch-suite' || command === 'fetch-source') {
    allowOnly(parsed, [
      '--origin',
      '--trust-key',
      '--version',
      '--digest',
      '--destination',
    ]);
    const outcome = await readReleaseOrigin({
      originRoot: required(parsed, '--origin'),
      publicKeyPem: await readReleaseOriginPublicKey(required(parsed, '--trust-key')),
      ...(parsed.get('--version') ? { version: parsed.get('--version') } : {}),
      ...(parsed.get('--digest') ? { expectedSuiteDigest: parsed.get('--digest') } : {}),
    });
    if (command === 'read' || outcome.status !== 'ok') {
      console.log(JSON.stringify(outcome));
      if (outcome.status !== 'ok') process.exitCode = 1;
      return;
    }
    const destination = required(parsed, '--destination');
    const result =
      command === 'fetch-suite'
        ? await materializeReleaseOriginSuite({
            destination,
            manifest: outcome.manifest,
            objectPaths: outcome.objectPaths,
          })
        : await materializeReleaseOriginSource({
            destination,
            manifest: outcome.manifest,
            objectPaths: outcome.objectPaths,
          });
    console.log(JSON.stringify({ status: 'materialized', ...result }));
    return;
  }
  if (command === 'revoke') {
    allowOnly(parsed, [
      '--origin',
      '--version',
      '--release-digest',
      '--reason',
      '--private-key',
      '--producer',
    ]);
    const result = await revokeReleaseOrigin({
      originRoot: required(parsed, '--origin'),
      version: required(parsed, '--version'),
      releaseDigest: required(parsed, '--release-digest'),
      reason: required(parsed, '--reason'),
      privateKeyPem: await readReleaseOriginPrivateKey(required(parsed, '--private-key')),
      producerId: required(parsed, '--producer'),
    });
    console.log(JSON.stringify({ status: 'revoked', ...result }));
    return;
  }
  usage();
}

await main();
