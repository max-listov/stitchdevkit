import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withCompilerSlot } from '../../src/compiler-admission.ts';
import { compilerThreadArguments } from '../../src/compiler-threads.ts';
import { settleTogether } from '../../src/settle-together.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  readLocalNodeProfile,
  readThisNodeDeploymentFacts,
  resolveReleaseNodeFacts,
} from '../src/deployment/node-facts.ts';
import { DEFAULT_ISSUED_DEPLOYMENT_BASE } from '../src/deployment/root-registry-file.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { deploymentFactsCommand } from '../src/transports/node-ask.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

async function nodeWith(settings: Record<string, unknown>): Promise<string> {
  const targetRoot = await tempRoot('node-facts-');
  await writeNodeSettings(
    path.dirname(hostAppsPlatformPaths({ targetRoot }).profileFile),
    settings,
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
        appsRoot: path.join(root, 'apps'),
        envRoot: path.join(root, 'env'),
      },
      stateRoot,
    });
    expect(answer.deploymentRoot).toBe(path.join(root, 'apps/shop-primary-production'));
    expect(Object.hasOwn(answer.facts, 'runtimeRoot')).toBe(false);
  });

  test('a node that names no folders answers with the default ones, and a value it cannot read is refused by name', async () => {
    const answerOf = (targetRoot: string) =>
      readThisNodeDeploymentFacts({
        identity: IDENTITY,
        environmentLink: '.env',
        targetRoot,
      });
    const bare = await answerOf(await tempRoot('node-facts-bare-'));
    expect(bare.appsRoot).toBe(DEFAULT_ISSUED_DEPLOYMENT_BASE);
    expect(bare.facts.environmentFile).toBe('/etc/shop/production.env');

    const broken = await nodeWith({ 'apps-root': 'relative' });
    expect(() => readLocalNodeProfile({ targetRoot: broken })).toThrow(
      /^node-profile-invalid: .*apps-root/s,
    );

    const folders = { 'apps-root': '/srv/apps', 'env-root': '/etc/apps' };
    const answer = await answerOf(await nodeWith(folders));
    expect(answer.appsRoot).toBe('/srv/apps');
    expect(answer.facts.environmentFile).toBe('/etc/apps/shop/production.env');
    /* A node that names no web server answers none; one that does answers it. */
    expect(Object.hasOwn(answer.facts, 'webServer')).toBe(false);
    const serving = await answerOf(
      await nodeWith({ ...folders, 'web-server': { user: 'nginx' } }),
    );
    expect(serving.facts.webServer).toEqual({ user: 'nginx' });
  });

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
  else expect(answer.error).toBe('node-profile-invalid');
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
    await settleTogether([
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
