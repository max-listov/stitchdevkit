import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertReleaseConfigurationCommitted } from '../src/release/configuration-commit.ts';
import { deployProject } from '../src/runner/auto-deploy.ts';
import type { DeployRequest } from '../src/transports/schemas.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

async function committedProject() {
  const root = await tempRoot('deploy-config-commit-');
  await git(root, 'init', '--quiet', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await mkdir(path.join(root, 'scripts/release/node_modules/pkg'), { recursive: true });
  await writeFile(
    path.join(root, 'scripts/release/runner.ts'),
    "import { config } from './project-config';\nimport { pkg } from './node_modules/pkg/index';\nconsole.log(config, pkg);\n",
  );
  await writeFile(
    path.join(root, 'scripts/release/project-config.ts'),
    "export const config = { id: 'app' };\n",
  );
  await writeFile(
    path.join(root, 'scripts/release/node_modules/pkg/index.ts'),
    'export const pkg = 1;\n',
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  await git(root, 'add', '--all');
  await git(root, 'commit', '--quiet', '-m', 'released');
  return {
    root,
    check: () =>
      assertReleaseConfigurationCommitted({
        runner: {
          project: { candidate: { ttlSeconds: 60, identityFiles: ['bun.lock'] } },
          projectRoot: root,
          runnerEntrypoint: path.join(root, 'scripts/release/runner.ts'),
        },
      }),
  };
}

test('a committed tree releases, installed packages are not judged', async () => {
  const project = await committedProject();
  await writeFile(
    path.join(project.root, 'scripts/release/node_modules/pkg/index.ts'),
    'export const pkg = 2;\n',
  );
  await project.check();
});

test('a configuration edited after the commit is refused, staged or not, by name', async () => {
  const project = await committedProject();
  const config = path.join(project.root, 'scripts/release/project-config.ts');
  await writeFile(config, "export const config = { id: 'app', productRelease: {} };\n");
  await expect(project.check()).rejects.toThrow(
    'deploy-configuration-uncommitted: scripts/release/project-config.ts differs from',
  );
  await git(project.root, 'add', 'scripts/release/project-config.ts');
  await expect(project.check()).rejects.toThrow('scripts/release/project-config.ts');
});

test('a file the runner imports that no commit holds is refused', async () => {
  const project = await committedProject();
  await writeFile(
    path.join(project.root, 'scripts/release/runner.ts'),
    "import { config } from './project-config';\nimport { extra } from './extra';\nconsole.log(config, extra);\n",
  );
  await writeFile(
    path.join(project.root, 'scripts/release/extra.ts'),
    'export const extra = 1;\n',
  );
  await expect(project.check()).rejects.toThrow(
    'scripts/release/extra.ts, scripts/release/runner.ts differ from',
  );
});

/*
 * The command line asks this before its gates. A project that calls `deployProject` itself reaches
 * the same plan from the same working tree, so the function asks it too: no entry point releases a
 * configuration that no commit holds.
 */
test('deployProject refuses a configuration edited after the commit, and a dirty deploy is the way to release it', async () => {
  const host = await createLoopbackDeployFixture();
  const executables = {
    ...host.executables,
    ssh: path.join(host.root, 'bin', 'absent-ssh'),
    scp: path.join(host.root, 'bin', 'absent-scp'),
  };
  const request: DeployRequest = {
    mode: 'local',
    forceFull: false,
    dirty: false,
    repairHistory: false,
    json: false,
  };
  await writeFile(
    path.join(host.projectRoot, 'scripts/project.ts'),
    `${await Bun.file(path.join(host.projectRoot, 'scripts/project.ts')).text()}\n// edited after the commit\n`,
  );
  await expect(
    deployProject(host.config, { ...request, dirty: false }, executables),
  ).rejects.toThrow('deploy-configuration-uncommitted: scripts/project.ts differs from');
  /* The negative control: the explicit dirty deploy is not judged, and carries the edit. */
  const result = await deployProject(
    host.config,
    { ...request, dirty: true },
    executables,
  );
  expect(result.status).toBe('succeeded');
}, 300_000);
