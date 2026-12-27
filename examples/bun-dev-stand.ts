/**
 * Example: typed repository-level DEV stand declaration for `devkit dev`.
 *
 * Replaces hand-written supervisor configs and raw systemd `.service`
 * files with one versioned TypeScript declaration in the repository.
 *
 * Run: `bun examples/bun-dev-stand.ts`
 */
import { defineDevStand, renderDevStandPlan } from 'stitchdevkit/release/dev-stand';

// unused-export: a project exports its declaration from a file like this one
export const devStand = defineDevStand({
  id: 'example-shop',
  slice: 'dev-stands.slice',
  envFile: '.env',
  roles: [
    {
      id: 'api',
      cwd: 'packages/backend',
      command: { executable: 'bun', args: ['--watch', 'src/index.ts'] },
      environment: { NODE_ENV: 'development', API_PORT: '4000' },
      memoryMb: 1024,
      stopTimeoutMs: 15_000,
      memoryPause: {
        mode: 'pausable',
        reason: 'Dev API watcher paused when queued heavy runs need headroom',
      },
      readiness: {
        kind: 'http',
        url: 'http://127.0.0.1:4000/health',
        timeoutMs: 30_000,
      },
    },
    {
      id: 'web',
      cwd: 'packages/frontend',
      command: {
        executable: 'bun',
        args: ['--bun', 'node_modules/.bin/next', 'dev', '-p', '3000'],
      },
      dependsOn: ['api'],
      environment: { NODE_ENV: 'development', PORT: '3000' },
      memoryMb: 2560,
      stopTimeoutMs: 15_000,
      memoryPause: {
        mode: 'pausable',
        reason: 'Next.js dev server bounded by cgroup v2 MemoryMax',
      },
      readiness: {
        kind: 'http',
        url: 'http://127.0.0.1:3000/api/health',
        timeoutMs: 60_000,
      },
    },
    {
      id: 'worker',
      cwd: 'packages/backend',
      command: { executable: 'bun', args: ['--watch', 'src/worker.ts'] },
      dependsOn: ['api'],
      environment: { NODE_ENV: 'development' },
      memoryMb: 512,
      stopTimeoutMs: 45_000,
      memoryPause: {
        mode: 'keep',
        reason: 'Lightweight background worker kept running during local gates',
      },
    },
  ],
});

if (import.meta.main) {
  const plan = renderDevStandPlan({
    declaration: devStand,
    repoRoot: '/srv/dev/example-shop',
    user: 'devuser',
    group: 'devuser',
    resolvedExecutables: {
      api: '/usr/local/bin/bun',
      web: '/usr/local/bin/bun',
      worker: '/usr/local/bin/bun',
    },
  });
  console.log(
    JSON.stringify(
      {
        id: devStand.id,
        slice: plan.slice.unit,
        units: plan.units.map((unit) => ({
          roleId: unit.roleId,
          unit: unit.unit,
          bodyDigest: unit.bodyDigest,
          contentSha256: unit.contentSha256,
        })),
      },
      null,
      2,
    ),
  );
}
