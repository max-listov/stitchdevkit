import { describe, expect, spyOn, test } from 'bun:test';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { readThisNodeDeploymentFacts } from '../src/deployment/node-facts.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import { nextAppRole } from '../src/managed-application/role-presets.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import type { ReleaseNodeBindingContext } from '../src/release/project-node-binding.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');
const RELEASE_CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');
const NODE_FIELDS = ['sshHost', 'repositoryRoot', 'runtimeRoot', 'environmentFile'];

/*
 * One machine plays both parts here, the way an operator whose release machine is the node does:
 * the binding and the node profile live under one scratch root, `bind` names the alias explicitly,
 * and the node is asked through the same reader `apps deployment-facts` answers with.
 */

const DECLARATION: DefineManagedApplicationReleaseInput = {
  application: {
    id: 'shop',
    scripts: { check: 'check', test: 'test' },
    gateExecution: 'source',
    resourceBudget: { memoryMb: 512, cpuPercent: 100 },
    runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
    roles: [nextAppRole({ id: 'web' })],
    routes: [{ id: 'web', targetId: 'web', tls: { owner: 'none' } }],
  },
  project: {
    branch: 'main',
    stateDirectories: ['logs', 'runtime'],
    productReleaseNotApplicable: 'fixture without product version',
    availabilityMeasurementNotApplicable: 'fixture without public probe',
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    commands: { install: { executable: 'bun', args: ['-e', '0'] } },
  },
};

/** A real checkout whose declaration names no host, no runtime root and no environment file. */
async function checkout(): Promise<{ root: string; log: string }> {
  const root = await tempRoot('two-phase-declaration-');
  const log = path.join(await tempRoot('two-phase-declaration-log-'), 'steps.log');
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
  await writeFile(
    path.join(root, 'scripts/record.ts'),
    `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, process.argv[2] + '\\n');\n`,
  );
  const record = (step: string) => `bun scripts/record.ts ${step}`;
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({
      name: 'shop',
      version: '1.0.0',
      private: true,
      packageManager: `bun@${Bun.version}`,
      scripts: { check: record('check'), test: record('test'), build: record('build') },
    })}\n`,
  );
  await writeFile(path.join(root, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { project: 'shop', repositoryId: 'owner/shop' },
      domain: {
        sites: [
          {
            domain: 'shop.example.com',
            environment: 'production',
            target: 'web',
          },
        ],
      },
    })}\n`,
  );
  await writeFile(
    path.join(root, 'scripts/release/project-config.ts'),
    [
      `import { defineManagedApplicationRelease, nextAppRole } from ${JSON.stringify(RELEASE_INDEX)};`,
      `const declared = ${JSON.stringify(DECLARATION)};`,
      'export const managedApplicationRelease = defineManagedApplicationRelease({',
      '  ...declared,',
      "  application: { ...declared.application, roles: [nextAppRole({ id: 'web' })] },",
      '});',
      '',
    ].join('\n'),
  );
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Test'],
    ['config', 'user.email', 'test@example.invalid'],
    ['add', '-A'],
    ['commit', '-m', 'init'],
  ])
    expect((await runProcess(['git', ...args], root)).exitCode).toBe(0);
  return { root, log };
}

const kit = async (): Promise<Parameters<typeof runDevkitRelease>[0]['devkit']> => {
  const installed = await realpath(devkitPackageRoot);
  return {
    verify: async () => ({
      source: 'npm',
      version: devkitVersion(),
      installedPaths: [installed],
    }),
  };
};

async function captured(action: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
    lines.push(items.map(String).join(' '));
  });
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
  return lines.join('\n');
}

/** What a refused command said: one line on standard error and exit 1, never a stack. */
async function refused(action: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, 'error').mockImplementation((...items: unknown[]) => {
    lines.push(items.map(String).join(' '));
  });
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
  expect(process.exitCode).toBe(1);
  process.exitCode = 0;
  return lines.join('\n');
}

