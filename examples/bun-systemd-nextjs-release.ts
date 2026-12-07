/**
 * Example: migrating a multi-process Next.js + API release from PM2 to systemd.
 *
 * Demonstrates both supported composition paths:
 * 1. `defineManagedApplicationRelease` with multi-role `runtimeStatePaths`, `dependsOn`,
 *    managed `systemd-journal-namespace` logs, and `systemdTargetBindingHandoff`.
 * 2. Lower-level `defineReleaseProject` + `createSystemdSupervisor` with explicit
 *    `DEFAULT_MANAGED_LOG_LIFECYCLE`, `dependsOn`, `runtimeStatePaths`, and
 *    `createSystemdTargetBindingHandoff`.
 *
 * Run: `bun examples/bun-systemd-nextjs-release.ts`
 */
import {
  createHttpProbe,
  defineManagedApplicationRelease,
  defineReleaseProject,
  httpAvailabilityMeasurement,
} from 'stitchdevkit/release';
import {
  createBunRuntimeAdapter,
  createSystemdSupervisor,
  createSystemdTargetBindingHandoff,
  DEFAULT_MANAGED_LOG_LIFECYCLE,
  observeSystemdStandbyUnits,
  type SystemdTargetBindingHandoff,
  type SystemdTrafficGeneration,
} from 'stitchdevkit/release/adapters';

function buildStandbyHandoff(
  standbyUnits: Readonly<Record<string, string>>,
  standbyPorts: Readonly<Record<string, string>>,
): SystemdTargetBindingHandoff {
  let traffic: SystemdTrafficGeneration = 'previous';
  return createSystemdTargetBindingHandoff({
    async startCandidate() {
      // Consumer starts standby systemd units bound to `context.process.releaseRoot` on `standbyPorts`.
    },
    async inspectCandidate(context) {
      return observeSystemdStandbyUnits({
        context,
        standbyUnits,
        standbyPorts,
      });
    },
    async assertCandidateReady() {
      // Consumer probes standby loopback health endpoints before traffic cutover.
    },
    async warmCandidate() {
      // Optional cache/JIT warmup on standby endpoints before switching traffic.
    },
    async switchTrafficToCandidate() {
      traffic = 'candidate';
    },
    async observeTraffic() {
      return traffic;
    },
    async assertServing() {
      // Consumer verifies the public edge serves the requested generation.
    },
    async assertFinalReady() {
      // Consumer probes canonical loopback endpoints after DevKit starts canonical units.
    },
    async switchTrafficToFinal() {
      traffic = 'final';
    },
    async restoreTraffic() {
      traffic = 'previous';
    },
    async cleanupCandidate() {
      // Consumer stops and cleans up standby candidate units.
    },
  });
}

const managedHandoff = buildStandbyHandoff(
  {
    'example-shop-api': 'example-shop-api-standby.service',
    'example-shop-web': 'example-shop-web-standby.service',
  },
  {
    API_PORT: '4901',
    WEB_PORT: '3901',
  },
);

/** Path 1: golden `defineManagedApplicationRelease` declaration with multi-role systemd. */
export const managedRelease = defineManagedApplicationRelease({
  application: {
    id: 'example-shop',
    entrypoint: '.next/standalone/server.js',
    inputs: ['src/**', 'package.json', 'bun.lock'],
    databaseInputs: ['prisma/migrations/**'],
    outputs: ['.next', 'dist'],
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    resourceBudget: { memoryMb: 512, cpuPercent: 100 },
    roles: [
      {
        id: 'api',
        entrypoint: 'dist/api.js',
        unit: 'example-shop-api.service',
        portEnvironmentName: 'API_PORT',
        readiness: {
          kind: 'http',
          url: 'http://127.0.0.1:4000/health',
          timeoutMs: 10_000,
        },
        runtimeStatePaths: ['dist/cache'],
      },
      {
        id: 'web',
        entrypoint: '.next/standalone/server.js',
        unit: 'example-shop-web.service',
        portEnvironmentName: 'WEB_PORT',
        readiness: {
          kind: 'http',
          url: 'http://127.0.0.1:3000/api/health',
          timeoutMs: 15_000,
        },
        runtimeStatePaths: ['.next/cache', '.next/server/route-cache'],
        dependsOn: ['api'],
      },
    ],
    runtime: {
      mode: 'systemd',
      runtimeRoot: '/srv/example-shop',
      environmentFile: '/etc/example-shop.env',
      unit: 'example-shop-api.service',
      launcher: '/usr/local/bin/bun',
      user: 'shopapp',
      group: 'shopapp',
      logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE,
      probe: {
        kind: 'http',
        url: 'http://127.0.0.1:4000/health',
        timeoutMs: 10_000,
      },
    },
  },
  project: {
    branch: 'main',
    sshHost: 'prod.example.invalid',
    githubWorkflow: 'deploy.yml',
    repositoryRoot: '/srv/example-shop/repo.git',
    stateDirectories: ['logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processActivation: {
      targetBindingStrategy: 'zero-downtime',
    },
    availabilityMeasurement: httpAvailabilityMeasurement({
      probeId: 'web-readiness',
      targets: [{ id: 'web-readiness', url: 'https://shop.example.invalid/api/health' }],
      sampleIntervalMs: 500,
      preWindowMs: 2_000,
      postWindowMs: 3_000,
      timeoutMs: 30_000,
      requestTimeoutMs: 700,
    }),
  },
  systemdTargetBindingHandoff: managedHandoff,
});

