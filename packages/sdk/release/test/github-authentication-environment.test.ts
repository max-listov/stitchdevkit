import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runNativeCommand } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { githubCommandEnvironment } from '../src/transports/github-client.ts';

const tempRoot = temporaryRoots();

async function probe(environment: Record<string, string>, hostname = 'github.com') {
  const gh = Bun.which('gh');
  if (!gh)
    throw new Error('GitHub authentication controls require the real gh executable');
  const root = await tempRoot('gh-auth-controls-');
  const source = `import {boundedGh} from ${JSON.stringify(new URL('../src/transports/github-client.ts', import.meta.url).pathname)}; const result=await boundedGh({gh:${JSON.stringify(gh)},args:['auth','token','--hostname',${JSON.stringify(hostname)}],cwd:${JSON.stringify(root)}}); console.log(JSON.stringify(result));`;
  const result = await runNativeCommand({
    executable: process.execPath,
    args: ['-e', source],
    cwd: root,
    env: environment,
    envPolicy: 'declared-only',
    capture: true,
    timeoutMs: 6000,
    maxOutputBytes: 4096,
  });
  expect(result.exitCode).toBe(0);
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

async function configuration(directory: string, hostname = 'github.com') {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'hosts.yml'),
    `${hostname}:\n    user: fixture\n    oauth_token: fixture-stored-token\n    git_protocol: https\n`,
  );
}

test('gh inherits only declared credential discovery and token inputs', () => {
  const env = githubCommandEnvironment({
    HOME: '/fixture',
    GH_CONFIG_DIR: '/fixture/config',
    GH_TOKEN: 'fixture-token',
    GH_ENTERPRISE_TOKEN: 'fixture-enterprise',
    DATABASE_URL: 'unrelated-secret',
    GH_DEBUG: 'api',
    PATH: '/untrusted',
  });
  expect(env.HOME).toBe('/fixture');
  expect(env.GH_CONFIG_DIR).toBe('/fixture/config');
  expect(env.GH_TOKEN).toBe('fixture-token');
  expect(env.GH_ENTERPRISE_TOKEN).toBe('fixture-enterprise');
  expect(env.DATABASE_URL).toBeUndefined();
  expect(env.GH_DEBUG).toBeUndefined();
  expect(env.PATH).not.toContain('/untrusted');
  expect(env.GH_PROMPT_DISABLED).toBe('1');
});

for (const discovery of ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME']) {
  test(`actual gh discovers stored credentials through ${discovery}`, async () => {
    const root = await tempRoot('gh-config-controls-');
    const directory =
      discovery === 'GH_CONFIG_DIR'
        ? root
        : path.join(root, discovery === 'HOME' ? '.config/gh' : 'gh');
    await configuration(directory);
    const outcome = await probe({
      [discovery]: root,
      UNRELATED_SECRET: 'must-not-cross',
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('fixture-stored-token');
    expect(outcome.stderr).toBe('');
  });
}

for (const [name, hostname] of [
  ['GH_TOKEN', 'github.com'],
  ['GITHUB_TOKEN', 'github.com'],
  ['GH_ENTERPRISE_TOKEN', 'github.example.invalid'],
  ['GITHUB_ENTERPRISE_TOKEN', 'github.example.invalid'],
]) {
  test(`actual gh accepts the declared ${name} override`, async () => {
    if (!name || !hostname) throw new Error('Token control is incomplete');
    const root = await tempRoot('gh-token-controls-');
    await configuration(root, hostname);
    const outcome = await probe(
      { GH_CONFIG_DIR: root, [name]: 'fixture-override-token' },
      hostname,
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('fixture-override-token');
  });
}

test('actual gh retains token precedence and rejects an empty credential context', async () => {
  const root = await tempRoot('gh-empty-controls-');
  const override = await probe({
    GH_CONFIG_DIR: root,
    GH_TOKEN: 'fixture-first',
    GITHUB_TOKEN: 'fixture-second',
  });
  expect(override.stdout).toBe('fixture-first');
  const absent = await probe({ GH_CONFIG_DIR: root });
  expect(absent.exitCode).not.toBe(0);
  expect(absent.stdout).toBe('');
  const gh = Bun.which('gh');
  if (!gh) throw new Error('gh required');
  const unchangedDefault = await runNativeCommand({
    executable: gh,
    args: ['auth', 'token', '--hostname', 'github.com'],
    cwd: root,
    env: {},
    envPolicy: 'declared-only',
    capture: true,
    timeoutMs: 3000,
    maxOutputBytes: 4096,
  });
  expect(unchangedDefault.exitCode).not.toBe(0);
});

test('actual authentication refusal leaves publication authority unknown', async () => {
  const root = await tempRoot('gh-observer-controls-');
  const gh = Bun.which('gh');
  if (!gh) throw new Error('gh required');
  const declaration = {
    schema: 'publication-candidate/v1',
    observerId: 'fixture',
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'fixture',
      registry: 'github-release',
      packageName: 'fixture',
    },
    invocationId: '50000000-0000-4000-8000-000000000005',
    sha: 'a'.repeat(40),
    version: '1.2.3',
    tag: 'v1.2.3',
    policy: {
      schema: 'publication-observer-policy/v1',
      id: 'fixture',
      provider: 'github-release',
      publicationAuthority: 'provider-registry',
      repository: 'example/example',
      ciWorkflow: 'ci.yml',
      publicationWorkflow: 'release.yml',
      pollIntervalMs: 10000,
      staleAfterMs: 60000,
      maxBackoffMs: 300000,
    },
    declaredAt: new Date().toISOString(),
  };
  const source = `import {declarePublicationCandidate,reconcilePublicationCandidate} from ${JSON.stringify(new URL('../src/publication/candidate-observer.ts', import.meta.url).pathname)}; import {createGithubReleaseObserver} from ${JSON.stringify(new URL('../src/publication/github-observer.ts', import.meta.url).pathname)}; const root=${JSON.stringify(root)}; await declarePublicationCandidate({root,declaration:${JSON.stringify(declaration)}}); const result=await reconcilePublicationCandidate({root,observerId:'fixture',observer:createGithubReleaseObserver({gh:${JSON.stringify(gh)},cwd:root}),ignoreSchedule:true}); console.log(JSON.stringify(result));`;
  const result = await runNativeCommand({
    executable: process.execPath,
    args: ['-e', source],
    cwd: root,
    env: { GH_CONFIG_DIR: path.join(root, 'empty'), HOME: root },
    envPolicy: 'declared-only',
    capture: true,
    timeoutMs: 6000,
    maxOutputBytes: 16384,
  });
  expect(result.exitCode).toBe(0);
  const outcome = JSON.parse(new TextDecoder().decode(result.stdout));
  expect(outcome.status).toBe('observed');
  expect(outcome.checkpoint.coordination.ci.state).toBe('unknown');
  expect(outcome.checkpoint.coordination.health.consecutiveFailures).toBe(1);
  expect(outcome.checkpoint.coordination.health.lastSuccessfulAt).toBeNull();
});
