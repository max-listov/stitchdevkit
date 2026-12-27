import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { WorkloadLaunchResultSchema } from '../src/run/workload/launch-contract.ts';
import { ownWorkloadLaunchLifetime } from '../src/run/workload/launch-lifetime.ts';
import { publicWorkloadLaunchFixture } from './fixtures/public-workload-launch.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const { paths, context, request, launch } = publicWorkloadLaunchFixture();
test('installed entry describes a public protocol without private imports', async () => {
  const child = await runProcess([paths.entry, '--describe'], process.cwd(), {
    exact: true,
  });
  expect(child.exitCode).toBe(0);
  const described = JSON.parse(child.stdout);
  expect(described.schema).toBe('node-workload-protocol/v1');
  expect(described.request.properties.schema.const).toBe('node-workload-request/v1');
  expect(described.supervisor).toBe('direct-parent-process-instance');
  expect(described.request.properties.budget).toBeDefined();
  expect(child.stderr).toBe('');
});

test('resident refuses through the installed public protocol without payload or slot', async () => {
  const value = await context();
  const marker = path.join(value.root, 'resident-payload');
  const output = await (
    await launch({
      ...request(value),
      mode: 'resident',
      executable: '/bin/touch',
      args: [marker],
    })
  ).complete();
  expect(output.exitCode).toBe(125);
  expect(output.result.status).toBe('refused');
  expect(output.result.reason).toBe('run-workload-resident-unsupported');
  expect(await Bun.file(marker).exists()).toBe(false);
  expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
});

test('stdin cap rejects before a payload or registry appears', async () => {
  const value = await context();
  const output = await (
    await launch({ ...request(value), maxStdinBytes: 2 }, new Uint8Array(3))
  ).complete();
  expect(output.exitCode).toBe(126);
  expect(output.result.reason).toBe('run-workload-stdin-budget-exceeded');
  expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
});

test('public StitchKit process lifetime composes a finite deadline', async () => {
  const lifetime = await ownWorkloadLaunchLifetime(30);
  try {
    expect(lifetime.signal.aborted).toBe(false);
    await until(async () => lifetime.signal.aborted);
    expect(lifetime.signal.reason.message).toBe('run-workload-deadline-exceeded');
  } finally {
    await lifetime.close();
  }
});

