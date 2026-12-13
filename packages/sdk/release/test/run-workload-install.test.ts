import { beforeAll, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  collectProcess,
  requireProcess,
  spawnUnderTest,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readRunAdmissions, releaseRun } from '../src/run/admission.ts';
import { measureRunDisk } from '../src/run/admission-disk.ts';
import {
  type WorkloadLaunchRequest,
  WorkloadLaunchResultSchema,
} from '../src/run/workload/launch-contract.ts';
import { installPackedWorkloadFixture } from './fixtures/packed-workload-installer.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

const missingNative = missingFrom(needs.linux(), needs.root(), needs.systemd());
const nativeTest = testRequiring(missingNative);
let root: string;
let entry: string;
beforeAll(async () => {
  if (missingNative !== null) return;
  root = await tempRoot('installed-managed-workload-');
  await installPackedWorkloadFixture(root, path.join(root, 'installed'));
  entry =
    hostAppsPlatformPaths({ targetRoot: path.join(root, 'installed') })
      .nodeReleaseExecutables.workloadRun ?? '';
}, 180000);
async function fixture() {
  const directory = await tempRoot.under(root, 'run-');
  const scratch = path.join(directory, 'scratch');
  const cache = path.join(directory, 'cache');
  const state = path.join(directory, 'state');
  await mkdir(scratch);
  await mkdir(cache);
  const profileFile = path.join(directory, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'installed-managed-fixture',
      environment: 'production',
      stateRoot: state,
    }),
  );
  const policy = {
    budget: { memoryMb: 256, cpuPercent: 100, scratchMb: 8 },
    concurrentRuns: 3,
    placement: { manager: 'system', slice: 'system.slice' },
    diskReserveBytes: 0,
    installCacheRoot: cache,
  };
  const policyFile = path.join(directory, 'run-envelope.json');
  await writeFile(policyFile, JSON.stringify({ schema: 'node-run-envelope/v2', policy }));
  const request: WorkloadLaunchRequest = {
    schema: 'node-workload-request/v1',
    label: 'managed-fixture',
    mode: 'disposable',
    profileFile,
    executable: '/bin/echo',
    args: ['payload'],
    cwd: scratch,
    scratchRoot: scratch,
    timeoutMs: 10000,
    maxOutputBytes: 65536,
    maxStdinBytes: 1024,
  };
  return { directory, scratch, cache, state, policy, policyFile, request };
}
async function launch(request: WorkloadLaunchRequest) {
  const directory = await tempRoot.under(root, 'request-');
  const file = path.join(directory, 'request.json');
  const result = path.join(directory, 'result.json');
  await writeFile(file, JSON.stringify(request));
  const child = spawnUnderTest([entry, '--request', file, '--result', result], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = collectProcess(child);
  return {
    child,
    async finish() {
      const { exitCode: code, stdout, stderr } = await output;
      return {
        code,
        stdout,
        stderr,
        result: WorkloadLaunchResultSchema.parse(
          JSON.parse(await readFile(result, 'utf8')),
        ),
      };
    },
  };
}

nativeTest(
  'installed compiled entry owns frozen install/prune before binary payload',
  async () => {
    const f = await fixture();
    await mkdir(path.join(f.scratch, 'packages/local'), { recursive: true });
    await writeFile(
      path.join(f.scratch, 'packages/local/package.json'),
      JSON.stringify({ name: 'fixture-local', version: '1.0.0' }),
    );
    await writeFile(
      path.join(f.scratch, 'package.json'),
      JSON.stringify({
        name: 'managed-fixture',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { 'fixture-local': 'workspace:*' },
      }),
    );
    await requireProcess([process.execPath, 'install'], f.scratch, { timeoutMs: 25_000 });
    const lock = await readFile(path.join(f.scratch, 'bun.lock'));
    const stale = path.join(f.scratch, 'node_modules/stale-fixture');
    await mkdir(stale, { recursive: true });
    await writeFile(
      path.join(stale, 'package.json'),
      JSON.stringify({ name: 'stale-fixture', version: '1.0.0' }),
    );
    const out = await (
      await launch({ ...f.request, install: { boundaries: [f.scratch] } })
    ).finish();
    expect(out.result).toMatchObject({ status: 'completed', exitCode: 0, reason: null });
    expect(out.stdout).toBe('payload\n');
    expect(out.stderr).toContain('bun prune');
    expect(existsSync(stale)).toBe(false);
    expect(await readFile(path.join(f.scratch, 'bun.lock'))).toEqual(lock);
    expect((await readRunAdmissions(f.state)).admissions).toEqual([]);
  },
  30000,
);

nativeTest(
  'installed disk refusal precedes the payload and names measured bytes',
  async () => {
    const f = await fixture();
    const measurement = await measureRunDisk(f.scratch);
    await writeFile(
      f.policyFile,
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: { ...f.policy, diskReserveBytes: measurement.freeBytes + 1024 ** 3 },
      }),
    );
    const out = await (await launch(f.request)).finish();
    expect(out.code).toBe(125);
    expect(out.result).toMatchObject({
      status: 'refused',
      reason: 'run-admission-disk-insufficient',
      detail: expect.stringContaining('requested=8388608 B'),
    });
    expect(out.stdout).toBe('');
    expect((await readRunAdmissions(f.state)).admissions).toEqual([]);
  },
  30000,
);

const cancellationSignals: NodeJS.Signals[] = ['SIGTERM', 'SIGKILL'];
for (const signal of cancellationSignals)
  nativeTest(
    `installed cache lease survives ${signal} until scope cleanup`,
    async () => {
      const f = await fixture();
      const marker = path.join(f.scratch, 'started');
      const first = await launch({
        ...f.request,
        cacheAccess: 'writer',
        executable: '/bin/sh',
        args: ['-c', 'touch "$1"; while :; do sleep 1; done', 'fixture', marker],
      });
      try {
        /* A scope and a workload start in seconds on a node under load: wait for the fact or the launcher's end. */
        await until(
          () => existsSync(marker) || first.child.exitCode !== null,
          20_000,
          'the workload started, or its launcher ended without starting it',
        );
        expect(existsSync(marker)).toBe(true);
        const blocked = await (
          await launch({ ...f.request, cacheAccess: 'maintenance' })
        ).finish();
        expect(blocked.result).toMatchObject({
          status: 'refused',
          reason: 'run-admission-cache-busy',
        });
        first.child.kill(signal);
        await first.child.exited;
        await until(
          async () =>
            !(await readRunAdmissions(f.state)).admissions.some(
              (row) => row.workload?.phase === 'running',
            ),
          20_000,
          'the killed workload left its admission',
        );
        const next = await (
          await launch({ ...f.request, cacheAccess: 'maintenance' })
        ).finish();
        expect(next.result).toMatchObject({
          status: 'completed',
          exitCode: 0,
          reason: null,
        });
        expect((await readRunAdmissions(f.state)).admissions).toEqual([]);
      } finally {
        if (first.child.exitCode === null) first.child.kill('SIGKILL');
        await first.child.exited;
        for (const row of (await readRunAdmissions(f.state)).admissions)
          await releaseRun({ stateRoot: f.state, admissionId: row.admissionId });
      }
    },
    60000,
  );