/** A node under a scratch root: its profile, and an `askNode` that reads it as `apps` does. */
async function machine(input: { profile: boolean }): Promise<{
  targetRoot: string;
  appsRoot: string;
  envRoot: string;
  asked: string[];
  node: ReleaseNodeBindingContext;
}> {
  const targetRoot = await tempRoot('two-phase-machine-');
  const appsRoot = path.join(targetRoot, 'srv/apps');
  const envRoot = path.join(targetRoot, 'etc/apps');
  if (input.profile) {
    const configDir = path.dirname(hostAppsPlatformPaths({ targetRoot }).profileFile);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, 'node-profile.json'),
      `${JSON.stringify({ schema: 'node-profile/v1', appsRoot, envRoot })}\n`,
    );
  }
  const asked: string[] = [];
  const node: ReleaseNodeBindingContext = {
    targetRoot,
    askNode: async (request) => {
      asked.push(request.node.mode === 'ssh' ? `ssh:${request.node.sshHost}` : 'local');
      return readThisNodeDeploymentFacts({
        identity: request.identity,
        environmentLink: request.environmentLink,
        targetRoot,
      });
    },
  };
  return { targetRoot, appsRoot, envRoot, asked, node };
}

describe('a managed application declared without node facts, released from one machine', () => {
  test('explain, check and gate --local read no binding; the commands that need the node refuse without one', async () => {
    const { root, log } = await checkout();
    const devkit = await kit();
    const { node, asked } = await machine({ profile: true });
    const run = (args: string[]) =>
      runDevkitRelease({ cwd: root, program: RELEASE_CLI, args, devkit, node });

    const explained = JSON.parse(await captured(() => run(['explain'])));
    expect(explained.id).toBe('shop');
    for (const field of NODE_FIELDS) expect(Object.hasOwn(explained, field)).toBe(false);
    expect(explained.productRelease).toBeUndefined();
    expect(explained.nodeFacts).toEqual({
      resolvedOn: 'node',
      fields: [...NODE_FIELDS, 'productRelease.registryFile'],
      ask: 'explain --node',
    });

    await run(['gate']);
    await run(['gate', '--local']);
    expect((await readFile(log, 'utf8')).trim().split('\n').sort()).toEqual([
      'check',
      'check',
      'test',
      'test',
    ]);
    await run(['check']);
    expect((await readFile(log, 'utf8')).trim().split('\n').sort()).toEqual([
      'build',
      'check',
      'check',
      'check',
      'test',
      'test',
      'test',
    ]);
    expect(asked).toEqual([]);

    /* Negative controls: the release-machine half asks for the binding by name. */
    for (const args of [['deploy'], ['explain', '--node'], ['bundle']])
      expect(await refused(() => run(args))).toMatch(
        /^error: deployment-binding-missing: shop\/production is bound to no node on this machine \(.*\/deployments\/shop\/production\.json\); bind it: devkit bind production --node <ssh alias>\nNext: devkit bind production --node <ssh-alias>$/,
      );
    expect(asked).toEqual([]);
  }, 180_000);

  test('bind names the node explicitly, and explain --node shows what the node answers', async () => {
    const { root } = await checkout();
    const devkit = await kit();
    const { node, asked, targetRoot, appsRoot, envRoot } = await machine({
      profile: true,
    });
    const run = (args: string[]) =>
      runDevkitRelease({ cwd: root, program: RELEASE_CLI, args, devkit, node });

    expect(await refused(() => run(['bind', 'staging', '--node', 'self']))).toBe(
      'error: deployment-binding-environment-undeclared: shop releases the environment production, not staging: devkit bind production --node <ssh alias>\nNext: devkit explain',
    );
    const configDir = path.dirname(hostAppsPlatformPaths({ targetRoot }).profileFile);
    /* Nothing defaults to this machine: a bind that names no node writes nothing. */
    const unnamed = await captured(() => run(['bind', 'production']));
    expect(unnamed).toContain('bind: usage: devkit bind production --node <ssh alias>');
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
    expect(await readdir(configDir).catch(() => [])).not.toContain('deployments');
    for (const alias of ['first-alias', 'self'])
      await captured(() => run(['bind', 'production', '--node', alias]));
    expect(
      JSON.parse(
        await readFile(path.join(configDir, 'deployments/shop/production.json'), 'utf8'),
      ),
    ).toEqual({
      schema: 'deployment-binding/v1',
      project: 'shop',
      environment: 'production',
      node: 'self',
    });
    const history = await readdir(
      path.join(hostAppsPlatformPaths({ targetRoot }).stateRoot, 'node-policy-history'),
    );
    expect(
      history.filter((name) => name.endsWith('-deployments-shop-production.json')),
    ).toHaveLength(1);

    const deploymentRoot = path.join(appsRoot, 'shop-primary-production');
    const explained = JSON.parse(await captured(() => run(['explain', '--node'])));
    for (const field of NODE_FIELDS) expect(Object.hasOwn(explained, field)).toBe(false);
    expect(explained.nodeFacts).toEqual({
      node: 'self',
      schema: 'deployment-facts-read/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
      },
      deploymentRoot,
      appsRoot,
      facts: {
        repositoryRoot: path.join(deploymentRoot, 'repo.git'),
        environmentFile: path.join(envRoot, 'shop/production.env'),
        /* A node without a state root holds no registry, so it names the root it would issue. */
        runtimeRoot: deploymentRoot,
        productReleaseRegistryFile: path.join(
          deploymentRoot,
          'state/runtime/product-release-registry.json',
        ),
      },
    });
    /* Bound to an alias, the node is asked over SSH by that alias; `--local` asks it here. */
    await captured(() => run(['explain', '--node', '--local']));
    expect(asked).toEqual(['ssh:self', 'local']);
  }, 180_000);

  test('a node without a profile is refused by name with the command that writes it', async () => {
    const { root } = await checkout();
    const devkit = await kit();
    const { node } = await machine({ profile: false });
    const run = (args: string[]) =>
      runDevkitRelease({ cwd: root, program: RELEASE_CLI, args, devkit, node });
    await captured(() => run(['bind', 'production', '--node', 'self']));
    for (const args of [['explain', '--node'], ['first-host'], ['lock-file']])
      expect(await refused(() => run(args))).toMatch(
        /^error: node-profile-missing: this node holds no .*\/node-profile\.json; write it from the layout the node already uses: printf .* && node-policy write --file node-profile\.json\nNext: devkit node-policy write --file node-profile\.json$/,
      );
  }, 180_000);
});

