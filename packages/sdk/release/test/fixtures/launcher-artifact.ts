import { createHash } from 'node:crypto';
import { appendFile, chmod, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { writeArtifactChecksums } from '../../src/artifact/checksums.ts';
import { RUNTIME_OUTPUTS, runtimeArtifactFiles } from '../../src/runtime/artifact.ts';

/** Compile outside covered workers; the guardian must not import the fixture runner. */
export async function addLauncherGuardian(
  root: string,
  runtimeRoot: string,
  observation?: unknown,
): Promise<void> {
  const { exitCode, stderr } = await runProcess(
    [
      process.execPath,
      path.resolve(import.meta.dir, '../../src/runtime/artifact-cli.ts'),
      path.resolve(import.meta.dir, '../../src/artifact/launcher-guardian.ts'),
      root,
      'release-launcher-guardian.js',
    ],
    process.cwd(),
  );
  if (exitCode !== 0) throw new Error(stderr);
  await writeFile(
    path.join(root, 'release-launcher-context.json'),
    JSON.stringify({
      schema: 'release-launcher-context/v1',
      runtimeRoot,
      lockWaitSeconds: 1,
      ...(observation === undefined ? {} : { observation }),
    }),
  );
}

export async function writeLauncherArtifact(
  root: string,
  runtimeRoot: string,
  sha: string,
  runner: string,
  observation?: unknown,
  plan = '{}',
): Promise<void> {
  await addLauncherGuardian(root, runtimeRoot, observation);
  await copyFile(
    path.resolve(import.meta.dir, '../../src/artifact/release-launcher.sh'),
    path.join(root, 'release-launcher.sh'),
  );
  await chmod(path.join(root, 'release-launcher.sh'), 0o755);
  await writeFile(path.join(root, 'release-runner.js'), runner);
  await appendFile(
    path.join(root, RUNTIME_OUTPUTS),
    `release-runner.js\t${createHash('sha256').update(runner).digest('hex')}\trelease-runner.js\n`,
  );
  await writeFile(path.join(root, 'release-sha'), `${sha}\n`);
  await writeFile(path.join(root, 'release-plan.json'), plan);
  await writeFile(path.join(root, 'source.bundle'), 'fixture-source');
  await writeArtifactChecksums(root, [
    ...(await runtimeArtifactFiles(root)),
    'release-launcher-context.json',
    'release-launcher.sh',
    'release-sha',
    'release-plan.json',
    'source.bundle',
  ]);
}
