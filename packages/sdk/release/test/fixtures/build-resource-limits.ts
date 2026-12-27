import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { BuildResourcePolicySchema } from '../../src/build/build-resource-contract.ts';
import { buildSliceName, buildSystemctl } from '../../src/build/build-resource-host.ts';
import { withBuildResources } from '../../src/build/build-resource-stage.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  type StageOperatorInput,
} from '../../src/engine/command.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../../src/engine/stage-log.ts';
import { writeNodeSettings } from './node-settings.ts';

const tempRoot = temporaryRoots({
  beforeRemoval: async (root) => {
    await buildSystemctl(['stop', buildSliceName(path.join(root, 'state'))]);
  },
});

export async function buildLimitsFixture(slots = 1) {
  const root = await tempRoot('devkit-command-limits-');
  const stateRoot = path.join(root, 'state');
  const profileFile = path.join(root, 'profile.json');
  const policy = BuildResourcePolicySchema.parse({
    memoryMb: 384,
    cpuPercent: 150,
    tasksMax: 160,
    servingMemoryMb: 128,
    waitSeconds: 8,
    runSeconds: 15,
    defaultClass: 'build',
    classes: {
      build: { memoryMb: 192, cpuPercent: 50, tasksMax: 64, slots, allowedCpus: '0-1' },
    },
  });
  await Bun.write(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'test',
      stateRoot,
    }),
  );
  await writeNodeSettings(path.dirname(profileFile), { 'build-resources': policy });
  const run = async (
    code: string,
    input: Partial<StageOperatorInput> = {},
    assertNotCancelled = async () => {},
  ) => {
    const logFile = path.join(root, `log-${crypto.randomUUID()}.jsonl`);
    const log = new StageLog(logFile, []);
    activateStageLog(log);
    try {
      await withBuildResources({ profileFile, assertNotCancelled }, () =>
        runStageCommand({
          command: process.execPath,
          args: ['-e', code],
          cwd: root,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
          ...input,
        }),
      );
    } finally {
      await log.flush();
      deactivateStageLog();
    }
    return logFile;
  };
  return { root, stateRoot, profileFile, policy, run };
}

export function kernelReadProgram(output: string) {
  return `
    const group = (await Bun.file('/proc/self/cgroup').text()).trim().split('::')[1];
    const dir = '/sys/fs/cgroup' + group;
    const values = {};
    for (const key of ['memory.max', 'cpu.max', 'pids.max', 'cpuset.cpus.effective']) values[key] = (await Bun.file(dir + '/' + key).text()).trim();
    await Bun.write(${JSON.stringify(output)}, JSON.stringify(values));
  `;
}
