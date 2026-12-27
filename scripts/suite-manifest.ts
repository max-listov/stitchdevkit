import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assertSuiteManifestIntact,
  createSuiteManifest,
  type DevKitSuiteManifest,
  readSuiteManifest,
} from '../packages/sdk/src/suite.ts';

export { assertSuiteManifestIntact, createSuiteManifest, readSuiteManifest };

export async function writeSuiteManifest(
  outputRoot: string,
  manifest: DevKitSuiteManifest,
): Promise<string> {
  const file = path.join(outputRoot, `stitchdevkit-${manifest.version}.manifest.json`);
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return file;
}
