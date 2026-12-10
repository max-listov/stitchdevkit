import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';
import { acceptLauncher } from '../../src/artifact/launcher-guardian.ts';
import { defineReleaseDeployConfig } from '../../src/contract/deploy-config.ts';
import { retainRuntimeProgram } from '../../src/runtime/artifact.ts';
import { portableProject } from './portable-project.ts';

/**
 * An artifact that retains the guardian compiled into `compiledRoot` (`addLauncherGuardian`), with a
 * launcher of `sha` accepted in it: what the producer reads of a release before its engine is
 * admitted. The directories are the caller's, from its own temporary roots.
 */
export async function acceptedLauncher(
  tempRoot: TemporaryRoot,
  compiledRoot: string,
  sha: string,
) {
  const artifact = await tempRoot('launcher-evidence-');
  const runtime = await tempRoot('launcher-runtime-');
  await retainRuntimeProgram({
    source: compiledRoot,
    root: artifact,
    entry: 'release-launcher-guardian.js',
    retainedEntry: 'release-launcher-guardian.js',
  });
  await writeFile(
    path.join(artifact, 'release-launcher-context.json'),
    JSON.stringify({
      schema: 'release-launcher-context/v1',
      runtimeRoot: runtime,
      lockWaitSeconds: 1,
    }),
  );
  await writeFile(path.join(artifact, 'release-sha'), sha);
  const id = randomUUID();
  const root = await acceptLauncher(artifact, id, sha);
  const config = defineReleaseDeployConfig({
    project: {
      ...portableProject,
      runtimeRoot: runtime,
      lockWaitSeconds: 1,
      /* The deployment its node is asked about, by the identity the node holds it under. */
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    },
    projectRoot: runtime,
    artifactRoot: artifact,
    runnerEntrypoint: path.join(runtime, 'runner.ts'),
  });
  return { artifact, runtime, id, root, config };
}
