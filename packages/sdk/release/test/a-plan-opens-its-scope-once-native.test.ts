import { expect } from 'bun:test';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStepPlanInNodePlace } from '../src/node/run-step-plan.ts';
import { runEnvelopeCommand, runEnvelopeUnitName } from '../src/run/envelope.ts';

/*
 * Every step opened the unit of the run anew under one name. systemd refuses a name until it has forgotten the
 * unit that had it, so a build failed between two steps that had both passed: of 360 empty commands 175 did.
 */

const tempRoot = temporaryRoots();

testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemd-run')),
)('a plan of many short steps runs in one unit', async () => {
  const progressRoot = await tempRoot('plan-scope-');
  const done = path.join(progressRoot, 'done');
  const unit = runEnvelopeUnitName('devkit-run');
  const names = Array.from({ length: 30 }, (_, index) => `step ${index + 1}`);
  const outcome = await runStepPlanInNodePlace({
    plan: {
      schema: 'run-step-plan/v1',
      steps: names.map((name) => ({
        name,
        argv: ['sh', '-c', `sed -n 's/^0:://p' /proc/self/cgroup >> ${done}`],
      })),
    },
    label: 'plan-scope',
    kind: 'test',
    projectId: 'sample-app',
    runtimeMaxSeconds: 120,
    progressRoot,
    report: () => {},
    deps: {
      held: () => null,
      disk: null,
      take: async () => ({
        status: 'granted',
        held: { unit, manager: 'system', scratchBytes: null, cpuPercent: 100 },
        wrapper: runEnvelopeCommand(
          { memoryMb: 512, cpuPercent: 100, scratchMb: 64 },
          { unit, manager: 'system', runtimeMaxSeconds: 120 },
        ),
        memoryMb: 512,
        release: async () => {},
      }),
    },
  });
  expect(outcome).toEqual({ status: 'ran', exitCode: 0 });
  const groups = (await Bun.file(done).text()).trim().split('\n');
  expect(groups).toHaveLength(names.length);
  expect(new Set(groups.map((group) => path.basename(group)))).toEqual(new Set([unit]));
});
