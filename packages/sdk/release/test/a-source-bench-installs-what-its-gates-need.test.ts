import { expect, test } from 'bun:test';
import { sourceBenchProject } from '../src/build/source-install.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

/*
 * A production install filtered to the workspaces a node runs lacks the root tooling a source
 * gate checks with; the bench takes the declared full install, and the node keeps its own.
 */
test('a declared source install is what the bench runs, and the node keeps the production one', () => {
  const filtered = {
    executable: 'bun',
    args: ['install', '--frozen-lockfile', '--filter', 'backend'],
  };
  const full = { executable: 'bun', args: ['install', '--frozen-lockfile'] };
  const project = boundReleaseProject({
    ...portableProject,
    commands: { ...portableProject.commands, install: filtered, sourceInstall: full },
  });
  expect(sourceBenchProject(project).commands.install).toMatchObject(full);
  expect(project.commands.install).toMatchObject(filtered);
  const undeclared = boundReleaseProject({
    ...portableProject,
    commands: { ...portableProject.commands, install: filtered },
  });
  expect(sourceBenchProject(undeclared).commands.install).toMatchObject(filtered);
});
