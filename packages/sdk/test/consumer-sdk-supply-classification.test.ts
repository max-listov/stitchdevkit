import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { writeSupplyPackage } from '../../../test/fixtures/supply-package.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { loadSelf } from '../src/accountability/inspect.ts';
import { inspectConsumerSdkDependencies } from '../src/consumer-sdk-dependencies.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

const roots = temporaryRoots();

/** A consumer whose receipt names one SDK archive whose manifest is `manifest`, or a current-supply package. */
async function consumerWith(
  version: string,
  manifest: Record<string, unknown> | 'current',
) {
  const root = await roots('sdk-supply-classification-');
  await mkdir(path.join(root, '.devkit'));
  const pack = path.join(root, 'vendor/package');
  if (manifest === 'current') await writeSupplyPackage({ directory: pack, version });
  else {
    await mkdir(pack, { recursive: true });
    await writeFile(
      path.join(pack, 'package.json'),
      JSON.stringify({ name: 'stitchdevkit', version, ...manifest }),
    );
  }
  await requireProcess(['tar', '-czf', 'sdk.tgz', '-C', 'vendor', 'package'], root);
  const archive = path.join(root, 'sdk.tgz');
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun --version'] }),
  );
  const origin = await createTestOrigin();
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ devDependencies: { stitchdevkit: 'file:sdk.tgz' } }),
  );
  await writeFile(
    path.join(root, '.devkit/dependencies.json'),
    JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version,
        archiveName: 'sdk.tgz',
        archiveBytes: await Bun.file(archive).bytes(),
      }),
      archive: 'sdk.tgz',
      packageFiles: ['package.json'],
    }),
  );
  return loadSelf(root, { publicKeyPem: origin.publicKeyPem });
}

test('an archive that does not declare the current supply is refused with the reason', async () => {
  for (const manifest of [{}, { bundledDependencies: ['stitchkit'] }])
    expect(
      await inspectConsumerSdkDependencies(await consumerWith('0.224.0', manifest)),
    ).toMatchObject({
      status: 'failed',
      blocking: true,
      detail: expect.stringContaining('devkit-package-supply-unclassified'),
    });
});

test('a canary version is judged as the current supply and is never the migration input', async () => {
  for (const version of ['0.1.0', '0.2.3']) {
    const result = await inspectConsumerSdkDependencies(
      await consumerWith(version, 'current'),
    );
    // It proceeds to the installation checks, which the fixture has not made: the refusal is theirs.
    expect(result.status).toBe('failed');
    expect(result.blocking).toBe(true);
    expect(result.detail).not.toContain('unclassified');
    expect(result.detail).not.toContain('three-package layout');
  }
});
