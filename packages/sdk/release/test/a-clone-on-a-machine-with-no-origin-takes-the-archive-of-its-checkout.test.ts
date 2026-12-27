import { describe, expect, test } from 'bun:test';
import { appendFile, cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../../src/consumer-update/owner-protocol.ts';
import { applyPlanUnderTest } from '../../test/fixtures/apply-plan.ts';
import { createSuiteFixture } from '../../test/fixtures/suite-fixture.ts';
import { runLocalReleaseCheck } from '../src/runner/local-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();
const RECEIPT = '.devkit/dependencies.json';
const ARCHIVE = `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`;

/**
 * A project whose receipt is committed and whose archive lies in the checkout outside git, on a
 * machine that holds no origin profile: a hosted machine after the step that downloads the
 * archive. Its one gate passes only where the candidate holds the archive. The machine is a root
 * of this file's own, because the run's node root is shared and another file's profile there
 * made this one read a foreign origin.
 */
async function hostedProject() {
  const suite = await createSuiteFixture(tempRoot);
  await applyPlanUnderTest(await createConsumerInstallPlan(suite));
  const fixture = await createLoopbackDeployFixture();
  const root = fixture.projectRoot;
  await mkdir(path.join(root, path.dirname(ARCHIVE)), { recursive: true });
  for (const file of [RECEIPT, ARCHIVE])
    await cp(path.join(suite.consumerRoot, file), path.join(root, file));
  await appendFile(path.join(root, '.gitignore'), '\n.devkit/archives/\n');
  await requireProcess(['git', 'add', RECEIPT, '.gitignore'], root);
  await requireProcess(
    [
      'git',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=T',
      'commit',
      '-qm',
      'adopted',
    ],
    root,
  );
  const project = boundReleaseProject({
    ...fixture.config.project,
    componentCommands: {
      builds: fixture.config.project.componentCommands?.builds ?? {},
      gates: {
        'archive-in-candidate': {
          executable: 'bun',
          args: [
            '-e',
            `process.exit((await Bun.file(${JSON.stringify(ARCHIVE)}).exists()) ? 0 : 23)`,
          ],
          phase: 'validate',
          dependsOn: [],
        },
      },
    },
  });
  return {
    root,
    project,
    profileInput: { targetRoot: await tempRoot('no-origin-machine-') },
  };
}

describe('a local check on a machine with no origin', () => {
  test('passes with the archive its checkout was given', async () => {
    const { root, project, profileInput } = await hostedProject();
    const result = await runLocalReleaseCheck({
      project,
      projectRoot: root,
      profileInput,
    });
    expect(result).toMatchObject({ kind: 'local-check', untrackedFiles: 0 });
  });

  test('says the archive is missing where the checkout was given none', async () => {
    const { root, project, profileInput } = await hostedProject();
    await rm(path.join(root, ARCHIVE));
    await expect(
      runLocalReleaseCheck({ project, projectRoot: root, profileInput }),
    ).rejects.toThrow('devkit-archive-unavailable: this machine has no origin');
  });
});
