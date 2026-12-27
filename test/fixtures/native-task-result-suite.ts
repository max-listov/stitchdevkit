import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import { createSuiteManifest } from '../../packages/sdk/src/suite.ts';
import { requireProcess } from './run-process.ts';
import { writeSupplyPackage } from './supply-package.ts';

/** A task-result protocol fixture is a current-supply package that exposes its actual test API. */
export async function writeNativeTaskResultSuite(
  root: string,
  destination: string,
  version: string,
  sourceSha: string,
) {
  await mkdir(destination, { recursive: true });
  const name = 'stitchdevkit';
  const source = path.join(root, 'dist');
  await writeSupplyPackage({
    directory: source,
    version,
    files: { 'index.js': 'export const accepts = (value) => value.length <= 5;\n' },
    updater: '#!/usr/bin/env bun\nconsole.log("task-result protocol fixture");\n',
  });
  await requireProcess(
    [
      'bun',
      'pm',
      'pack',
      '--destination',
      destination,
      '--ignore-scripts',
      '--gzip-level',
      '6',
      '--quiet',
    ],
    source,
  );
  const archive = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
  const artifactManifest = `${archive}.manifest.json`;
  const sha256 = await fileSha256(path.join(destination, archive));
  await writeFile(
    path.join(destination, artifactManifest),
    JSON.stringify({ name, version, sourceSha, archive, sha256 }),
  );
  const packed: Parameters<typeof createSuiteManifest>[0]['packages'][number] = {
    name,
    version,
    archive,
    manifest: artifactManifest,
    sha256,
    manifestSha256: await fileSha256(path.join(destination, artifactManifest)),
  };
  const manifest = createSuiteManifest({ version, sourceSha, packages: [packed] });
  const manifestPath = path.join(destination, `stitchdevkit-${version}.manifest.json`);
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { manifestPath, manifest };
}
