import path from 'node:path';
import { runHostAppsCli } from '../../src/apps/cli.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import { createHostAppsOperator } from '../../src/host-apps/operator.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { pm2OperatorFixture } from './pm2-scoped-capture.ts';

const root = Bun.argv[2];
if (!root) throw new Error('Owned fixture root required');
const processFixture = {
  name: 'owned-control-fixture',
  pm_id: 7,
  pid: 410,
  monit: {},
  pm2_env: { status: 'online', restart_time: 0, pm_uptime: 1000 },
};
const pm2 = pm2OperatorFixture({
  profile: HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'FIXTURE',
    environment: 'development',
    stateRoot: path.join(root, 'state'),
  }),
  capture: async (input) =>
    input.args[0] === 'jlist'
      ? { exitCode: 0, stdout: JSON.stringify([processFixture]), stderr: '' }
      : runStageCommand({
          ...input,
          command: process.execPath,
          args: [path.join(root, 'manager.ts'), path.join(root, 'pid')],
        }),
});
const base = createHostAppsOperator({ catalogFile: path.join(root, 'absent.json') });
process.exitCode = await runHostAppsCli({
  args: ['restart', 'owned-control-fixture'],
  operator: { ...base, snapshot: pm2.snapshot, restart: pm2.restart },
  isTTY: false,
});