describe('each half binds the project from its own side', () => {
  const managedApplicationRelease = defineManagedApplicationRelease(DECLARATION);

  test('deploy on the release machine carries the facts the bound node answered, and the engine on the node issues under its apps root', async () => {
    const { root } = await checkout();
    const { node, appsRoot, envRoot } = await machine({ profile: true });
    await captured(() =>
      runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot: root,
        args: ['bind', 'production', '--node', 'self'],
        node,
      }),
    );
    const deployed: ReleaseProject[] = [];
    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease },
      projectRoot: root,
      args: ['deploy', '--direct'],
      node,
      deps: {
        deploy: async (config) => {
          deployed.push(config.project);
          return null;
        },
        runPlace: async ({ action }) => action(),
      },
    });
    const deploymentRoot = path.join(appsRoot, 'shop-primary-production');
    expect(
      deployed.map((project) => ({
        sshHost: project.sshHost,
        runtimeRoot: project.runtimeRoot,
        repositoryRoot: project.repositoryRoot,
        environmentFile: project.environmentFile,
        registryFile: project.productRelease?.registryFile,
      })),
    ).toEqual([
      {
        sshHost: 'self',
        runtimeRoot: deploymentRoot,
        repositoryRoot: path.join(deploymentRoot, 'repo.git'),
        environmentFile: path.join(envRoot, 'shop/production.env'),
        registryFile: undefined,
      },
    ]);

    const engine: { project: ReleaseProject; args: string[] }[] = [];
    for (const args of [
      ['release-run', 'deploy', '--sha', 'a'.repeat(40)],
      ['lock-file'],
    ])
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot: root,
        args,
        node,
        deps: {
          engine: async (project, _root, engineArgs) => {
            engine.push({ project, args: engineArgs });
          },
        },
      });
    expect(
      engine.map(({ project, args }) => ({
        sshHost: project.sshHost,
        runtimeRoot: project.runtimeRoot,
        args,
      })),
    ).toEqual([
      {
        /* The node never holds the release machine's alias of itself. */
        sshHost: undefined,
        runtimeRoot: deploymentRoot,
        args: ['deploy', '--sha', 'a'.repeat(40), '--node-runtime-base', appsRoot],
      },
      { sshHost: undefined, runtimeRoot: deploymentRoot, args: ['lock-file'] },
    ]);
  }, 180_000);

  test('first-host --prepare on the node prepares the roots its profile places, and nothing elsewhere', async () => {
    const { root } = await checkout();
    const { node, appsRoot } = await machine({ profile: true });
    const output = await captured(() =>
      runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot: root,
        args: ['first-host', '--prepare'],
        node,
      }),
    );
    process.exitCode = 0;
    const readiness = JSON.parse(output);
    const deploymentRoot = path.join(appsRoot, 'shop-primary-production');
    expect(JSON.stringify(readiness)).toContain(deploymentRoot);
    expect((await stat(path.join(deploymentRoot, 'repo.git'))).isDirectory()).toBe(true);
    expect(JSON.stringify(readiness)).not.toContain('"/srv/');
  }, 180_000);
});
