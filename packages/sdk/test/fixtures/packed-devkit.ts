import path from 'node:path';
import { packSdkArtifact } from '../../../../test/fixtures/pack-sdk-artifact.ts';

/** Run the author packer outside the test worker and its coverage reader. */
export async function packDevkitArtifact(
  outputRoot: string,
  mode: 'prepared' | 'repacked' | 'fresh' = 'prepared',
) {
  const packageRoot = path.resolve(import.meta.dir, '../..');
  return packSdkArtifact(packageRoot, outputRoot, mode);
}
