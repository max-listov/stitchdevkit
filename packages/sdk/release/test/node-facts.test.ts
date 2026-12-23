import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withCompilerSlot } from '../../src/compiler-admission.ts';
import { compilerThreadArguments } from '../../src/compiler-threads.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  readLocalNodeProfile,
  readThisNodeDeploymentFacts,
  resolveReleaseNodeFacts,
} from '../src/deployment/node-facts.ts';
import { DEFAULT_ISSUED_DEPLOYMENT_BASE } from '../src/deployment/roots.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  effectiveNodeProfile,
  writeNodeProfileOnce,
} from '../src/node/policy/node-profile-migration.ts';
import { deploymentFactsCommand } from '../src/transports/node-ask.ts';

const tempRoot = temporaryRoots();
const NODE_POLICY_CLI = path.resolve(import.meta.dir, '../src/node/policy/cli.ts');
/* Written out, so a change of the words an operator is told to run is a change this test sees. */
const WRITE_COMMAND = `printf '%s\\n' '{"schema":"node-profile/v1","appsRoot":"/srv","envRoot":"/etc"}' > node-profile.json && node-policy write --file node-profile.json`;
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

async function nodeWithProfile(profile: object | string): Promise<string> {
  const targetRoot = await tempRoot('node-facts-');
  const configDir = path.dirname(hostAppsPlatformPaths({ targetRoot }).profileFile);
  await mkdir(configDir, { recursive: true });
  await writeFile(
    path.join(configDir, 'node-profile.json'),
    typeof profile === 'string' ? profile : `${JSON.stringify(profile)}\n`,
  );
  return targetRoot;
}

