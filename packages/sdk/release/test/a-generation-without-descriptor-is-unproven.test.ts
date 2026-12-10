import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readRuntimeGeneration } from '../src/runtime/generation-read.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

test('a serving release without a descriptor refuses before serving mutation', async () => {
  const root = await tempRoot('generation-without-descriptor-');
  const servingSha = 'd'.repeat(40);
  const releaseRoot = path.join(root, 'releases', servingSha);
  await mkdir(releaseRoot, { recursive: true });
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({ sha: servingSha }),
  );
  await mkdir(path.join(releaseRoot, '.release'));
  await writeFile(
    path.join(releaseRoot, '.release/runtime-generation-recovery.json'),
    JSON.stringify({ generations: {}, digest: 'a'.repeat(64) }),
  );
  const name = portableProject.processes[0]?.name ?? 'example-api';
  const context = {
    project: boundReleaseProject(portableProject),
    sha: 'e'.repeat(40),
    releaseRoot: path.join(root, 'releases', 'e'.repeat(40)),
    stateRoot: path.join(root, 'state'),
    currentLink: path.join(root, 'current'),
  };
  await expect(
    readRuntimeGeneration(context, name, { sha: servingSha, releaseRoot }),
  ).rejects.toThrow(`Historical runtime generation is unproven: ${servingSha}`);
});
