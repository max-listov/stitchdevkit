import os from 'node:os';
import { absentPath } from '../../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../../src/apps/cli.ts';
import {
  HostAppRowSchema,
  HostAppsSnapshotSchema,
} from '../../src/host-apps/contract.ts';
import {
  HostAppsLogSliceSchema,
  HostAppsRestartResultSchema,
} from '../../src/host-apps/contract-events.ts';
import { createHostAppsOperator } from '../../src/host-apps/operator.ts';
import {
  type HostAppsReadOptions,
  waitForHostAppsRead,
} from '../../src/host-apps/read-options.ts';

const mode = Bun.argv[2] ?? 'slow-refresh';
let reads = 0;
let logReads = 0;
const base = createHostAppsOperator({
  catalogFile: absentPath(os.tmpdir(), 'apps-terminal-fixture', 'catalog.json'),
});
const rows = Array.from({ length: 110 }, (_, index) =>
  HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'terminal',
      environment: 'development',
      targetId: `p${index}`,
    },
    management: 'release',
    selector: `fixture/terminal/development/p${index}`,
    alias: `app-${String(index).padStart(3, '0')}`,
    process: 'main',
    state: 'running',
    incident: null,
    releaseSha: 'a'.repeat(40),
    unit: `fixture-p${index}.service`,
    instance: {
      kind: 'systemd',
      invocationId: index.toString(16).padStart(32, '0'),
      pid: index + 1000,
    },
    pid: index + 1000,
    uptimeMs: 1000,
    restarts: 0,
    cpuUsageNSec: null,
    cpuPercent: index === 0 ? 0 : null,
    memoryCurrentBytes: index === 0 ? 0 : null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  }),
);
const operator = {
  ...base,
  async snapshot(options: HostAppsReadOptions = {}) {
    reads += 1;
    if ((mode === 'slow-first' && reads === 1) || (mode === 'slow-refresh' && reads > 1))
      await waitForHostAppsRead(2_000, options.signal);
    return HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v4',
      catalogRevision: 1,
      revisionSha256: 'b'.repeat(64),
      capturedAt: new Date().toISOString(),
      outcome: 'ok',
      rows: reads > 1 && mode === 'reorder' ? [...rows].reverse() : rows,
      errors: [],
    });
  },
  async logSlice(
    target: string,
    _lines?: number,
    _cursor?: string,
    options: HostAppsReadOptions = {},
  ) {
    logReads += 1;
    if (mode === 'slow-logs') await waitForHostAppsRead(2_000, options.signal);
    const row = rows.find((entry) => entry.selector === target);
    if (!row)
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'target-unavailable',
      });
    const lines = [
      `${row.alias}: line ${logReads}`,
      ...(mode === 'malicious'
        ? ['\u001b]0;forged\u0007\u001b[2Jbad\rforged\u202e']
        : []),
    ];
    return HostAppsLogSliceSchema.parse({
      schema: 'host-apps-log-slice/v1',
      status: 'ok',
      identity: row.identity,
      releaseSha: row.releaseSha,
      catalogRevision: 1,
      lines,
      byteLength: Buffer.byteLength(lines.join('\n')),
      cursor: `hal1_${'x'.repeat(43)}`,
    });
  },
  async restart() {
    return HostAppsRestartResultSchema.parse({ status: 'unsupported-contract' });
  },
};
process.exitCode = await runHostAppsCli({
  args: Bun.argv.slice(3),
  operator,
  refreshMs: 100,
});
