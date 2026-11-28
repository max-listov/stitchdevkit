import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createTestOrigin, signedTestRecord } from './signed-origin.ts';

const tempRoot = temporaryRoots();

/** A signed consumer owning its receipt, gate declaration and local attestation. */
export async function accountabilityConsumer(checks?: string[], runtimeProbe?: string) {
  const workspaceRoot = await tempRoot('devkit-self-');
  const root = path.join(workspaceRoot, 'consumer');
  const vendor = path.join(root, '.devkit/archives');
  await mkdir(vendor, { recursive: true });
  const archive = 'stitchdevkit-1.2.3.tgz';
  await writeFile(path.join(vendor, archive), 'artifact-stitchdevkit');
  const origin = await createTestOrigin();
  await writeFile(path.join(root, '.gitignore'), '.devkit/archives/\n');
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ devDependencies: { stitchdevkit: `file:.devkit/archives/${archive}` } })}\n`,
  );
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      commands: checks ?? ['bun -e "console.log(\'verified\')"'],
      impact: { excludedPaths: ['docs/**'] },
      attestationPath: '.devkit/gates.json',
      ...(runtimeProbe === undefined ? {} : { runtimeProbe }),
    })}\n`,
  );
  const receiptPath = path.join(root, '.devkit/dependencies.json');
  await writeFile(
    receiptPath,
    `${JSON.stringify(
      {
        schemaVersion: 6,
        release: signedTestRecord(origin, {
          version: '1.2.3',
          archiveName: archive,
          archiveBytes: 'artifact-stitchdevkit',
        }),
        archive: `.devkit/archives/${archive}`,
        packageFiles: ['package.json'],
      },
      null,
      2,
    )}\n`,
  );
  await requireProcess(['git', 'init', '-b', 'main'], root);
  await requireProcess(['git', 'config', 'user.email', 't@example.invalid'], root);
  await requireProcess(['git', 'config', 'user.name', 'T'], root);
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-m', 'fixture'], root);
  return {
    workspaceRoot,
    root,
    receiptPath,
    publicKeyPem: origin.publicKeyPem,
    attestationPath: path.join(root, '.devkit/gates.json'),
    declarationPath: path.join(root, '.devkit/gate.json'),
  };
}