test('a stalled stdin reaches the same deadline before acquiring any slot', async () => {
  const value = await context();
  const file = path.join(value.root, 'request.json');
  const resultFile = path.join(value.root, 'result.json');
  await writeFile(file, JSON.stringify({ ...request(value), timeoutMs: 150 }));
  const child = spawnUnderTest([paths.entry, '--request', file, '--result', resultFile], {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  try {
    expect(await child.exited).toBe(126);
    const result = WorkloadLaunchResultSchema.parse(
      JSON.parse(await readFile(resultFile, 'utf8')),
    );
    expect(result.reason).toBe('run-workload-deadline-exceeded');
    expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
    expect(await streamText(child.stderr)).toBe('');
  } finally {
    child.stdin.end();
    await stopProcessGroup(child);
    await child.exited;
  }
}, 5000);

nativeTest(
  'compiled public consumer preserves binary stdio and payload exit',
  async () => {
    const value = await context();
    const bytes = new Uint8Array([0, 128, 255, 10, 34, 36, 96]);
    const output = await (
      await launch(
        {
          ...request(value),
          executable: '/usr/bin/python3',
          args: [
            '-c',
            'import sys;sys.stdout.buffer.write(sys.stdin.buffer.read());sys.stderr.buffer.write(bytes([0,255]));sys.exit(7)',
          ],
        },
        bytes,
      )
    ).complete();
    expect([...output.stdout]).toEqual([...bytes]);
    expect([...output.stderr]).toEqual([0, 255]);
    expect(output.exitCode).toBe(7);
    expect(output.result.status).toBe('completed');
    if (output.result.status === 'completed') expect(output.result.exitCode).toBe(7);
    expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
  },
);

nativeTest(
  'limit refusal precedes payload; SIGTERM stops descendants before returning capacity',
  async () => {
    const value = await context();
    const ready = path.join(value.root, 'ready');
    const first = await launch({
      ...request(value),
      executable: '/bin/bash',
      args: ['-c', 'sleep 20 & echo $! > "$1"; wait', 'fixture', ready],
    });
    const firstDone = first.complete();
    await until(() => Bun.file(ready).exists());
    const [held] = (await readRunAdmissions(value.stateRoot)).admissions;
    if (!held?.workload?.cgroup) throw new Error('running-cgroup-missing');
    const cgroup = path.join('/sys/fs/cgroup', held.workload.cgroup, 'cgroup.events');
    expect(await readFile(cgroup, 'utf8')).toContain('populated 1');
    const marker = path.join(value.root, 'must-not-run');
    const refused = await (
      await launch({ ...request(value), executable: '/bin/touch', args: [marker] })
    ).complete();
    expect(refused.result.status).toBe('refused');
    expect(refused.result.reason).toBe('run-admission-full');
    expect(await Bun.file(marker).exists()).toBe(false);
    const pid = Number(await readFile(first.pidFile, 'utf8'));
    process.kill(pid, 'SIGTERM');
    const stopped = await firstDone;
    expect(stopped.exitCode).toBe(126);
    expect(stopped.result.reason).toBe('run-workload-cancelled');
    expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
    const events = await readFile(cgroup, 'utf8').catch(() => 'gone');
    expect(events === 'gone' || events.includes('populated 0')).toBe(true);
    expect((await (await launch(request(value))).complete()).result.status).toBe(
      'completed',
    );
  },
);

nativeTest(
  'SIGKILL public consumer stops its launcher-owned tree and preserves cleanup ordering',
  async () => {
    const value = await context();
    const ready = path.join(value.root, 'ready');
    const first = await launch({
      ...request(value),
      executable: '/bin/bash',
      args: ['-c', 'sleep 20 & echo $! > "$1"; wait', 'fixture', ready],
    });
    await until(() => Bun.file(ready).exists());
    const [held] = (await readRunAdmissions(value.stateRoot)).admissions;
    if (!held?.workload?.cgroup) throw new Error('running-cgroup-missing');
    const eventsFile = path.join('/sys/fs/cgroup', held.workload.cgroup, 'cgroup.events');
    const manifest = path.join(
      value.stateRoot,
      'workloads',
      held.admissionId,
      'launch.json',
    );
    expect(await readFile(eventsFile, 'utf8')).toContain('populated 1');
    first.child.kill('SIGKILL');
    await first.child.exited;
    await until(
      async () => (await readRunAdmissions(value.stateRoot)).admissions.length === 0,
    );
    const events = await readFile(eventsFile, 'utf8').catch(() => 'gone');
    expect(events === 'gone' || events.includes('populated 0')).toBe(true);
    expect(await Bun.file(manifest).exists()).toBe(false);
    await until(() => Bun.file(first.resultFile).exists());
    const outcome = WorkloadLaunchResultSchema.parse(
      JSON.parse(await readFile(first.resultFile, 'utf8')),
    );
    // Death between the liveness and identity reads is unavailable evidence;
    // both answers cancel this owned workload without pretending identity matched.
    expect(
      outcome.reason === 'run-workload-supervisor-ended' ||
        outcome.reason === 'run-workload-supervisor-unavailable',
    ).toBe(true);
    expect((await (await launch(request(value))).complete()).result.status).toBe(
      'completed',
    );
  },
);

nativeTest('deadline returns a typed failure after the scope is empty', async () => {
  const value = await context();
  const output = await (
    await launch({
      ...request(value),
      timeoutMs: 1500,
      executable: '/bin/sleep',
      args: ['20'],
    })
  ).complete();
  expect(output.exitCode).toBe(126);
  expect(output.result.reason).toBe('run-workload-deadline-exceeded');
  expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
});

nativeTest(
  'killed launcher retains a populated scope until the next admission proves cleanup',
  async () => {
    const value = await context();
    const ready = path.join(value.root, 'ready');
    const first = await launch({
      ...request(value),
      executable: '/bin/bash',
      args: ['-c', 'sleep 20 & echo $! > "$1"; wait', 'fixture', ready],
    });
    await until(() => Bun.file(ready).exists());
    const [held] = (await readRunAdmissions(value.stateRoot)).admissions;
    if (!held?.workload?.cgroup) throw new Error('running-cgroup-missing');
    const directory = path.join('/sys/fs/cgroup', held.workload.cgroup);
    const pids = (await readFile(path.join(directory, 'cgroup.procs'), 'utf8'))
      .trim()
      .split('\n')
      .map(Number);
    let guard: number | undefined;
    for (const pid of pids) {
      if (
        (await readFile(`/proc/${pid}/cmdline`, 'utf8')).includes('node-workload-guard')
      )
        guard = pid;
    }
    if (!guard) throw new Error('installed-guard-pid-missing');
    process.kill(guard, 'SIGSTOP');
    await until(async () =>
      (await readFile(`/proc/${guard}/stat`, 'utf8')).includes(') T '),
    );
    const launcher = Number(await readFile(first.pidFile, 'utf8'));
    process.kill(launcher, 'SIGKILL');
    await first.child.exited;
    expect(await readFile(path.join(directory, 'cgroup.events'), 'utf8')).toContain(
      'populated 1',
    );
    const manifest = path.join(
      value.stateRoot,
      'workloads',
      held.admissionId,
      'launch.json',
    );
    expect(await Bun.file(manifest).exists()).toBe(true);
    expect(await Bun.file(first.resultFile).exists()).toBe(false);
    expect((await (await launch(request(value))).complete()).result.status).toBe(
      'completed',
    );
    const events = await readFile(path.join(directory, 'cgroup.events'), 'utf8').catch(
      () => 'gone',
    );
    expect(events === 'gone' || events.includes('populated 0')).toBe(true);
    expect(await Bun.file(manifest).exists()).toBe(false);
    expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
  },
  /* A bound against a hang, not the subject: beside the gate's other native tests it took 10.4 s. */
  120_000,
);

for (const scenario of [
  'churn',
  'root-replacement',
  'root-missing',
  'scratch-overshoot',
]) {
  nativeTest(
    `installed guard preserves scratch terminal evidence (${scenario})`,
    async () => {
      const value = await context();
      const scratch = JSON.stringify(value.scratchRoot);
      const script =
        scenario === 'churn'
          ? `import fs from 'node:fs/promises';const root=${scratch};await fs.writeFile(root+'/kept','12345');for(let i=0;i<30;i++){const d=root+'/ephemeral-'+i;await fs.mkdir(d);for(let j=0;j<16;j++)await fs.writeFile(d+'/'+j,Buffer.alloc(8192));await Bun.sleep(3);await fs.rm(d,{recursive:true});}console.log('churn completed');`
          : scenario === 'root-replacement'
            ? `import fs from 'node:fs/promises';const root=${scratch};await fs.mkdir(root+'.replacement');await fs.rename(root+'.replacement',root);await Bun.sleep(3000);`
            : scenario === 'root-missing'
              ? `import fs from 'node:fs/promises';await fs.rmdir(${scratch});await Bun.sleep(3000);`
              : `import fs from 'node:fs/promises';await fs.writeFile(${scratch}+'/large',Buffer.alloc(9*1024*1024));await Bun.sleep(3000);`;
      const output = await (
        await launch({
          ...request(value),
          executable: process.execPath,
          args: ['-e', script],
        })
      ).complete();
      expect(output.result.status).toBe('completed');
      if (output.result.status !== 'completed')
        throw new Error(JSON.stringify(output.result));
      if (scenario === 'churn') {
        expect(output.exitCode).toBe(0);
        expect(output.result.reason).toBeNull();
        expect(new TextDecoder().decode(output.stdout)).toBe('churn completed\n');
      } else {
        expect(output.exitCode).not.toBe(0);
        expect(output.result.reason).toContain(
          scenario.startsWith('root-')
            ? 'run-scratch-measurement-unavailable'
            : 'run-workload-scratch-exceeded',
        );
        expect(output.result.failures?.length).toBeGreaterThan(0);
        if (scenario === 'root-replacement')
          expect(output.result.failures?.map((item) => item.detail).join('\n')).toContain(
            'run-scratch-directory-changed',
          );
        if (scenario === 'root-missing')
          expect(output.result.failures?.map((item) => item.detail).join('\n')).toContain(
            'ENOENT',
          );
      }
      expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
    },
    10000,
  );
}
