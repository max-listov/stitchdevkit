import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { fetchReleaseSource } from '../src/engine/stages/fetch-source.ts';
import { RevisionSourceSchema } from '../src/node/revision/revision-contract.ts';
import { deployProject, prewarmProject } from '../src/runner/auto-deploy.ts';
import { DeployRequestSchema } from '../src/transports/schemas.ts';
import { resolveReleaseSource } from '../src/transports/snapshot.ts';
import { SNAPSHOT_REF_PREFIX } from '../src/transports/snapshot-tree.ts';
import { configureCalendarCandidateFixture } from './fixtures/calendar-candidate.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const environment = {
  GITHUB_RUN_ID: Bun.env.GITHUB_RUN_ID,
  DEVKIT_RELEASE_HOSTED_SNAPSHOT: Bun.env.DEVKIT_RELEASE_HOSTED_SNAPSHOT,
};

afterEach(() => {
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
});

test('the hosted checkout carries an exact workspace snapshot through prewarm, source transfer and a repeated no-op', async () => {
  const host = await createLoopbackDeployFixture();
  const base = host.sha;
  const argsFile = path.join(host.root, 'dispatch-args');
  const gh = path.join(host.root, 'capture-workflow');
  await writeFile(
    gh,
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\necho 'dispatch captured' >&2\nexit 73\n`,
  );
  await chmod(gh, 0o700);
  await writeFile(path.join(host.projectRoot, 'changed.txt'), 'workspace source\n');
  await expect(
    deployProject(
      host.config,
      DeployRequestSchema.parse({ mode: 'actions', dirty: true }),
      { ...host.executables, gh },
    ),
  ).rejects.toThrow('dispatch captured');
  const input = (await readFile(argsFile, 'utf8'))
    .split('\n')
    .find((line) => line.startsWith('snapshot='))
    ?.slice('snapshot='.length);
  if (!input) throw new Error('Missing dispatched snapshot identity');
  const source = RevisionSourceSchema.parse(JSON.parse(input));
  if (source.kind !== 'workspace-snapshot')
    throw new Error('Expected workspace snapshot');
  const { sha, baseSha, parentSha } = source;
  const ref = `${SNAPSHOT_REF_PREFIX}/${sha}`;
  expect(source).toEqual({
    kind: 'workspace-snapshot',
    sha,
    baseSha: base,
    parentSha: base,
  });
  const origin = await git(host.projectRoot, 'remote', 'get-url', 'origin');
  expect(await git(origin, 'rev-parse', 'main')).toBe(base);
  expect(await git(origin, 'rev-parse', ref)).toBe(sha);
  const checkout = path.join(host.root, 'hosted-checkout');
  await git(host.root, 'clone', '-q', origin, checkout);
  await git(checkout, 'fetch', '--no-tags', 'origin', sha);
  await git(checkout, 'checkout', '--detach', sha);
  Bun.env.GITHUB_RUN_ID = '777';
  Bun.env.DEVKIT_RELEASE_HOSTED_SNAPSHOT = input;
  const template = await Bun.file(
    new URL('../templates/consumer/deploy.yml', import.meta.url),
  ).text();
  const branchGuard =
    /- name: Guard branch identity\n[\s\S]*?run: \|\n([\s\S]+?)\n\n/.exec(template)?.[1];
  if (!branchGuard) throw new Error('Workflow guard missing');
  const guarded = await runProcess(['bash', '-e', '-c', branchGuard], checkout, {
    environmentWith: {
      GITHUB_REF_NAME: 'main',
      RELEASE_SHA: sha,
      DEVKIT_RELEASE_HOSTED_SNAPSHOT: input,
    },
  });
  expect(guarded.exitCode, guarded.stderr).toBe(0);
  await git(
    checkout,
    'fetch',
    '--no-tags',
    'origin',
    `+${SNAPSHOT_REF_PREFIX}/*:${SNAPSHOT_REF_PREFIX}/*`,
  );
  const config = {
    ...host.config,
    projectRoot: checkout,
    artifactRoot: path.join(checkout, '.release-artifacts'),
    runnerEntrypoint: path.join(checkout, 'scripts/runner.ts'),
  };
  const sourceRequest = { dirty: false, activeProductionSha: null };
  expect(await resolveReleaseSource(config, sourceRequest)).toMatchObject({
    sha,
    snapshotBase: base,
    snapshotParent: base,
  });
  const ssh = path.join(host.root, 'observe-transfer');
  const transferred = path.join(host.root, 'transferred');
  await writeFile(
    ssh,
    `#!/usr/bin/env bash\nif [[ "\${!#}" == *launcher-staging* ]]; then touch ${JSON.stringify(transferred)}; echo 'source transfer reached' >&2; exit 32; fi\nif [[ "\${!#}" == *'rm'*'stitchdevkit-release-'* ]]; then exit 0; fi\nexec ${JSON.stringify(host.executables.ssh)} "$@"\n`,
  );
  await chmod(ssh, 0o700);
  await expect(
    prewarmProject(config, { forceFull: false }, { ...host.executables, ssh }),
  ).rejects.toThrow();
  expect(await Bun.file(transferred).exists()).toBe(true);
  const sourceBundle = path.join(config.artifactRoot, 'source.bundle');
  await fetchReleaseSource({
    project: config.project,
    sha,
    sourceBundle,
    snapshotBase: baseSha,
    snapshotParent: parentSha,
  });
  expect(await git(config.project.repositoryRoot, 'rev-parse', ref)).toBe(sha);
  expect(await git(config.project.repositoryRoot, 'rev-parse', 'main')).toBe(base);
  expect(await git(config.project.repositoryRoot, 'show', `${sha}:changed.txt`)).toBe(
    'workspace source',
  );

  const active = path.join(host.runtimeRoot, 'releases', sha);
  await mkdir(active, { recursive: true });
  await symlink(active, path.join(host.runtimeRoot, 'current'));
  const dispatched = () =>
    deployProject(
      config,
      DeployRequestSchema.parse({ mode: 'dispatched' }),
      host.executables,
    );
  const noop = await dispatched();
  expect(noop).toMatchObject({
    status: 'no-op',
    sha,
    snapshot: { baseSha, parentSha, branch: 'main' },
    publication: { targetRef: ref },
  });
  Bun.env.DEVKIT_RELEASE_HOSTED_SNAPSHOT = canonicalJson({ ...source, parentSha: sha });
  await expect(dispatched()).rejects.toThrow('Snapshot first parent');
  Bun.env.DEVKIT_RELEASE_HOSTED_SNAPSHOT = input;
  await git(origin, 'update-ref', ref, base);
  await expect(dispatched()).rejects.toThrow(
    'Published snapshot reference does not name its exact source',
  );
  expect(await git(origin, 'rev-parse', 'main')).toBe(base);
}, 60_000);

test('a product can inspect its dirty source before a hosted product release requires committed input', async () => {
  const host = await createLoopbackDeployFixture();
  await configureCalendarCandidateFixture(host);
  const { project } = await loadOnDemand(
    () => import(path.join(host.projectRoot, 'scripts/project.ts')),
  );
  const config = defineReleaseDeployConfig({
    ...host.config,
    project: host.bind(project),
  });
  const source = await resolveReleaseSource(config, {
    dirty: true,
    activeProductionSha: null,
  });
  expect(source.snapshotBase).toBe(host.sha);
  const before = await git(host.projectRoot, 'ls-remote', '--refs', 'origin');
  await expect(
    deployProject(
      config,
      DeployRequestSchema.parse({ mode: 'actions', dirty: true }),
      host.executables,
    ),
  ).rejects.toThrow('product-release-requires-committed-source');
  expect(await git(host.projectRoot, 'ls-remote', '--refs', 'origin')).toBe(before);
}, 60_000);
