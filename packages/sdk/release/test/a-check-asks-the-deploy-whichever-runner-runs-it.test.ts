import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  normalizeDeclaredRuntimeManifest,
  ProductionRuntimeManifestDeclarationSchema,
} from '../src/contract/runtime-manifest.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { deploymentBindingRelativePath } from '../src/node/policy/deployment-binding-contract.ts';
import { runReleaseCheck } from '../src/release/check.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

const runtimeManifest = normalizeDeclaredRuntimeManifest(
  ProductionRuntimeManifestDeclarationSchema.parse({
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        id: 'bot',
        kind: 'systemd',
        unit: `${portableProject.processes[0]?.name ?? 'missing'}.service`,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      },
    ],
  }),
  portableProject.id,
);

async function rootWithPassport(domain: unknown): Promise<string> {
  const root = await tempRoot('release-check-runner-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'owner/bot' }, domain }),
  );
  return root;
}

const project = {
  ...portableProject,
  deployment: { deploymentId: 'primary', environment: 'production' },
  environmentNames: { required: [], ports: [], database: [] },
  processes: portableProject.processes.map((entry) => ({ ...entry, portEnv: [] })),
  database: undefined,
  runtimeManifest,
};

test('a runner of its own asks what the deploy refuses before it builds the local candidate', async () => {
  const root = await rootWithPassport({});
  let localChecks = 0;
  await expect(
    runReleaseCheck({
      project,
      projectRoot: root,
      runnerEntrypoint: path.join(root, 'runner.ts'),
      localCheck: async () => {
        localChecks += 1;
      },
    }),
  ).rejects.toThrow('application-passport-incomplete');
  /* The tree refused in seconds, so the minutes of the candidate build were never spent. */
  expect(localChecks).toBe(0);
});

test('a site placed on a role that reads no port is refused before the tag', async () => {
  const root = await rootWithPassport({
    sites: [
      {
        domain: 'hook.example.app',
        environment: 'production',
        target: 'bot',
      },
    ],
    placement: { ports: { notApplicable: 'the declaration reads no port' } },
  });
  await expect(
    runReleaseCheck({
      project,
      projectRoot: root,
      runnerEntrypoint: path.join(root, 'runner.ts'),
      localCheck: async () => {},
    }),
  ).rejects.toThrow(
    'runtime-placement-unreadable-role: the passport places hook.example.app on bot in production',
  );
});

test('a tree the deploy accepts goes on to the local candidate, whose refusal is the answer', async () => {
  const root = await tempRoot('release-check-runner-');
  await writeFile(path.join(root, 'runner.ts'), 'console.log("runner");\n');
  const order: string[] = [];
  await expect(
    runReleaseCheck({
      project: { ...project, runtimeManifest: undefined },
      projectRoot: root,
      runnerEntrypoint: path.join(root, 'runner.ts'),
      localCheck: async () => {
        order.push('local');
        throw new Error('local check refused');
      },
    }),
  ).rejects.toThrow('local check refused');
  expect(order).toEqual(['local']);
});

test('a check says whose execution capability it prints and which node the deployment is bound to', async () => {
  const root = await tempRoot('release-check-runner-');
  const machine = await tempRoot('release-check-machine-');
  await writeFile(path.join(root, 'runner.ts'), 'console.log("runner");\n');
  const file = path.join(
    nodePolicyDirectory(machine),
    deploymentBindingRelativePath({ project: project.id, environment: 'production' }),
  );
  const said = async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...values: unknown[]) => {
      lines.push(values.map(String).join(' '));
    };
    try {
      await runReleaseCheck({
        project: { ...project, runtimeManifest: undefined },
        projectRoot: root,
        runnerEntrypoint: path.join(root, 'runner.ts'),
        localCheck: async () => {},
        binding: { targetRoot: machine },
      });
    } finally {
      console.log = original;
    }
    return lines.filter((line) => line.includes('execution capability below'));
  };
  expect(await said()).toEqual([
    `→ execution capability below is this host's; ${project.id}/production is bound to no node on this machine yet`,
  ]);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify({ schema: 'deployment-binding/v1', project: project.id, environment: 'production', node: 'node-b' })}\n`,
  );
  expect(await said()).toEqual([
    `→ execution capability below is this host's; ${project.id}/production is bound to node node-b, which builds the release, and devkit deploy reads that node's capability there`,
  ]);
  /* An invalid binding is not passed over: the check refuses it as the deploy would. */
  await writeFile(file, '{"schema":"deployment-binding/v1"}\n');
  await expect(said()).rejects.toThrow('deployment-binding-invalid');
});
