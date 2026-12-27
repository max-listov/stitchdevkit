import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  nodePolicyDirectory,
  resolveReleaseNodeFacts,
} from '../src/deployment/node-facts.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { deploymentLayoutRecordFile } from '../src/deployment/running-layout.ts';
import {
  createReleaseLayout,
  ensureReleaseDirectories,
  linkReleaseEnvironment,
  type ReleaseLayout,
} from '../src/engine/layout.ts';
import { addReleaseWorktree } from '../src/engine/release-tree.ts';
import { activationCurrent } from '../src/engine/stages/activation-current.ts';
import type { NodeProfile } from '../src/node/settings/node-profile.ts';
import { initializeProductReleaseRegistry } from '../src/product/product-release-registry.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

/*
 * A node answers what a deployment it runs was released with, from the layout the engine left,
 * and places by its profile only what does not run yet. Every layout here is made by the engine's
 * own functions — the worktree, the environment link, the `current` switch, the record — never by
 * hand, because a hand-made layout proves only what its author believed the engine does.
 */

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/apps/cli.ts');
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

interface Node {
  root: string;
  nodeRoot: string;
  stateRoot: string;
  profile: NodeProfile;
}

async function node(): Promise<Node> {
  const root = await tempRoot('running-layout-');
  const nodeRoot = path.join(root, 'node');
  const profile: NodeProfile = {
    appsRoot: path.join(root, 'srv'),
    envRoot: path.join(root, 'etc'),
  };
  await mkdir(nodePolicyDirectory(nodeRoot), { recursive: true });
  await writeNodeSettings(nodePolicyDirectory(nodeRoot), {
    'apps-root': path.join(root, 'srv'),
    'env-root': path.join(root, 'etc'),
  });
  const stateRoot = path.join(root, 'state');
  await mkdir(stateRoot, { recursive: true });
  return { root, nodeRoot, stateRoot, profile };
}

/**
 * A deployment the engine released at `runtimeRoot`: its own repository, a worktree release, the
 * link a source build gets (a portable artifact gets none), and `current` switched to it.
 * `engine: 'previous'` takes the record away, as a release by an engine that wrote none left it.
 */
async function released(input: {
  root: string;
  runtimeRoot: string;
  repository: string;
  environmentFile: string;
  build: 'source' | 'portable-artifact';
  engine: 'this' | 'previous';
}): Promise<void> {
  const work = path.join(input.root, `work-${path.basename(input.runtimeRoot)}`);
  await mkdir(work, { recursive: true });
  await git(work, 'init', '-q', '-b', 'main');
  await writeFile(path.join(work, 'package.json'), '{}\n');
  await git(work, 'add', '.');
  await commit(work, 'release');
  const sha = await git(work, 'rev-parse', 'HEAD');
  const repositoryRoot = path.join(input.runtimeRoot, input.repository);
  await mkdir(input.runtimeRoot, { recursive: true });
  await git(input.root, 'clone', '-q', '--bare', work, repositoryRoot);
  await mkdir(path.dirname(input.environmentFile), { recursive: true });
  await writeFile(input.environmentFile, 'A=1\n', { mode: 0o600 });
  /*
   * The fields the layout reads; a release's options carry them from the bound project. The rest of
   * the options are not the subject, so they are handed over as an untyped caller would.
   */
  const layout: ReleaseLayout = Reflect.apply(createReleaseLayout, undefined, [
    {
      sha,
      project: {
        repositoryRoot,
        runtimeRoot: input.runtimeRoot,
        environmentFile: input.environmentFile,
        environmentLink: '.env',
        processes: [{ name: 'api' }],
        stateDirectories: [],
        attemptReportFile: 'runtime/attempt.json',
        bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
      },
    },
  ]);
  await ensureReleaseDirectories(layout);
  await addReleaseWorktree({
    repositoryRoot,
    releaseRoot: layout.releaseRoot,
    sha,
    sparse: null,
  });
  if (input.build === 'source') await linkReleaseEnvironment(layout);
  await activationCurrent(layout, sha, null).switchCurrent();
  if (input.engine === 'previous')
    await rm(deploymentLayoutRecordFile(input.runtimeRoot));
}

