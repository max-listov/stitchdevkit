import { expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { RepositoryReleaseProject } from '../src/contract/project.ts';
import { generateBeforeGates } from '../src/runner/gate-generation.ts';
import { runRepositoryGate } from '../src/runner/runner-gate.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

/*
 * A node runs `commands.generate` (a Prisma client, for one) before it builds; `devkit release
 * gate` judges the working tree. A fresh checkout holds no generated client, so its gates failed
 * with `Cannot find module '.prisma/client/default'` while the same commit released green on the
 * node. The gate runs the same generation first, and refuses one that rewrites a tracked file.
 */

const GENERATED = 'generated-client.txt';
const tempRoot = temporaryRoots();

function withGeneration(
  project: RepositoryReleaseProject,
  generate: string,
): RepositoryReleaseProject {
  const components = project.componentCommands;
  const declared = components?.gates['service-gate'];
  if (!components || !declared) throw new Error('the fixture declares no service gate');
  const gate = {
    ...declared,
    executable: 'bun',
    args: [
      '-e',
      `if (!(await Bun.file(${JSON.stringify(GENERATED)}).exists())) throw new Error('the gate found no generated client')`,
    ],
  };
  return {
    ...project,
    commands: {
      ...project.commands,
      /* Declared limits, as a real generation declares them, need the gates' admission. */
      generate: {
        executable: 'bun',
        args: ['-e', generate],
        buildResourceLimits: { memoryMb: 256 },
      },
    },
    componentCommands: { ...components, gates: { 'service-gate': gate } },
  };
}

async function gateIn(
  project: RepositoryReleaseProject,
  root: string,
): Promise<string[]> {
  const written: string[] = [];
  await runRepositoryGate({
    project,
    projectRoot: root,
    args: ['gate'],
    capabilities: { write: (line: string) => written.push(line) },
  });
  return written;
}

test('a gate in a checkout without generated code runs the release generation first', async () => {
  const fixture = await createLoopbackDeployFixture({});
  const root = fixture.projectRoot;
  await writeFile(path.join(root, '.gitignore'), `${GENERATED}\n`);
  await git(root, 'add', '.gitignore');
  await git(root, 'commit', '--quiet', '-m', 'ignore generated output');
  const project = withGeneration(
    fixture.config.project,
    `await Bun.write(${JSON.stringify(GENERATED)}, 'client\\n')`,
  );

  await gateIn(project, root);
  expect(await Bun.file(path.join(root, GENERATED)).text()).toBe('client\n');
  expect(await git(root, 'status', '--porcelain')).toBe('');

  /* The negative control: the same gate without a generation step finds nothing to read. */
  await rm(path.join(root, GENERATED));
  const withoutGeneration = {
    ...project,
    commands: { ...project.commands, generate: undefined },
  };
  await expect(gateIn(withoutGeneration, root)).rejects.toThrow();
  expect(await Bun.file(path.join(root, GENERATED)).exists()).toBe(false);
}, 300_000);

test('a generation that rewrites a tracked file is refused before any gate runs', async () => {
  const fixture = await createLoopbackDeployFixture({});
  const root = fixture.projectRoot;
  const project = withGeneration(
    fixture.config.project,
    `await Bun.write('bun.lock', 'rewritten\\n'); await Bun.write(${JSON.stringify(GENERATED)}, 'client\\n')`,
  );

  await expect(gateIn(project, root)).rejects.toThrow(
    /gate-generation-changed-tracked: .* changed tracked files before the gates:\n ?M bun\.lock\n/,
  );
}, 300_000);

test('a root outside Git is generated without a tracked state to compare', async () => {
  const root = await tempRoot('gate-generation-outside-git-');
  await generateBeforeGates(
    {
      commands: {
        gates: { executable: 'true', args: [] },
        install: { executable: 'true', args: [] },
        build: { executable: 'true', args: [] },
        generate: {
          executable: 'bun',
          args: ['-e', `await Bun.write(${JSON.stringify(GENERATED)}, 'client')`],
        },
      },
    },
    root,
  );
  expect(await Bun.file(path.join(root, GENERATED)).text()).toBe('client');
});