describe('what a node answers about a deployment', () => {
  /* What a running deployment keeps is proven on layouts the engine makes:
   * `a-running-deployment-keeps-the-layout-its-engine-made.test.ts`. */
  test('with a state root, a deployment the registry does not hold yet is left for the engine to issue', async () => {
    const root = await tempRoot('node-facts-registry-');
    const stateRoot = path.join(root, 'state');
    await mkdir(stateRoot, { recursive: true });
    const answer = await resolveReleaseNodeFacts({
      identity: IDENTITY,
      environmentLink: '.env',
      nodeProfile: {
        schema: 'node-profile/v1',
        appsRoot: path.join(root, 'apps'),
        envRoot: path.join(root, 'env'),
      },
      stateRoot,
    });
    expect(answer.deploymentRoot).toBe(path.join(root, 'apps/shop-primary-production'));
    expect(Object.hasOwn(answer.facts, 'runtimeRoot')).toBe(false);
  });

  test('a node without a profile, or with one it cannot read, is refused by name', async () => {
    const bare = await tempRoot('node-facts-bare-');
    await expect(
      readThisNodeDeploymentFacts({
        identity: IDENTITY,
        environmentLink: '.env',
        targetRoot: bare,
      }),
    ).rejects.toThrow(
      `this node holds no ${path.join(bare, 'etc/stitchdevkit/node-profile.json')}; write it from the layout the node already uses: ${WRITE_COMMAND}`,
    );
    const broken = await nodeWithProfile({
      schema: 'node-profile/v1',
      appsRoot: 'relative',
    });
    await expect(readLocalNodeProfile({ targetRoot: broken })).rejects.toThrow(
      /^node-profile-invalid: /,
    );
    /* Positive control: the same reader answers once the profile is sound. */
    const sound = await nodeWithProfile({
      schema: 'node-profile/v1',
      appsRoot: '/srv/apps',
      envRoot: '/etc/apps',
    });
    const answer = await readThisNodeDeploymentFacts({
      identity: IDENTITY,
      environmentLink: '.env',
      targetRoot: sound,
    });
    expect(answer.appsRoot).toBe('/srv/apps');
    expect(answer.facts.environmentFile).toBe('/etc/apps/shop/production.env');
    /* A profile that names no web server answers none; one that does answers it. */
    expect(Object.hasOwn(answer.facts, 'webServer')).toBe(false);
    const serving = await nodeWithProfile({
      schema: 'node-profile/v1',
      appsRoot: '/srv/apps',
      envRoot: '/etc/apps',
      webServer: { user: 'nginx' },
    });
    expect(
      (
        await readThisNodeDeploymentFacts({
          identity: IDENTITY,
          environmentLink: '.env',
          targetRoot: serving,
        })
      ).facts.webServer,
    ).toEqual({ user: 'nginx' });
  });

  test('the command the refusal names writes the profile, through node-policy, and the node then answers', async () => {
    const bare = await tempRoot('node-facts-written-');
    const configDir = path.join(bare, 'etc/stitchdevkit');
    await mkdir(configDir, { recursive: true });
    const bin = await tempRoot('node-facts-bin-');
    /* The installed `node-policy`, pointed at the scratch node instead of this machine's /etc. */
    await writeFileExactMode(
      path.join(bin, 'node-policy'),
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(NODE_POLICY_CLI)} "$@" --to ${JSON.stringify(configDir)} --history-dir ${JSON.stringify(path.join(bare, 'history'))}\n`,
      { mode: 0o755 },
    );
    const ran = await runProcess(
      ['bash', '-c', WRITE_COMMAND],
      await tempRoot('node-facts-cwd-'),
      {
        environmentWith: { PATH: `${bin}${path.delimiter}${Bun.env.PATH ?? ''}` },
      },
    );
    expect(ran.exitCode).toBe(0);
    const answer = await readThisNodeDeploymentFacts({
      identity: IDENTITY,
      environmentLink: '.env',
      targetRoot: bare,
    });
    expect(answer.appsRoot).toBe(DEFAULT_ISSUED_DEPLOYMENT_BASE);
    expect(answer.facts.environmentFile).toBe('/etc/shop/production.env');
  }, 60_000);

  test('the release machine asks the installed command with the identity and nothing else', () => {
    expect(
      deploymentFactsCommand({ identity: IDENTITY, environmentLink: '.env' }),
    ).toEqual([
      'apps',
      'deployment-facts',
      'shop',
      'primary',
      'production',
      '--environmentLink',
      '.env',
      '--json',
    ]);
  });
});

test('the installed command reads the words the release machine asks it with', async () => {
  const cli = path.resolve(import.meta.dir, '../src/apps/cli.ts');
  const [, ...args] = deploymentFactsCommand({
    identity: IDENTITY,
    environmentLink: '.env',
  });
  const asked = await runProcess([process.execPath, cli, ...args], import.meta.dir);
  /* This machine's own profile decides which answer comes; either one proves the words were read. */
  const answer = JSON.parse(asked.stdout || asked.stderr);
  if (asked.exitCode === 0) expect(answer.schema).toBe('deployment-facts-read/v1');
  else expect(answer.error).toBe('node-profile-missing');
  /* Negative control: a word the command does not know is refused before anything is read. */
  const misspelled = await runProcess(
    [
      process.execPath,
      cli,
      ...args.map((word) => word.replace('environmentLink', 'environment-link')),
    ],
    import.meta.dir,
  );
  expect(misspelled.exitCode).toBe(2);
  expect(misspelled.stderr).toContain('Unknown option "--environment-link"');
}, 60_000);

describe('the node profile a running node is given once', () => {
  test('writes the layout the node already uses, once, and never replaces a profile it holds', async () => {
    const configDir = path.join(await tempRoot('node-profile-migration-'), 'etc');
    const historyDir = path.join(path.dirname(configDir), 'history');
    const now = new Date('2026-12-08T00:00:00.000Z');
    const file = path.join(configDir, 'node-profile.json');
    const written = await writeNodeProfileOnce({ configDir, historyDir, now });
    expect(written.join('\n')).toContain(`${file}: written from`);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      schema: 'node-profile/v1',
      appsRoot: DEFAULT_ISSUED_DEPLOYMENT_BASE,
      envRoot: '/etc',
    });
    expect(effectiveNodeProfile().appsRoot).toBe(DEFAULT_ISSUED_DEPLOYMENT_BASE);

    /* An operator's own profile is the node's word: the migration leaves it alone. */
    const own = `${JSON.stringify({ schema: 'node-profile/v1', appsRoot: '/data/apps', envRoot: '/etc/apps' })}\n`;
    await writeFile(file, own);
    expect(await writeNodeProfileOnce({ configDir, historyDir, now })).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(own);
  });
});

/*
 * The repository half is a type, so whether `explain`, `check` and the gate read a fact of a machine
 * is a question the compiler answers. The negative compiles a read of `sshHost` through the
 * repository half and must fail; the positive control reads `id` the same way and must compile.
 */
describe('the repository half carries no machine field', () => {
  const PROJECT = path.resolve(import.meta.dir, '../src/contract/project.ts');
  const FORBIDDEN_FIELDS: readonly string[] = [
    'sshHost',
    'repositoryRoot',
    'runtimeRoot',
    'environmentFile',
  ];

  test('reading sshHost, repositoryRoot, runtimeRoot or environmentFile through it does not compile', async () => {
    const dir = await tempRoot('repository-half-types-');
    const allowedFile = path.join(dir, 'allowed.ts');
    const forbiddenFile = path.join(dir, 'forbidden.ts');
    await Promise.all([
      writeFile(
        allowedFile,
        `import type { RepositoryReleaseProject } from ${JSON.stringify(PROJECT)};\nexport const readId = (project: RepositoryReleaseProject) => project.id;\n`,
      ),
      writeFile(
        forbiddenFile,
        [
          `import type { RepositoryReleaseProject } from ${JSON.stringify(PROJECT)};`,
          ...FORBIDDEN_FIELDS.map(
            (field) =>
              `export const read_${field} = (project: RepositoryReleaseProject) => project.${field};`,
          ),
          '',
        ].join('\n'),
      ),
    ]);
    const tscBin = path.resolve(
      path.dirname(Bun.resolveSync('typescript/package.json', import.meta.dir)),
      'bin/tsc',
    );
    const result = await withCompilerSlot(() =>
      runProcess(
        [
          process.execPath,
          tscBin,
          '--noEmit',
          '--ignoreConfig',
          '--strict',
          '--skipLibCheck',
          '--pretty',
          'false',
          '--target',
          'esnext',
          '--module',
          'preserve',
          '--moduleResolution',
          'bundler',
          '--allowImportingTsExtensions',
          '--types',
          'bun',
          ...compilerThreadArguments(),
          allowedFile,
          forbiddenFile,
        ],
        path.resolve(import.meta.dir, '..'),
      ),
    );
    const output = `${result.stdout}${result.stderr}`;
    const diagnostics = output.split('\n').filter((line) => /: error TS\d+:/u.test(line));
    expect(result.exitCode, output).not.toBe(0);
    expect(
      diagnostics.some((line) => line.includes('/allowed.ts(')),
      output,
    ).toBe(false);
    expect(diagnostics, output).toHaveLength(FORBIDDEN_FIELDS.length);
    for (const field of FORBIDDEN_FIELDS) {
      expect(
        diagnostics.some((line) => line.includes(`Property '${field}' does not exist`)),
        output,
      ).toBe(true);
    }
  }, 120_000);
});
