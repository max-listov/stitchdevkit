import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { readRunAdmissions } from '../src/run/admission.ts';
import { publicWorkloadLaunchFixture } from './fixtures/public-workload-launch.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const { context, request, launch } = publicWorkloadLaunchFixture();

test('a malformed public budget produces a failed result without payload or reservation', async () => {
  const value = await context();
  const marker = path.join(value.root, 'malformed-budget-payload');
  const result = await (
    await launch({
      ...request(value),
      budget: { memoryMb: 0, cpuPercent: 50, scratchMb: 8 },
      executable: '/bin/touch',
      args: [marker],
    })
  ).complete();
  expect(result.result.status).toBe('failed');
  expect(result.exitCode).toBe(126);
  expect(result.result.status !== 'completed' && result.result.detail).toContain(
    'memoryMb',
  );
  expect(await Bun.file(marker).exists()).toBe(false);
  expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
});

nativeTest(
  'a public operation fits below the unchanged 7 GiB node ceiling and reports its actual kernel budget',
  async () => {
    const value = await context();
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const slice = `devkitbudget${suffix}.slice`;
    const anchor = `devkitbudget${suffix}.service`;
    const policyFile = path.join(value.root, 'run-envelope.json');
    await writeFile(
      policyFile,
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: {
          budget: { memoryMb: 7168, cpuPercent: 100, scratchMb: 3072 },
          concurrentRuns: 1,
          placement: { manager: 'system', slice },
        },
      }),
    );
    const policyBytes = await readFile(policyFile);
    const budget = { memoryMb: 256, cpuPercent: 50, scratchMb: 8 };
    const start = await runProcess(
      [
        'systemd-run',
        '--system',
        '--quiet',
        `--unit=${anchor}`,
        `--slice=${slice}`,
        '--property=MemoryMax=16M',
        '--property=RuntimeMaxSec=90s',
        '/usr/bin/sleep',
        '90',
      ],
      value.root,
    );
    expect(start.exitCode).toBe(0);
    try {
      expect(
        (
          await runProcess(
            ['systemctl', 'set-property', '--runtime', slice, 'MemoryMax=512M'],
            value.root,
          )
        ).exitCode,
      ).toBe(0);
      const requested = {
        ...request(value),
        budget,
        executable: '/usr/bin/python3',
        args: [
          '-c',
          'import pathlib,sys;g=pathlib.Path("/proc/self/cgroup").read_text().strip().split("::")[1];p=pathlib.Path("/sys/fs/cgroup")/g.lstrip("/");print((p/"memory.max").read_text().strip());print((p/"cpu.max").read_text().strip());sys.stderr.write("exact-stderr");sys.exit(17)',
        ],
      };
      const result = await (await launch(requested)).complete();
      expect(result.result).toMatchObject({ status: 'completed', exitCode: 17, budget });
      expect(result.exitCode).toBe(17);
      const [memory, cpu] = new TextDecoder().decode(result.stdout).trim().split('\n');
      expect(memory).toBe(String(256 * 1024 * 1024));
      const [quota, period] = (cpu ?? '').split(' ').map(Number);
      expect(quota && period ? (100 * quota) / period : null).toBe(50);
      expect(new TextDecoder().decode(result.stderr)).toBe('exact-stderr');
      const inherited = await (await launch(request(value))).complete();
      expect(inherited.result).toMatchObject({
        status: 'refused',
        reason: 'run-workload-headroom-insufficient',
      });
      const excessive = await (
        await launch({ ...requested, budget: { ...budget, memoryMb: 7169 } })
      ).complete();
      expect(excessive.result).toMatchObject({
        status: 'refused',
        reason: 'run-workload-budget-exceeded',
      });
      expect(await readFile(policyFile)).toEqual(policyBytes);
      expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
    } finally {
      await runProcess(['systemctl', 'stop', anchor], value.root);
      await runProcess(['systemctl', 'stop', slice], value.root);
      await runProcess(['systemctl', 'revert', slice], value.root);
    }
  },
  30000,
);

for (const io of ['streaming', 'pty']) {
  test(`public ${io} refuses before waiting for stdin or starting payload`, async () => {
    const value = await context();
    const marker = path.join(value.root, 'unsupported-io-payload');
    const output = await (
      await launch({
        ...request(value),
        io: io === 'pty' ? 'pty' : 'streaming',
        executable: '/bin/touch',
        args: [marker],
      })
    ).complete();
    expect(output.result).toMatchObject({
      status: 'refused',
      reason: 'run-workload-io-unsupported',
    });
    expect(output.exitCode).toBe(125);
    expect(await Bun.file(marker).exists()).toBe(false);
    expect((await readRunAdmissions(value.stateRoot)).admissions).toEqual([]);
  });
}
