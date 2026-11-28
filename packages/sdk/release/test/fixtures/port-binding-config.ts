import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { parseManagedPm2Apps } from '../../src/adapters/pm2-definition.ts';
import { snapshots as inspectPm2Snapshots } from '../../src/adapters/pm2-inspection.ts';
import type { ReleaseProcessSupervisor } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { ReleaseProcessSnapshotMapSchema } from '../../src/process/process-binding.ts';

export const PortBindingFixtureSchema = z.object({
  repositoryRoot: z.string(),
  publisherRoot: z.string(),
  runtimeRoot: z.string(),
  environmentFile: z.string(),
  snapshotsFile: z.string(),
  eventsFile: z.string(),
  nodeProfileFile: z.string(),
  pm2AppsFile: z.string().optional(),
  plan: ComponentReleasePlanSchema,
});
export function portBindingProject(config: z.infer<typeof PortBindingFixtureSchema>) {
  const snapshots = async () =>
    ReleaseProcessSnapshotMapSchema.parse(
      JSON.parse(await readFile(config.snapshotsFile, 'utf8')),
    );
  const supervisor: ReleaseProcessSupervisor = {
    id: 'port-fixture',
    inspect: async (context) =>
      config.pm2AppsFile
        ? inspectPm2Snapshots(
            context,
            parseManagedPm2Apps(
              context.project,
              JSON.parse(await readFile(config.pm2AppsFile, 'utf8')),
            ),
          )
        : snapshots(),
    plan: async (_context, input) =>
      Object.fromEntries(
        Object.keys(input.bindings).map((name) => [
          name,
          { action: 'reconcile', reason: 'target-binding-change' },
        ]),
      ),
    async activate(_context, input) {
      const after = Object.fromEntries(
        Object.entries(input.bindings).map(([name, binding]) => [
          name,
          {
            pid: process.pid,
            restartCount: 0,
            startedAt: 1,
            status: 'online',
            cwd: binding.releaseRoot,
            executable: path.join(binding.releaseRoot, 'build-output'),
            releaseSha: binding.sha,
            releaseRoot: binding.releaseRoot,
            releaseEnvironment: binding.releaseEnvironment,
            definitionCanonical: true,
          },
        ]),
      );
      await writeFile(config.snapshotsFile, JSON.stringify(after));
      await writeFile(config.eventsFile, 'activated');
      if (!input.sameRelease) await input.switchCurrent();
      return {
        actions: Object.fromEntries(
          Object.keys(after).map((name) => [name, 'reconcile']),
        ),
        after,
        observation: 'complete',
      };
    },
    assertHealthy: async () => {},
  };
  return defineReleaseProject({
    id: 'port-fixture',
    branch: 'main',
    sshHost: 'fixture',
    githubWorkflow: 'fixture.yml',
    repositoryRoot: config.repositoryRoot,
    runtimeRoot: config.runtimeRoot,
    environmentFile: config.environmentFile,
    environmentLink: '.env',
    deployment: { deploymentId: 'primary', environment: 'production' },
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    environmentNames: { ports: ['API_PORT', 'PORT'], database: [] },
    verificationReportFile: 'runtime/verification.json',
    attemptReportFile: 'runtime/attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
    stateDirectories: ['data', 'logs', 'runtime', 'build-cache'],
    retainedReleases: 2,
    lockWaitSeconds: 30,
    candidate: { ttlSeconds: 86400, identityFiles: ['bun.lock'] },
    runtime: {
      id: 'fixture',
      inspect: async () => ({
        name: 'bun',
        version: Bun.version,
        lockfileSha256: '0'.repeat(64),
      }),
      assertCurrent: async () => ({
        name: 'bun',
        version: Bun.version,
        lockfileSha256: '0'.repeat(64),
      }),
    },
    processSupervisor: supervisor,
    commands: {
      gates: { executable: 'bun', args: ['-e', 'void 0'] },
      install: { executable: 'bun', args: ['-e', 'void 0'] },
      build: { executable: 'bun', args: ['scripts/build.ts'] },
    },
    componentCommands: {
      gates: {
        'fixture-gate': {
          executable: 'bun',
          args: ['-e', 'void 0'],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: { 'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] } },
    },
    processes: [
      ['fixture-api', 'API_PORT'],
      ['fixture-web', 'PORT'],
    ].map(([name, variable]) => {
      if (!name || !variable) throw new Error('fixture role missing');
      return {
        name,
        cwd: '.',
        executable: 'build-output',
        outputs: ['build-output'],
        stateRootEnv: [],
        portEnv: [variable],
        logs: {
          out: `logs/${name}-out`,
          error: `logs/${name}-error`,
          combined: `logs/${name}-combined`,
        },
      };
    }),
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        ['api', 'fixture-api'],
        ['web', 'fixture-web'],
      ].map(([id, name]) => {
        if (!id || !name) throw new Error('fixture role missing');
        return {
          id,
          kind: 'pm2',
          processName: name,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        };
      }),
    },
    probes: [],
    runtimeErrorSignals: { errorLog: ['ReferenceError'], combinedLog: [] },
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  });
}
