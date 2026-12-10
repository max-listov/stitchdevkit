import path from 'node:path';
import { runHostAppsCli } from '../../src/apps/cli.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import type { HostAppsDriver } from '../../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../../src/host-apps/operator.ts';

const root = Bun.argv[2];
if (!root) throw new Error('Owned fixture root required');
const catalogFile = path.join(root, 'state', 'catalog.json');
const driver: HostAppsDriver = {
  async observe(unit) {
    return {
      unit,
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      result: 'success',
      pid: 410,
      invocationId: '0123456789abcdef0123456789abcdef',
      restarts: 0,
      activeEnterTimestampMonotonic: 1000,
      cpuUsageNSec: 1_000_000n,
      memoryCurrentBytes: 1_048_576,
      memoryPeakBytes: null,
      memoryHighBytes: null,
      memoryLimitBytes: null,
      cpuQuotaPercent: null,
      tasksCurrent: 1,
    };
  },
  async restart(_unit, options) {
    await runStageCommand({
      command: process.execPath,
      args: [path.join(root, 'manager.ts'), path.join(root, 'pid')],
      cwd: root,
      descendants: 'terminate-after-leader',
      timeoutMs: options?.timeoutMs ?? 15_000,
      ...(options?.signal ? { signal: options.signal } : {}),
      output: { capture: { maxBytes: 4096 }, exit: 'require-zero' },
    });
  },
  async journal() {
    return { status: 'ok', lines: [], cursor: '' };
  },
  async proveBoot() {
    return true;
  },
  async start() {},
  async probe() {
    return true;
  },
};
const operator = createHostAppsOperator({
  catalogFile,
  driver,
  readUptimeSeconds: async () => 100,
});
process.exitCode = await runHostAppsCli({
  args: ['restart', 'owned-control-fixture'],
  operator,
  isTTY: false,
});