const ask = (n: Node) =>
  resolveReleaseNodeFacts({
    identity: IDENTITY,
    environmentLink: '.env',
    nodeProfile: n.profile,
    stateRoot: n.stateRoot,
  });

describe('a running deployment keeps the layout its engine made', () => {
  test('a source build released by the previous engine keeps its environment file and its repository', async () => {
    const n = await node();
    const runtimeRoot = path.join(n.profile.appsRoot, 'shop');
    await assignDeploymentRoot({
      stateRoot: n.stateRoot,
      identity: IDENTITY,
      declaredRoot: runtimeRoot,
    });
    const environmentFile = path.join(n.profile.envRoot, 'shop/env');
    await released({
      root: n.root,
      runtimeRoot,
      repository: 'repository.git',
      environmentFile,
      build: 'source',
      engine: 'previous',
    });
    const answer = await ask(n);
    expect(answer.facts.environmentFile).toBe(environmentFile);
    expect(answer.facts.repositoryRoot).toBe(path.join(runtimeRoot, 'repository.git'));
    expect(answer.facts.runtimeRoot).toBe(runtimeRoot);
    /* The profile's place for a new deployment is not written for a running one. */
    expect(
      await lstatOrNull(path.join(n.profile.envRoot, 'shop/production.env')),
    ).toBeNull();
  }, 120_000);

  test('a registry a declaration once named elsewhere is the one it keeps publishing into', async () => {
    const n = await node();
    const runtimeRoot = path.join(n.profile.appsRoot, 'shop');
    await assignDeploymentRoot({
      stateRoot: n.stateRoot,
      identity: IDENTITY,
      declaredRoot: runtimeRoot,
    });
    await released({
      root: n.root,
      runtimeRoot,
      repository: 'repo.git',
      environmentFile: path.join(n.profile.envRoot, 'shop/env'),
      build: 'source',
      engine: 'previous',
    });
    const named = path.join(runtimeRoot, 'state/runtime/product-releases.json');
    await initializeProductReleaseRegistry(named);
    expect((await ask(n)).facts.productReleaseRegistryFile).toBe(named);
    /* Two registries are a question for the operator, not a choice for the node. */
    await initializeProductReleaseRegistry(
      path.join(runtimeRoot, 'state/runtime/product-releases-copy.json'),
    );
    await expect(ask(n)).rejects.toThrow('holds more than one product registry');
  }, 120_000);

  test('a portable artifact has no link: the record this engine writes names its file', async () => {
    const n = await node();
    const runtimeRoot = path.join(n.profile.appsRoot, 'shop');
    await assignDeploymentRoot({
      stateRoot: n.stateRoot,
      identity: IDENTITY,
      declaredRoot: runtimeRoot,
    });
    const environmentFile = path.join(runtimeRoot, 'runtime.env');
    await released({
      root: n.root,
      runtimeRoot,
      repository: 'repo.git',
      environmentFile,
      build: 'portable-artifact',
      engine: 'this',
    });
    expect((await ask(n)).facts.environmentFile).toBe(environmentFile);
  }, 120_000);

  test('a portable artifact the previous engine released is refused with the command that records its file, and answers after it', async () => {
    const n = await node();
    const runtimeRoot = path.join(n.profile.appsRoot, 'shop');
    await assignDeploymentRoot({
      stateRoot: n.stateRoot,
      identity: IDENTITY,
      declaredRoot: runtimeRoot,
    });
    const environmentFile = path.join(runtimeRoot, 'runtime.env');
    await released({
      root: n.root,
      runtimeRoot,
      repository: 'repo.git',
      environmentFile,
      build: 'portable-artifact',
      engine: 'previous',
    });
    await expect(ask(n)).rejects.toThrow(
      'deployment-environment-unrecorded: shop/primary/production runs from',
    );
    await expect(ask(n)).rejects.toThrow(
      'apps deployment-layout shop primary production --environmentFile <file>',
    );
    expect(
      await lstatOrNull(path.join(n.profile.envRoot, 'shop/production.env')),
    ).toBeNull();
    await writeFile(
      path.join(nodePolicyDirectory(n.nodeRoot), 'profile.json'),
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'layout-node',
        environment: 'production',
        stateRoot: n.stateRoot,
      }),
    );
    const recorded = await runProcess(
      [
        process.execPath,
        CLI,
        'deployment-layout',
        'shop',
        'primary',
        'production',
        '--environmentFile',
        environmentFile,
        '--json',
      ],
      n.root,
      { environmentWith: { DEVKIT_NODE_ROOT: n.nodeRoot } },
    );
    expect(recorded.exitCode).toBe(0);
    expect(JSON.parse(recorded.stdout).facts.environmentFile).toBe(environmentFile);
    expect((await ask(n)).facts.environmentFile).toBe(environmentFile);
  }, 120_000);

  test('a deployment that does not run yet is placed by the profile', async () => {
    const n = await node();
    const answer = await ask(n);
    expect(answer.deploymentRoot).toBe(
      path.join(n.profile.appsRoot, 'shop-primary-production'),
    );
    expect(answer.facts.environmentFile).toBe(
      path.join(n.profile.envRoot, 'shop/production.env'),
    );
    expect(Object.hasOwn(answer.facts, 'runtimeRoot')).toBe(false);
  });
});

