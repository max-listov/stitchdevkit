import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { bindReleaseProject, repositoryHalf } from '../src/contract/project.ts';
import {
  nodePolicyDirectory,
  readThisNodeDeploymentFacts,
} from '../src/deployment/node-facts.ts';
import { deploymentBindingRelativePath } from '../src/node/policy/deployment-binding-contract.ts';
import { releaseMachineProject } from '../src/release/project-node-binding.ts';
import { assertBoundToThisNode } from '../src/runner/runner-node-facts-check.ts';
import { askNodeDeploymentFacts, type NodeAsk } from '../src/transports/node-ask.ts';
import type { SshAgentPolicy } from '../src/transports/target-ssh.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { portableVariant } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const DEPLOYMENT: Pick<ReleaseObservationIdentity, 'deploymentId' | 'environment'> = {
  deploymentId: 'primary',
  environment: 'production',
};

/** A node under a scratch root, with the profile it places deployments by. */
async function nodeRoot(): Promise<string> {
  const root = await tempRoot('bound-node-');
  await mkdir(nodePolicyDirectory(root), { recursive: true });
  await writeNodeSettings(nodePolicyDirectory(root), {
    'apps-root': path.join(root, 'srv'),
    'env-root': path.join(root, 'etc'),
  });
  return root;
}

async function boundTo(root: string) {
  const declared = portableVariant({ deployment: DEPLOYMENT });
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: declared.id,
    ...DEPLOYMENT,
  };
  const answer = await readThisNodeDeploymentFacts({
    identity,
    environmentLink: declared.environmentLink,
    targetRoot: root,
  });
  return { project: bindReleaseProject(declared, answer.facts), answer };
}

test('a bound project bound again keeps no root or host of its previous binding', async () => {
  const declared = portableVariant(
    { deployment: DEPLOYMENT },
    { runtimeRoot: '/declared/root' },
  );
  const rebound = bindReleaseProject(declared, {
    repositoryRoot: '/node/apps/shop/repo.git',
    environmentFile: '/node/etc/shop/production.env',
    productReleaseRegistryFile:
      '/node/apps/shop/state/runtime/product-release-registry.json',
  });
  expect(Object.hasOwn(rebound, 'runtimeRoot')).toBe(false);
  expect(Object.hasOwn(rebound, 'sshHost')).toBe(false);
  expect(rebound.repositoryRoot).toBe('/node/apps/shop/repo.git');
});

test('a runner refuses facts its own node does not answer, and runs facts it does', async () => {
  const here = await nodeRoot();
  const elsewhere = await nodeRoot();
  const local = await boundTo(here);
  await assertBoundToThisNode({
    project: local.project,
    nodeRuntimeBase: local.answer.appsRoot,
    nodeStateRoot: undefined,
    targetRoot: here,
  });
  const foreign = await boundTo(elsewhere);
  await expect(
    assertBoundToThisNode({
      project: foreign.project,
      nodeRuntimeBase: foreign.answer.appsRoot,
      nodeStateRoot: undefined,
      targetRoot: here,
    }),
  ).rejects.toThrow(
    `node-facts-foreign: this release was bound to facts this node does not answer (the apps root ${foreign.answer.appsRoot}, this node: ${local.answer.appsRoot};`,
  );
  /* A node that sets nothing answers with the layout of a new one, which is not where this one runs. */
  await expect(
    assertBoundToThisNode({
      project: local.project,
      nodeRuntimeBase: local.answer.appsRoot,
      nodeStateRoot: undefined,
      targetRoot: await tempRoot('bare-node-'),
    }),
  ).rejects.toThrow('this node: /srv;');
  /* A project nobody bound to a node's answer carries no apps root, and is not judged. */
  await assertBoundToThisNode({
    project: foreign.project,
    nodeRuntimeBase: undefined,
    nodeStateRoot: undefined,
    targetRoot: here,
  });
});

test('a runner on one node, handed a binding another node answered, refuses before its engine writes there', async () => {
  const here = await nodeRoot();
  const elsewhere = await nodeRoot();
  const run = await runProcess(
    [
      process.execPath,
      path.join(import.meta.dir, 'fixtures/runner-bound-elsewhere.ts'),
      elsewhere,
    ],
    here,
    { timeoutMs: 120_000, environmentWith: { DEVKIT_NODE_ROOT: here } },
  );
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(
    `node-facts-foreign: this release was bound to facts this node does not answer (the apps root ${path.join(elsewhere, 'srv')}, this node: ${path.join(here, 'srv')};`,
  );
  /* Unchecked, the engine lays the deployment out under the other node's apps root. */
  expect(existsSync(path.join(elsewhere, 'srv'))).toBe(false);
  expect(existsSync(path.join(here, 'srv'))).toBe(false);
});

test('a bound node is asked for its facts with the agent policy the declaration states, on the ssh command line', async () => {
  const root = await nodeRoot();
  const declared = portableVariant({ deployment: DEPLOYMENT });
  const binding = path.join(
    nodePolicyDirectory(root),
    deploymentBindingRelativePath({
      project: declared.id,
      environment: DEPLOYMENT.environment,
    }),
  );
  await mkdir(path.dirname(binding), { recursive: true });
  await writeFile(
    binding,
    JSON.stringify({
      schema: 'deployment-binding/v1',
      project: declared.id,
      environment: DEPLOYMENT.environment,
      node: 'bound-node',
    }),
  );
  const asked: NodeAsk[] = [];
  const agents: (SshAgentPolicy | undefined)[] = ['none', undefined];
  for (const sshAgent of agents)
    await releaseMachineProject({
      project: repositoryHalf(
        portableVariant({ deployment: DEPLOYMENT, ...(sshAgent ? { sshAgent } : {}) }),
      ),
      projectRoot: root,
      local: false,
      context: {
        targetRoot: root,
        askNode: async (request) => {
          asked.push(request.node);
          return readThisNodeDeploymentFacts({
            identity: request.identity,
            environmentLink: request.environmentLink,
            targetRoot: root,
          });
        },
      },
    });
  expect(asked).toEqual([
    { mode: 'ssh', sshHost: 'bound-node', sshAgent: 'none' },
    { mode: 'ssh', sshHost: 'bound-node' },
  ]);
  /* And the policy the binding carries is the one the ssh command line states. */
  const { answer } = await boundTo(root);
  const argvFile = path.join(root, 'ssh-argv');
  const ssh = path.join(root, 'ssh');
  await writeFileExactMode(
    ssh,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\nprintf '%s\\n' ${JSON.stringify(JSON.stringify(answer))}\n`,
    { mode: 0o755 },
  );
  const sshArgv = async (node: NodeAsk) => {
    await askNodeDeploymentFacts({
      identity: answer.identity,
      environmentLink: '.env',
      node,
      cwd: root,
      ssh,
    });
    return (await readFile(argvFile, 'utf8')).split('\n');
  };
  expect(
    await sshArgv({ mode: 'ssh', sshHost: 'bound-node', sshAgent: 'none' }),
  ).toContain('IdentityAgent=none');
  expect(await sshArgv({ mode: 'ssh', sshHost: 'bound-node' })).not.toContain(
    'IdentityAgent=none',
  );
});