const rawHandoff = buildStandbyHandoff(
  {
    api: 'raw-shop-api-standby.service',
    web: 'raw-shop-web-standby.service',
  },
  {
    API_PORT: '4902',
    WEB_PORT: '3902',
  },
);

/** Path 2: lower-level `defineReleaseProject` + `createSystemdSupervisor`. */
export const rawProject = defineReleaseProject({
  id: 'raw-shop',
  branch: 'main',
  sshHost: 'prod.example.invalid',
  githubWorkflow: 'deploy.yml',
  repositoryRoot: '/srv/raw-shop/repo.git',
  runtimeRoot: '/srv/raw-shop',
  environmentFile: '/etc/raw-shop.env',
  environmentLink: '.env',
  verificationReportFile: 'runtime/verification.json',
  attemptReportFile: 'runtime/attempt.json',
  bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
  stateDirectories: ['logs', 'runtime'],
  retainedReleases: 3,
  lockWaitSeconds: 120,
  environmentNames: {
    required: [],
    ports: ['API_PORT', 'WEB_PORT'],
    database: [],
  },
  runtime: createBunRuntimeAdapter({
    packageFile: 'package.json',
    lockfile: 'bun.lock',
  }),
  processSupervisor: createSystemdSupervisor({
    processes: {
      api: {
        unit: 'raw-shop-api.service',
        boot: {
          launcher: '/usr/local/bin/bun',
          args: [],
          user: 'shopapp',
          group: 'shopapp',
          logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE,
          probe: {
            kind: 'http',
            url: 'http://127.0.0.1:4001/health',
            timeoutMs: 10_000,
          },
        },
      },
      web: {
        unit: 'raw-shop-web.service',
        boot: {
          launcher: '/usr/local/bin/bun',
          args: [],
          user: 'shopapp',
          group: 'shopapp',
          logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE,
          probe: {
            kind: 'http',
            url: 'http://127.0.0.1:3001/api/health',
            timeoutMs: 15_000,
          },
        },
      },
    },
    targetBindingHandoff: rawHandoff,
  }),
  processActivation: {
    targetBindingStrategy: 'zero-downtime',
  },
  availabilityMeasurement: httpAvailabilityMeasurement({
    probeId: 'public-web',
    targets: [{ id: 'public-web', url: 'https://raw-shop.example.invalid/api/health' }],
    sampleIntervalMs: 500,
    preWindowMs: 2_000,
    postWindowMs: 3_000,
    timeoutMs: 30_000,
    requestTimeoutMs: 700,
  }),
  observation: {
    enabled: true,
    deploymentId: 'primary',
    environment: 'production',
  },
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
      {
        id: 'api',
        kind: 'systemd',
        unit: 'raw-shop-api.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        resourceBudget: { memoryMb: 256, cpuPercent: 100 },
        operator: { app: 'raw-shop', process: 'api' },
      },
      {
        id: 'web',
        kind: 'systemd',
        unit: 'raw-shop-web.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        operator: { app: 'raw-shop', process: 'web' },
      },
    ],
  },
  commands: {
    gates: { executable: 'bun', args: ['run', 'check'] },
    install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
    build: { executable: 'bun', args: ['run', 'build'] },
  },
  candidate: { ttlSeconds: 600, identityFiles: ['bun.lock'] },
  runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
  processes: [
    {
      name: 'api',
      cwd: '.',
      executable: 'dist/api.js',
      outputs: ['dist'],
      runtimeStatePaths: ['dist/cache'],
      stateRootEnv: [],
      portEnv: ['API_PORT'],
      logs: {
        out: 'logs/api.out.log',
        error: 'logs/api.err.log',
        combined: 'logs/api.log',
      },
    },
    {
      name: 'web',
      cwd: '.',
      executable: '.next/standalone/server.js',
      outputs: ['.next'],
      runtimeStatePaths: ['.next/cache', '.next/server/route-cache'],
      dependsOn: ['api'],
      stateRootEnv: [],
      portEnv: ['WEB_PORT'],
      logs: {
        out: 'logs/web.out.log',
        error: 'logs/web.err.log',
        combined: 'logs/web.log',
      },
    },
  ],
  probes: [
    createHttpProbe({
      id: 'public-web',
      url: 'http://127.0.0.1:3001/api/health',
      expectedStatus: 200,
      phase: 'post-activation',
    }),
  ],
  recovery: {
    verificationFailure: {
      withoutDatabaseChanges: 'rollback',
      withDatabaseChanges: 'manual',
    },
  },
});

if (import.meta.main) {
  console.log(
    JSON.stringify(
      {
        managed: {
          id: managedRelease.project.id,
          processes: managedRelease.project.processes.map((entry) => ({
            name: entry.name,
            dependsOn: entry.dependsOn ?? [],
            runtimeStatePaths: entry.runtimeStatePaths,
          })),
          targetBindingHandoff:
            managedRelease.project.processSupervisor.capabilities?.targetBindingHandoff ??
            false,
        },
        raw: {
          id: rawProject.id,
          processes: rawProject.processes.map((entry) => ({
            name: entry.name,
            dependsOn: entry.dependsOn ?? [],
            runtimeStatePaths: entry.runtimeStatePaths,
          })),
          targetBindingHandoff:
            rawProject.processSupervisor.capabilities?.targetBindingHandoff ?? false,
        },
      },
      null,
      2,
    ),
  );
}