describe('a running root the registry does not hold', () => {
  test('is taken as it is, at the place a declaration named before roots were issued', async () => {
    const n = await node();
    const runtimeRoot = path.join(n.profile.appsRoot, 'shop');
    const environmentFile = path.join(n.profile.envRoot, 'shop/env');
    await released({
      root: n.root,
      runtimeRoot,
      repository: 'repo.git',
      environmentFile,
      build: 'source',
      engine: 'previous',
    });
    const answer = await ask(n);
    expect(answer.deploymentRoot).toBe(runtimeRoot);
    /* Named, so the engine registers this root as declared rather than issuing a new one. */
    expect(answer.facts.runtimeRoot).toBe(runtimeRoot);
    expect(answer.facts.environmentFile).toBe(environmentFile);
  }, 120_000);

  test('is not looked for when the registry holds the deployment elsewhere', async () => {
    const n = await node();
    const registered = path.join(n.root, 'elsewhere/shop');
    await mkdir(path.join(n.profile.appsRoot, 'shop'), { recursive: true });
    await mkdir(path.join(n.profile.appsRoot, 'shop-primary-production'), {
      recursive: true,
    });
    await assignDeploymentRoot({
      stateRoot: n.stateRoot,
      identity: IDENTITY,
      declaredRoot: registered,
    });
    const answer = await ask(n);
    expect(answer.deploymentRoot).toBe(registered);
    expect(answer.facts.runtimeRoot).toBe(registered);
  });

  test('is refused by name when the issued place exists beside it', async () => {
    const n = await node();
    await mkdir(path.join(n.profile.appsRoot, 'shop'), { recursive: true });
    await mkdir(path.join(n.profile.appsRoot, 'shop-primary-production'), {
      recursive: true,
    });
    await expect(ask(n)).rejects.toThrow(
      'deployment-root-ambiguous: shop/primary/production is in no registry entry of this node',
    );
  });

  test('is not taken when another deployment owns it', async () => {
    const n = await node();
    const conventional = path.join(n.profile.appsRoot, 'shop');
    await mkdir(conventional, { recursive: true });
    await assignDeploymentRoot({
      stateRoot: n.stateRoot,
      identity: { ...IDENTITY, environment: 'staging' },
      declaredRoot: conventional,
    });
    const answer = await ask(n);
    expect(answer.deploymentRoot).toBe(
      path.join(n.profile.appsRoot, 'shop-primary-production'),
    );
  });
});
