import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runProcessSync,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runLocalReleaseCheck } from '../src/runner/local-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

test('a clean review index stays byte-identical while the candidate contains dirty and untracked files', async () => {
  const fixture = await createLoopbackDeployFixture();
  const index = path.join(fixture.projectRoot, '.git/index');
  const before = await readFile(index);
  await writeFile(
    path.join(fixture.projectRoot, 'scripts/build.ts'),
    'console.log("candidate-dirty")\n',
  );
  await writeFile(path.join(fixture.projectRoot, 'new.txt'), 'candidate-untracked\n');
  const result = await runLocalReleaseCheck({
    projectRoot: fixture.projectRoot,
    project: boundReleaseProject({
      ...fixture.config.project,
      componentCommands: {
        builds: {},
        gates: {
          candidate: {
            phase: 'validate',
            dependsOn: [],
            executable: 'bun',
            args: [
              '-e',
              `if (!(await Bun.file('scripts/build.ts').text()).includes('candidate-dirty') || await Bun.file('new.txt').text() !== 'candidate-untracked\\n') process.exit(31)`,
            ],
          },
        },
      },
    }),
  });
  expect(result).toMatchObject({
    trackedChanges: 1,
    untrackedFiles: 1,
    reviewBufferChangedDuringCheck: false,
  });
  expect(await readFile(index)).toEqual(before);
});

/*
 * The owner reviews and accepts changes while a check runs, and that is what stages a path. The
 * check proves a snapshot of the working tree taken into an index of its own, so a staged path
 * cannot make the verdict wrong: the check stays green and says what happened, and a failing gate
 * fails for its own reason only.
 */
for (const exit of [0, 23]) {
  test(`a review-index change during the check is reported and retained on gate exit ${exit}`, async () => {
    const fixture = await createLoopbackDeployFixture();
    const index = path.join(fixture.projectRoot, '.git/index');
    const before = await readFile(index);
    await writeFile(path.join(fixture.projectRoot, 'new.txt'), 'operator change\n');
    const project = boundReleaseProject({
      ...fixture.config.project,
      componentCommands: {
        builds: {},
        gates: {
          concurrent: {
            phase: 'validate',
            dependsOn: [],
            executable: 'bun',
            args: [
              '-e',
              `const p=Bun.spawn(['git','add','new.txt'],{cwd:${JSON.stringify(fixture.projectRoot)},env:{...Bun.env,GIT_INDEX_FILE:${JSON.stringify(index)}}}); if(await p.exited) process.exit(32); process.exit(${exit});`,
            ],
          },
        },
      },
    });
    const outcome = await runLocalReleaseCheck({
      project,
      projectRoot: fixture.projectRoot,
    }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
    if (exit === 0) {
      expect(outcome).toMatchObject({ result: { reviewBufferChangedDuringCheck: true } });
    } else {
      /* A failing gate fails as itself; the index is not what it reports. */
      expect(outcome).toMatchObject({
        error: expect.stringContaining('Release gate wave 1 failed'),
      });
      expect(JSON.stringify(outcome)).not.toContain('local-check-owner-index-changed');
    }
    expect(await readFile(index)).not.toEqual(before);
    const staged = runProcessSync(
      ['git', 'diff', '--cached', '--name-only'],
      fixture.projectRoot,
    );
    expect(staged.stdout).toBe('new.txt');
  });
}

test('SIGTERM during a real local check preserves the review index and reports its digest', async () => {
  const fixture = await createLoopbackDeployFixture();
  const index = path.join(fixture.projectRoot, '.git/index');
  const before = await readFile(index);
  await writeFile(path.join(fixture.projectRoot, 'new.txt'), 'candidate\n');
  const marker = path.join(fixture.root, 'gate-ready');
  const source = path.resolve(import.meta.dir, '../src/runner/local-check.ts');
  const definition = path.join(fixture.projectRoot, 'scripts/project.ts');
  const code = `import {runLocalReleaseCheck} from ${JSON.stringify(source)};
import {project} from ${JSON.stringify(definition)};
await runLocalReleaseCheck({projectRoot:${JSON.stringify(fixture.projectRoot)},project:{...project,commands:{...project.commands,install:{executable:'bun',args:['-e','']}},componentCommands:{builds:{},gates:{wait:{phase:'validate',dependsOn:[],executable:'bun',args:['-e',${JSON.stringify(`await Bun.write(${JSON.stringify(marker)},'ready'); await Bun.sleep(30000);`)}]}}}}});`;
  const child = spawnUnderTest([process.execPath, '-e', code], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  });
  const stdout = streamText(child.stdout);
  const stderr = streamText(child.stderr);
  try {
    await until(
      async () => (await Bun.file(marker).exists()) || child.exitCode !== null,
      60_000,
      'the gate wrote its ready marker, or the child ended',
    );
    expect(await Bun.file(marker).exists()).toBe(true);
    child.kill('SIGTERM');
    expect(await child.exited).not.toBe(0);
    expect(await stderr).toContain('"status":"unchanged"');
    expect(await stdout).not.toContain('✓ local release check');
    expect(await readFile(index)).toEqual(before);
  } finally {
    await stopProcessGroup(child);
    await child.exited;
    await Promise.all([stdout, stderr]);
  }
}, 20_000);

/*
 * An IDE or a neighbouring session runs `git status` while the check rewrites files; that refreshes
 * the index's stat cache and stages nothing, so the check stays green.
 */
test('a git status during the check that only refreshes the stat cache is not a review-buffer change', async () => {
  const fixture = await createLoopbackDeployFixture();
  const index = path.join(fixture.projectRoot, '.git/index');
  const before = await readFile(index);
  const project = boundReleaseProject({
    ...fixture.config.project,
    componentCommands: {
      builds: {},
      gates: {
        status: {
          phase: 'validate',
          dependsOn: [],
          executable: 'bun',
          args: [
            '-e',
            `const later=new Date(Date.now()+5000); require('node:fs').utimesSync(${JSON.stringify(path.join(fixture.projectRoot, 'scripts/build.ts'))},later,later); const p=Bun.spawn(['git','status','--porcelain'],{cwd:${JSON.stringify(fixture.projectRoot)},env:{...Bun.env,GIT_INDEX_FILE:${JSON.stringify(index)},GIT_OPTIONAL_LOCKS:'1'},stdout:'ignore'}); process.exit(await p.exited ? 33 : 0);`,
          ],
        },
      },
    },
  });
  const result = await runLocalReleaseCheck({
    project,
    projectRoot: fixture.projectRoot,
  });
  expect(result.reviewBufferChangedDuringCheck).toBe(false);
  expect(await readFile(index)).not.toEqual(before);
});
