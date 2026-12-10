import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  normalizeDeclaredRuntimeManifest,
  ProductionRuntimeManifestDeclarationSchema,
} from '../src/contract/runtime-manifest.ts';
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

test('a runner of its own asks what the deploy refuses once the local check passed', async () => {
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
  expect(localChecks).toBe(1);
  /* A local check that fails is the answer; the deploy questions are not asked over it. */
  await expect(
    runReleaseCheck({
      project,
      projectRoot: root,
      runnerEntrypoint: path.join(root, 'runner.ts'),
      localCheck: async () => {
        throw new Error('local check refused');
      },
    }),
  ).rejects.toThrow('local check refused');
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
