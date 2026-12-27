import { createBunRuntimeAdapter } from '../../src/adapters/bun-runtime.ts';
import { createCommandMigrationAdapter } from '../../src/adapters/command-migrations.ts';
import { createSystemdSupervisor } from '../../src/adapters/systemd.ts';
import type { ReleaseNodeFacts } from '../../src/contract/node-facts-schema.ts';
import {
  bindReleaseProject,
  defineReleaseProject,
  type ReachableReleaseProject,
  type RepositoryReleaseProjectInput,
  reachableReleaseProject,
} from '../../src/contract/project.ts';
import { createChromiumPageProbe } from '../../src/probes/chromium.ts';
import { createHttpProbe, createJsonProbe } from '../../src/probes/http.ts';
import { createSocketIoProbe } from '../../src/probes/socket-io.ts';
import { createTelegramProbe } from '../../src/probes/telegram.ts';
import { createCorsProbe, createNextAssetProbe } from '../../src/probes/web.ts';

/*
 * This fixture is also copied into a consumer of the packed archive, so it reaches only the public
 * surface: the repository half is defined, then bound to what its node answers and reached by the
 * alias its binding names, the way a library caller of `deployProject` does it.
 */

/** The node the portable project is released to, and what that node answers for it. */
const PORTABLE_NODE = 'production-host';
export const portableNodeFacts = {
  repositoryRoot: '/srv/example-service/repository.git',
  runtimeRoot: '/srv/example-service',
  environmentFile: '/etc/example-service/environment',
  productReleaseRegistryFile:
    '/srv/example-service/state/runtime/product-release-registry.json',
} satisfies ReleaseNodeFacts;

export const portableRepository = defineReleaseProject({
  id: 'example-service',
  branch: 'main',
  githubWorkflow: 'deploy.yml',
  environmentLink: '.env',
  verificationReportFile: 'runtime/last-release-verification.json',
  attemptReportFile: 'runtime/last-release-attempt.json',
  bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',
  stateDirectories: ['data', 'runtime', 'logs', 'build-cache'],
  retainedReleases: 2,
  lockWaitSeconds: 1200,
  runtime: createBunRuntimeAdapter({
    packageFile: 'package.json',
    lockfile: 'bun.lock',
  }),
  processSupervisor: createSystemdSupervisor({
    processes: {
      'example-api': { unit: 'example-api.service' },
      'example-web': { unit: 'example-web.service' },
    },
  }),
  commands: {
    gates: { executable: 'bun', args: ['run', 'gates'] },
    install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
    generate: { executable: 'bun', args: ['run', 'generate'] },
    build: { executable: 'bun', args: ['run', 'build'] },
    preflight: { executable: 'bun', args: ['run', 'preflight'] },
  },
  buildCaches: [
    {
      id: 'web-build',
      candidatePath: 'services/web/.cache',
      statePath: 'build-cache/web',
      keyFiles: ['package.json', 'bun.lock'],
    },
  ],
  candidate: {
    ttlSeconds: 86400,
    identityFiles: ['package.json', 'bun.lock'],
  },
  impact: { ignoredPaths: ['docs/**', 'README.md'] },
  database: {
    adapter: createCommandMigrationAdapter({
      id: 'migration-command',
      status: { executable: 'bun', args: ['run', 'migration:status'] },
      pendingLinePattern: '^[a-z0-9_-]+$',
      migrationsRoot: 'database/migrations',
      migrationFile: 'migration.sql',
      unsafeSqlPattern:
        '\\b(DROP\\s+(TABLE|COLUMN)|RENAME\\s+(TO|TABLE|COLUMN)|ALTER\\s+COLUMN[\\s\\S]{0,120}SET\\s+NOT\\s+NULL|TRUNCATE)\\b',
    }),
    migrate: { executable: 'bun', args: ['run', 'migration:deploy'] },
    seed: { executable: 'bun', args: ['run', 'seed'] },
  },
  runtimeErrorSignals: {
    errorLog: ['\\bReferenceError\\b', '\\bUnhandled\\b'],
    combinedLog: ['\\bHTTP/1\\.1" 5\\d{2}\\b'],
  },
  processes: [
    {
      name: 'example-api',
      cwd: 'services/api',
      executable: 'services/api/dist/index.js',
      outputs: ['services/api/dist'],
      stateRootEnv: ['RUNTIME_DATA_ROOT'],
      logs: {
        out: 'logs/api-out.log',
        error: 'logs/api-error.log',
        combined: 'logs/api-combined.log',
      },
    },
    {
      name: 'example-web',
      cwd: 'services/web',
      executable: 'services/web/server.js',
      outputs: ['services/web/.next'],
      stateRootEnv: [],
      logs: {
        out: 'logs/web-out.log',
        error: 'logs/web-error.log',
        combined: 'logs/web-combined.log',
      },
    },
  ],
  probes: [
    createJsonProbe({
      id: 'local-readiness',
      url: 'https://api.example.invalid/internal/readiness',
      expectedStatus: 200,
      releasePath: 'release',
      isoDatePaths: ['timestamp'],
      equals: { status: 'ready' },
      phase: 'post-activation',
    }),
    createHttpProbe({
      id: 'public-readiness-hidden',
      url: 'https://api.example.invalid/internal/readiness',
      expectedStatus: 404,
      phase: 'post-activation',
    }),
    createNextAssetProbe({
      id: 'public-web',
      url: 'https://example.invalid/',
      phase: 'post-activation',
    }),
    createCorsProbe({
      id: 'browser-cors',
      url: 'https://api.example.invalid/',
      origin: 'https://example.invalid',
      method: 'GET',
      requestHeaders: ['Authorization'],
      phase: 'post-activation',
    }),
    createSocketIoProbe({
      id: 'realtime',
      url: 'wss://api.example.invalid/socket.io/?EIO=4&transport=websocket',
      phase: 'post-activation',
    }),
    createTelegramProbe({
      id: 'bot-identity',
      tokenEnv: 'BOT_TOKEN',
      apiRoot: 'https://api.example.invalid',
      phase: 'post-activation',
      requirement: 'required',
    }),
    createChromiumPageProbe({
      id: 'browser-page',
      url: 'https://example.invalid/',
      cwd: 'services/api',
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

export const portableProject = reachableReleaseProject(
  bindReleaseProject(portableRepository, portableNodeFacts),
  PORTABLE_NODE,
);

/** The portable project with fields of its own and facts of its own node, through the public surface. */
export function portableVariant(
  repository: Partial<RepositoryReleaseProjectInput>,
  facts: Partial<ReleaseNodeFacts> = {},
): ReachableReleaseProject {
  return reachableReleaseProject(
    bindReleaseProject(defineReleaseProject({ ...portableRepository, ...repository }), {
      ...portableNodeFacts,
      ...facts,
    }),
    PORTABLE_NODE,
  );
}
