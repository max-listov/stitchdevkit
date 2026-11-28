import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readTasks } from '../src/backlog-contract-corpus.ts';
import { markdownTree } from '../src/backlog-files.ts';
import { readJsoncFile, readJsoncState } from '../src/jsonc.ts';
import {
  inspectMaterialisedPolicy,
  inspectPolicyConfiguration,
} from '../src/policy-config.ts';
import type { PolicyDeclaration } from '../src/policy-declaration.ts';
import { inspectResearchContract } from '../src/research-contract.ts';
import { findUnusedDependencies } from '../src/unused-dependencies.ts';

const temp = temporaryRoots();

/*
 * Each check below reads a corpus and reports on it. A corpus it cannot read is not a corpus
 * with nothing in it: "no tasks", "no packages" and "no configuration" are passing answers, and
 * a gate that returns them for a directory it could not list passes on a partial view. The
 * unreadable case is a file where a directory belongs (ENOTDIR for every user, root included);
 * the absent case, which stays an empty answer, is the same path with nothing there.
 */

test('a stage of the backlog that is not there has no tasks, and one that cannot be listed stops the check', async () => {
  const root = await temp('devkit-quality-backlog-');
  await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
  await writeFile(
    path.join(root, 'docs/backlog/planned/2026-10-01-a.md'),
    '---\nstatus: planned\n---\n',
  );
  const tasks = await readTasks(root, ['docs/backlog']);
  expect([...tasks.keys()]).toEqual(['2026-10-01-a.md']);

  const broken = await temp('devkit-quality-backlog-');
  await mkdir(path.join(broken, 'docs/backlog'), { recursive: true });
  await writeFile(
    path.join(broken, 'docs/backlog/inbox'),
    'a file where a stage belongs',
  );
  await expect(readTasks(broken, ['docs/backlog'])).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
});

test('a document tree that is not there has no documents, and one that cannot be listed stops the check', async () => {
  const root = await temp('devkit-quality-markdown-');
  expect(await markdownTree(path.join(root, 'nothing'))).toEqual({
    files: [],
    unreadable: [],
  });
  await writeFile(path.join(root, 'a-file'), 'x');
  await expect(markdownTree(path.join(root, 'a-file'))).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
  expect(
    (await inspectResearchContract({ root, roots: ['docs/research'] })).examined,
  ).toBe(0);
  await expect(
    inspectResearchContract({ root, roots: ['a-file'] }),
  ).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
});

test('a workspace without a packages directory has no packages, and one that cannot be listed stops', async () => {
  const root = await temp('devkit-quality-workspace-');
  await writeFile(path.join(root, 'package.json'), '{"scripts":{}}');
  expect(await findUnusedDependencies({ workspaceRoot: root })).toEqual([]);
  await writeFile(path.join(root, 'packages'), 'a file where the packages belong');
  await expect(findUnusedDependencies({ workspaceRoot: root })).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
});

test('a configuration file is absent, malformed, a value, or unreadable — and unreadable raises', async () => {
  const root = await temp('devkit-quality-jsonc-');
  expect(readJsoncState(path.join(root, 'nothing'))).toEqual({ status: 'absent' });
  await writeFile(path.join(root, 'bad.json'), '{ not json');
  expect(readJsoncState(path.join(root, 'bad.json'))).toEqual({ status: 'malformed' });
  await writeFile(path.join(root, 'good.jsonc'), '{ /* note */ "a": [1,], }');
  expect(readJsoncState(path.join(root, 'good.jsonc'))).toEqual({
    status: 'ok',
    value: { a: [1] },
  });
  expect(readJsoncFile(path.join(root, 'bad.json'))).toBeNull();
  await mkdir(path.join(root, 'a-directory.json'));
  expect(() => readJsoncState(path.join(root, 'a-directory.json'))).toThrow(
    'jsonc-file-unreadable',
  );
  try {
    readJsoncFile(path.join(root, 'a-directory.json'));
    throw new Error('expected the read to raise');
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    if (error instanceof Error) expect(error.cause).toMatchObject({ code: 'EISDIR' });
  }
});

test('a project configuration that cannot be read raises, and a member of its chain that does not parse is reported', async () => {
  const root = await temp('devkit-quality-policy-');
  const declaration: PolicyDeclaration = {
    biomeProfile: 'core',
    deferred: {},
    boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
  };
  await mkdir(path.join(root, 'biome.json'));
  expect(() =>
    inspectPolicyConfiguration({
      configPath: path.join(root, 'biome.json'),
      declaration,
    }),
  ).toThrow('jsonc-file-unreadable');
  await writeFile(path.join(root, 'base.json'), '{ not json');
  await writeFile(path.join(root, 'project.json'), '{ "extends": ["./base.json"] }');
  const problems = inspectPolicyConfiguration({
    configPath: path.join(root, 'project.json'),
    declaration,
  });
  expect(problems).toContainEqual({
    kind: 'unreadable',
    configPath: path.join(root, 'base.json'),
  });
});

test('a plugin directory that cannot be listed raises', async () => {
  const root = await temp('devkit-quality-plugins-');
  await writeFile(path.join(root, 'a-file'), 'x');
  expect(() =>
    inspectMaterialisedPolicy({
      declaration: {
        biomeProfile: 'core',
        deferred: {},
        boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
      },
      pluginDirectory: path.join(root, 'a-file'),
    }),
  ).toThrow();
});
