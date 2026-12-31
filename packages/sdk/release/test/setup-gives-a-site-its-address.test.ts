import { describe, expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installEnvironmentFile } from '../src/cli/env-file.ts';
import { DevkitSetupOutputSchema, renderSetupHuman } from '../src/cli/setup-contract.ts';
import type { SetupNode } from '../src/cli/setup-node.ts';
import { addressStage } from '../src/cli/setup-stages.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { defineStaticSiteRelease } from '../src/static-site/static-site-release.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

const tempRoot = temporaryRoots();
const records = [{ name: 'shop.example.com', type: 'A', value: '203.0.113.7' }] as const;

/** A checkout with a page and an API; the node certifies the page, the API brings files of its own. */
async function target(input: {
  sites: { domain: string; target: string; environment: string }[];
  issueAddress: SetupNode['issueAddress'];
}) {
  const projectRoot = await tempRoot('devkit-setup-address-');
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/shop', project: 'shop' },
      domain: { sites: input.sites },
    }),
  );
  return {
    config: {
      projectRoot,
      project: {
        runtimeManifest: {
          routes: [
            { targetId: 'web', tls: { owner: 'node-issued' } },
            { targetId: 'api', tls: { owner: 'external' } },
          ],
        },
      },
    },
    identity: { environment: 'production' },
    node: { issueAddress: input.issueAddress },
  };
}

const site = (domain: string, name = 'web', environment = 'production') => ({
  domain,
  target: name,
  environment,
});

describe('setup gives a site its address', () => {
  test('asks the node only for the names it certifies, in the environment released', async () => {
    const asked: (readonly string[])[] = [];
    const outcome = await addressStage(
      await target({
        sites: [
          site('shop.example.com'),
          site('staging.example.com', 'web', 'staging'),
          site('api.example.com', 'api'),
        ],
        issueAddress: async (domains) => {
          asked.push(domains);
          return {
            schema: 'site-address/v1',
            status: 'ready',
            domains: [...domains],
            certificate: 'issued',
            notAfter: '2099-01-02T03:04:05.000Z',
          };
        },
      }),
    );
    expect(asked).toEqual([['shop.example.com']]);
    expect(outcome).toEqual({
      status: 'succeeded',
      detail:
        'shop.example.com: certificate issued, valid until 2099-01-02, renewed by the node',
      addresses: ['https://shop.example.com'],
    });
  });

  test('a part without a name is refused before the node is asked', async () => {
    const stage = addressStage(
      await target({
        sites: [site('api.example.com', 'api')],
        issueAddress: async () => {
          throw new Error('the node was asked');
        },
      }),
    );
    await expect(stage).rejects.toMatchObject({ code: 'setup-address-undeclared' });
  });

  test('a name that leads elsewhere carries its records to the person', async () => {
    const stage = addressStage(
      await target({
        sites: [site('shop.example.com')],
        issueAddress: async (domains) => ({
          schema: 'site-address/v1',
          status: 'refused',
          domains: [...domains],
          code: 'site-address-dns-waits',
          reason: 'shop.example.com does not lead to this node',
          nextStep: 'Add the records',
          records: [...records],
        }),
      }),
    );
    await expect(stage).rejects.toMatchObject({
      code: 'site-address-dns-waits',
      nextCommand: 'devkit setup',
      carried: { records },
    });
  });

  test('a person reads the records of a refusal and the address of a success', () => {
    const output = {
      schema: 'devkit-setup/v1',
      projectId: 'shop',
      environment: 'production',
      target: 'edge',
      activeSha: null,
      stages: [],
    } as const;
    expect(
      renderSetupHuman(
        DevkitSetupOutputSchema.parse({
          ...output,
          status: 'failed',
          records,
          code: 'site-address-dns-waits',
          reason: 'waits',
        }),
      ),
    ).toContain('DNS records to add:\n  shop.example.com  A  203.0.113.7\n');
    expect(
      renderSetupHuman(
        DevkitSetupOutputSchema.parse({
          ...output,
          status: 'succeeded',
          addresses: ['https://shop.example.com'],
        }),
      ),
    ).toContain('Open: https://shop.example.com');
  });
});

test('setup takes a run place, and asks for no name of a checkout it cannot release', async () => {
  const projectRoot = await tempRoot('devkit-setup-not-ready-');
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/shop', project: 'shop' },
      domain: { sites: [site('shop.example.com')] },
    }),
  );
  await writeFile(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({ name: 'shop', scripts: { build: 'true', check: 'true' } }),
  );
  await git(projectRoot, 'init', '-b', 'main');
  await git(projectRoot, 'add', '.');
  await commit(projectRoot, 'site');
  const identity = {
    projectId: 'shop',
    deploymentId: 'primary',
    environment: 'production',
  };
  const node = await releaseNodeContext(identity);
  await writeNodeSettings(nodePolicyDirectory(node.targetRoot), {
    'web-server': { user: 'nobody' },
  });
  const places: string[] = [];
  const said: string[] = [];
  await runReleaseProjectCommand({
    declaration: {
      staticSiteRelease: defineStaticSiteRelease({
        site: {
          id: 'shop',
          inputs: ['package.json'],
          scripts: { build: 'build' },
          gate: { schemaVersion: 1, commands: ['bun run check'] },
          serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
          verification: { domain: 'shop.example.com', pages: ['/'] },
          route: { tls: { owner: 'node-issued' } },
        },
        project: { branch: 'main' },
      }),
    },
    projectRoot,
    node,
    args: ['setup', '--json'],
    write: (line) => said.push(line),
    deps: {
      runPlace: async (input) => {
        places.push(input.command);
        await input.action();
      },
      deploy: async () => {
        throw new Error('the deploy must not begin');
      },
    },
  });
  const answer = DevkitSetupOutputSchema.parse(JSON.parse(said.join('')));
  process.exitCode = 0;
  expect(places).toEqual(['setup']);
  expect(answer).toMatchObject({ status: 'failed', code: 'setup-project-not-ready' });
  expect(answer.reason).toContain('names no packageManager');
  expect(answer.stages.map((stage) => `${stage.stage}:${stage.status}`)).toEqual([
    'bind:skipped',
    'address:failed',
  ]);
});

test('an environment file is merged on the node, and its answer names keys and no value', async () => {
  const root = await tempRoot('devkit-setup-env-');
  const held = path.join(root, 'node', 'production.env');
  expect(await installEnvironmentFile(held, null)).toMatchObject({ keys: [] });
  const first = path.join(root, 'first.env');
  const second = path.join(root, 'second.env');
  await writeFile(first, 'TOKEN=first-token\nREGION=north-region\n');
  await writeFile(second, 'TOKEN=second-token\n');
  await installEnvironmentFile(held, first);
  const answer = await installEnvironmentFile(held, second);
  expect([...answer.keys].sort()).toEqual(['REGION', 'TOKEN']);
  /* The answer names a temporary folder with random letters, so a value is longer than those. */
  expect(JSON.stringify(answer)).not.toMatch(/second-token|north-region/);
  const text = await readFile(held, 'utf8');
  expect(text).toContain('second-token');
  expect(text).toContain('north-region');
  expect((await stat(held)).mode & 0o777).toBe(0o600);
  /* Asked without a file, it leaves the one that is there. */
  await installEnvironmentFile(held, null);
  expect(await readFile(held, 'utf8')).toBe(text);
});
