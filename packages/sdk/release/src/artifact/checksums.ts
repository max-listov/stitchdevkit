import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../../../src/file-sha256.ts';

export async function writeArtifactChecksums(
  artifactRoot: string,
  names: string[],
): Promise<void> {
  const lines = await Promise.all(
    names.map(
      async (name) => `${await fileSha256(path.join(artifactRoot, name))}  ${name}`,
    ),
  );
  await writeFile(path.join(artifactRoot, 'checksums.sha256'), `${lines.join('\n')}\n`);
}
