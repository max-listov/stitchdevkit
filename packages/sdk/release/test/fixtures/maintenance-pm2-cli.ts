import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createPm2Supervisor } from '../../src/adapters/pm2.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { createJsonProbe } from '../../src/index.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import { runReleaseEngineCli } from '../../src/runner/runner.ts';
import {
  MAINTENANCE_PM2_NAMES,
  MaintenancePm2ConfigSchema,
  MaintenancePm2StateSchema,
} from './maintenance-pm2-config.ts';
import { createMaintenancePm2Database } from './maintenance-pm2-database.ts';

const HTTP_DEADLINE_MS = 450;

const configFile = Bun.env.DEVKIT_FIXTURE_CONFIG;
if (!configFile) throw new Error('Fixture config is required');
const config = MaintenancePm2ConfigSchema.parse(
  JSON.parse(await readFile(configFile, 'utf8')),
);
const stateRoot = path.join(config.runtimeRoot, 'state');
const state = async () =>
  MaintenancePm2StateSchema.parse(JSON.parse(await readFile(config.stateFile, 'utf8')));
const event = async (value: string) => appendFile(config.eventsFile, `${value}\n`);
const currentSha = process.argv[process.argv.indexOf('--sha') + 1];
const candidate = currentSha !== config.oldSha;
const nativeSupervisor = createPm2Supervisor(
  config.fault === 'lifecycle'
    ? {
        applicationLifecycle: {
          timeoutMs: 5000,
          async prepare(request) {
            await event(`prepare:${request.activation.sha}:${request.processName}`);
          },
        },
      }
    : {},
);
const supervisor = {
  ...nativeSupervisor,
  async activate(...args: Parameters<typeof nativeSupervisor.activate>) {
    if (candidate && config.fault === 'post-sql') {
      await event('post-sql-refusal');
      throw new ProcessActivationFailure('fixture refusal before candidate start', {
        actions: args[1].actions,
        after: await nativeSupervisor.inspect(args[0]),
        observation: 'complete',
        operations: [],
        progress: {
          predecessorStop: 'attempted',
          candidateStart: 'not-attempted',
          currentSwitch: 'not-attempted',
          activationCompleted: false,
        },
      });
    }
    await event('activate');
    return nativeSupervisor.activate(...args);
  },
};
if (config.fault === 'legacy-boundary') {
  delete supervisor.admitMaintenance;
  delete supervisor.quiesceMaintenance;
  delete supervisor.assertMaintenanceQuiesced;
}
const processes = MAINTENANCE_PM2_NAMES.map((name) => ({
  name,
  cwd: '.',
  executable: name === 'maintenance-web' ? 'web/start.js' : 'backend.js',
  interpreter: Bun.env.DEVKIT_FIXTURE_BUN ?? process.execPath,
  args: [
    String(name === 'maintenance-web' ? config.webPort : config.backendPort),
    config.loopback,
  ],
  outputs: [name === 'maintenance-web' ? 'web' : 'backend.js'],
  stateRootEnv: [],
  stopTimeoutMs:
    name === 'maintenance-web'
      ? 6000
      : candidate && config.fault === 'short-timeout'
        ? 2000
        : 500,
  ...(name === 'maintenance-web'
    ? {
        runtimeStatePaths: ['web/.next/cache', 'web/.next/server/route-cache'],
        dependsOn: ['maintenance-backend'],
        ...(candidate
          ? {
              stopExitPolicy: { kind: 'signal-exit-code', codes: [130] } satisfies {
                kind: 'signal-exit-code';
                codes: 130[];
              },
            }
          : {}),
      }
    : {}),
  logs: {
    out: `logs/${name}.out`,
    error: `logs/${name}.err`,
    combined: `logs/${name}.combined`,
  },
}));
const adoption = candidate
  ? z
      .object({
        runtimeGenerations: z.record(z.string(), z.object({ digest: z.string() })),
      })
      .parse(
        JSON.parse(
          await readFile(
            path.join(config.runtimeRoot, 'releases', config.oldSha, '.release.json'),
            'utf8',
          ),
        ),
      ).runtimeGenerations['maintenance-web']
  : undefined;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  error() {
    return new Response('Fixture runtime is unavailable', { status: 503 });
  },
  async fetch(request) {
    const isPublic = new URL(request.url).pathname === '/public';
    if (isPublic && (await state()).surface === 'active')
      return new Response('maintenance', { status: 503 });
    const [backend, web] = await Promise.all([
      fetch(`http://${config.loopback}:${config.backendPort}`, {
        signal: AbortSignal.timeout(HTTP_DEADLINE_MS),
      }),
      fetch(`http://${config.loopback}:${config.webPort}/api/identity`, {
        signal: AbortSignal.timeout(HTTP_DEADLINE_MS),
      }),
    ]);
    const identity = z.object({ sha: z.string() }).parse(await web.json());
    const backendIdentity = z
      .object({ sha: z.string(), rows: z.number() })
      .parse(await backend.json());
    if (
      !backend.ok ||
      !web.ok ||
      backendIdentity.sha !== identity.sha ||
      backendIdentity.rows !== 2
    )
      return new Response('wrong runtime', { status: 503 });
    await event(`${isPublic ? 'public' : 'protected'}:${identity.sha}`);
    return Response.json({ status: 'ready', release: identity.sha });
  },
});
await mkdir(stateRoot, { recursive: true });
const project = defineReleaseProject({
  id: 'maintenance-pm2-fixture',
  branch: 'main',
  sshHost: 'fixture',
  githubWorkflow: 'fixture.yml',
  repositoryRoot: config.repositoryRoot,
  runtimeRoot: config.runtimeRoot,
  environmentFile: config.environmentFile,
  environmentLink: '.env',
  verificationReportFile: 'runtime/verification.json',
  attemptReportFile: 'runtime/attempt.json',
  bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
  stateDirectories: ['data', 'logs', 'runtime', 'build-cache'],
  retainedReleases: 3,
  lockWaitSeconds: 30,
  candidate: { ttlSeconds: 3600, identityFiles: ['package.json', 'bun.lock'] },
  runtime: {
    id: 'fixture-runtime',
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
  processActivation: {
    targetBindingStrategy: 'disruptive',
    ...(candidate && adoption
      ? {
          predecessorStopPolicyAdoptions: [
            {
              processName: 'maintenance-web',
              sha: config.fault === 'wrong-adoption' ? 'f'.repeat(40) : config.oldSha,
              generationDigest:
                config.fault === 'wrong-generation' ? 'f'.repeat(64) : adoption.digest,
              policy: { kind: 'signal-exit-code', codes: [130] },
            },
          ],
        }
      : {}),
  },
  commands: {
    gates: { executable: 'bun', args: ['-e', 'void 0'] },
    install: { executable: 'bun', args: ['-e', 'void 0'] },
    build: { executable: 'bun', args: ['scripts/build.ts', config.eventsFile] },
  },
  componentCommands: {
    gates: {
      'fixture-gate': {
        executable: 'bun',
        args: ['-e', `await Bun.write(Bun.stdout,'gates checked')`],
        phase: 'validate',
        dependsOn: [],
      },
    },
    builds: {
      'fixture-build': {
        executable: 'bun',
        args: ['scripts/build.ts', config.eventsFile],
      },
    },
  },
  processes,
  database: createMaintenancePm2Database(config, candidate, nativeSupervisor),
  availabilityMeasurement: {
    probeId: 'public',
    // A sample must be allowed to classify its 450 ms HTTP deadline. The
    // measured evidence honestly records 500 ms resolution under suite load.
    sampleIntervalMs: 500,
    preWindowMs: 100,
    postWindowMs: 100,
    timeoutMs: 45000,
    async sample() {
      try {
        const response = await fetch(new URL('/public', server.url), {
          signal: AbortSignal.timeout(HTTP_DEADLINE_MS),
        });
        return response.ok
          ? 'ready'
          : { status: 'unready', reason: `Public fixture HTTP ${response.status}` };
      } catch {
        return { status: 'unready', reason: 'Public fixture listener unavailable' };
      }
    },
  },
  probes: [
    createJsonProbe({
      id: 'local',
      url: new URL('/local', server.url).href,
      phase: 'post-activation',
      expectedStatus: 200,
      releasePath: 'release',
      equals: { status: 'ready' },
      retry: {
        maxAttempts: 5,
        backoffMs: [500, 1000, 1500, 2000],
        budgetMs: 15000,
      },
      temporaryStatuses: [500, 503],
    }),
    createJsonProbe({
      id: 'public',
      url: new URL('/public', server.url).href,
      phase: 'public',
      expectedStatus: 200,
      releasePath: 'release',
      equals: { status: 'ready' },
      dependsOn: ['local'],
    }),
  ],
  runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
  recovery: {
    verificationFailure: {
      withoutDatabaseChanges: 'rollback',
      withDatabaseChanges: 'manual',
    },
  },
});
try {
  await runReleaseEngineCli(project, config.publisherRoot, process.argv.slice(2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  server.stop(true);
}
