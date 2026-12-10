import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { admitRun, readRunAdmissions, releaseRun } from '../src/run/admission.ts';
import {
  RunWorkloadExitSchema,
  RunWorkloadManifestSchema,
} from '../src/run/workload/contract.ts';
import {
  closeRunWorkloadScope,
  runWorkloadManagerCommand,
} from '../src/run/workload/scope.ts';
import { runNodeWorkload } from '../src/run/workload.ts';
import { cachedCompilation } from './fixtures/compiled-binary.ts';
import { sourceDigest } from './fixtures/source-digest.ts';

const SOURCE_GUARD = path.resolve(import.meta.dir, '../src/run/workload/guard-cli.ts');
const RELEASE_SOURCE_ROOT = path.resolve(import.meta.dir, '../src');

async function compiledWorkloadGuard(destination: string): Promise<string> {
  const digest = await sourceDigest(RELEASE_SOURCE_ROOT);
  await cachedCompilation({
    name: `workload-guard-${Bun.version}-${process.platform}-${process.arch}-${digest}`,
    destination,
    compileInto: async (staged) => {
      const built = await runProcess(
        [process.execPath, 'build', '--compile', SOURCE_GUARD, '--outfile', staged],
        process.cwd(),
        { timeoutMs: 60_000 },
      );
      if (built.exitCode !== 0 || built.stderr !== '')
        throw new Error(
          `workload guard compilation failed (exit ${built.exitCode}): ${built.stderr}`,
        );
    },
  });
  return destination;
}

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const tempRoot = temporaryRoots({
  beforeRemoval: async (root) => {
    for (const entry of (await readRunAdmissions(path.join(root, 'state'))).admissions)
      await releaseRun({
        stateRoot: path.join(root, 'state'),
        admissionId: entry.admissionId,
      });
  },
});
async function fixture() {
  const root = await tempRoot('run-workload-native-');
  const profileFile = path.join(root, 'profile.json');
  const scratchRoot = path.join(root, 'scratch');
  const stateRoot = path.join(root, 'state');
  await mkdir(scratchRoot);
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-example',
      environment: 'production',
      stateRoot,
    }),
  );
  await writeFile(
    path.join(root, 'run-envelope.json'),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 256, cpuPercent: 100, scratchMb: 8 },
        concurrentRuns: 1,
        placement: { manager: 'system', slice: 'system.slice' },
      },
    }),
  );
  return { root, profileFile, scratchRoot, stateRoot };
}
function options(context: Awaited<ReturnType<typeof fixture>>) {
  return {
    label: 'native-fixture',
    profileFile: context.profileFile,
    mode: 'disposable',
    executable: '/bin/printf',
    args: ['hello'],
    cwd: context.root,
    scratchRoot: context.scratchRoot,
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  } satisfies Parameters<typeof runNodeWorkload>[0];
}

test('resident mode refuses without occupying the build slot', async () => {
  const context = await fixture();
  const outcome = await runNodeWorkload({ ...options(context), mode: 'resident' });
  expect(outcome.status).toBe('refused');
  if (outcome.status === 'refused')
    expect(outcome.reason).toBe('run-workload-resident-unsupported');
  expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
});

test('stdin cap refuses before a registry or payload is created', async () => {
  const context = await fixture();
  await expect(
    runNodeWorkload({ ...options(context), stdin: new Uint8Array(4), maxStdinBytes: 3 }),
  ).rejects.toThrow('run-workload-stdin-budget-exceeded');
  expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
});

nativeTest(
  'unknown or already exceeded scratch refuses before payload side effects',
  async () => {
    const context = await fixture();
    const marker = path.join(context.root, 'payload-side-effect');
    const payload = { ...options(context), executable: '/bin/touch', args: [marker] };
    await rm(context.scratchRoot, { recursive: true });
    await writeFile(context.scratchRoot, 'not a directory');
    await expect(runNodeWorkload(payload)).rejects.toThrow(
      'run-scratch-measurement-unavailable',
    );
    expect(await Bun.file(marker).exists()).toBe(false);
    expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
    await rm(context.scratchRoot);
    await mkdir(context.scratchRoot);
    await writeFile(
      path.join(context.scratchRoot, 'existing'),
      new Uint8Array(9 * 1024 * 1024),
    );
    const refused = await runNodeWorkload(payload);
    expect(refused.status).toBe('refused');
    if (refused.status === 'refused')
      expect(refused.reason).toBe('run-workload-scratch-exceeded');
    expect(await Bun.file(marker).exists()).toBe(false);
    expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
  },
);

nativeTest(
  'a kernel memory overshoot ends only the disposable scope and returns capacity',
  async () => {
    const context = await fixture();
    const running = runNodeWorkload({
      ...options(context),
      executable: '/usr/bin/python3',
      args: ['-c', 'import time; b=bytearray(768*1024*1024); time.sleep(20)'],
    });
    await expect(running).rejects.toThrow('run-workload-memory-exceeded');
    expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
    expect(() => process.kill(process.pid, 0)).not.toThrow();
    const next = await runNodeWorkload(options(context));
    expect(next.status).toBe('completed');
  },
);

nativeTest(
  'source guard delivers binary stdout/stderr and returns an empty whole-tree registry',
  async () => {
    const context = await fixture();
    const outcome = await runNodeWorkload({
      ...options(context),
      executable: '/bin/bash',
      args: ['-c', "printf '\\000\\200\\377'; printf error >&2"],
    });
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.exitCode).toBe(0);
      expect([...outcome.stdout]).toEqual([0, 128, 255]);
      expect(new TextDecoder().decode(outcome.stderr)).toBe('error');
    }
    expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
  },
);

nativeTest(
  'protected and ordinary callers keep their priority while source and compiled payload trees use zero',
  async () => {
    const context = await fixture();
    const callerScore = await readFile('/proc/self/oom_score_adj', 'utf8');
    const consumer = path.join(context.root, 'priority-consumer.ts');
    const compiledGuard = path.join(context.root, 'priority-guard');
    await Promise.all([
      compiledWorkloadGuard(compiledGuard),
      writeFile(
        consumer,
        [
          `import {runNodeWorkload} from ${JSON.stringify(path.resolve(import.meta.dir, '../src/run/workload.ts'))};`,
          "const before = (await Bun.file('/proc/self/oom_score_adj').text()).trim();",
          `const guard = Bun.argv[2]; if (!guard) throw new Error('guard required');`,
          `const base = JSON.parse(Bun.argv[3] ?? '');`,
          `const outcome = await runNodeWorkload({...base,guardCommand:guard===${JSON.stringify(SOURCE_GUARD)}?[process.execPath,guard]:[guard],executable:'/bin/bash',args:['-c','cat /proc/self/oom_score_adj; /bin/bash -c "cat /proc/self/oom_score_adj"']});`,
          "if(outcome.status!=='completed'||outcome.exitCode!==0) throw new Error(JSON.stringify(outcome));",
          "const after=(await Bun.file('/proc/self/oom_score_adj').text()).trim();",
          'console.log(JSON.stringify({before,after,payload:new TextDecoder().decode(outcome.stdout).trim()}));',
        ].join('\n'),
      ),
    ]);
    const cases = [-900, 0].flatMap((score) =>
      [SOURCE_GUARD, compiledGuard].map((guard) => ({ score, guard })),
    );
    await Promise.all(
      cases.map(async ({ score, guard }) => {
        const caseContext = await fixture();
        const result = await runProcess(
          [
            '/usr/bin/python3',
            '-c',
            'import os,sys;open("/proc/self/oom_score_adj","w").write(sys.argv[1]);os.execv(sys.argv[2],sys.argv[2:])',
            String(score),
            process.execPath,
            consumer,
            guard,
            JSON.stringify(options(caseContext)),
          ],
          process.cwd(),
          { timeoutMs: 60_000 },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(
          JSON.stringify({
            before: String(score),
            after: String(score),
            payload: '0\n0',
          }),
        );
        expect((await readRunAdmissions(caseContext.stateRoot)).admissions).toEqual([]);
      }),
    );
    expect(await readFile('/proc/self/oom_score_adj', 'utf8')).toBe(callerScore);
  },
  90000,
);

nativeTest(
  'the same shipped guard executes as a compiled binary',
  async () => {
    const context = await fixture();
    const guard = path.join(context.root, 'compiled-guard');
    const source = path.join(context.root, 'consumer.ts');
    const executable = path.join(context.root, 'compiled-consumer');
    await writeFile(
      source,
      `import {runNodeWorkload} from ${JSON.stringify(path.resolve(import.meta.dir, '../src/run/workload.ts'))};const guard=Bun.argv[2];const result=await runNodeWorkload({...${JSON.stringify(options(context))},...(guard?{guardCommand:[guard]}:{})});console.log(JSON.stringify({status:result.status,reason:result.reason,stdout:result.status==='completed'?new TextDecoder().decode(result.stdout):null}));process.exit(0);`,
    );
    const [, compile] = await Promise.all([
      compiledWorkloadGuard(guard),
      runProcess(
        [process.execPath, 'build', '--compile', source, '--outfile', executable],
        process.cwd(),
        { timeoutMs: 60_000 },
      ),
    ]);
    expect(compile.exitCode).toBe(0);
    expect(compile.stderr).toBe('');
    const {
      exitCode: refusedExit,
      stdout: refusedOutput,
      stderr: refusedError,
    } = await runProcess([executable], process.cwd(), { exact: true });
    expect(refusedExit).toBe(0);
    expect(refusedError).toBe('');
    expect(refusedOutput).toContain('run-workload-guard-unavailable');
    const {
      exitCode: acceptedExit,
      stdout: acceptedOutput,
      stderr: acceptedError,
    } = await runProcess([executable, guard], process.cwd(), { exact: true });
    expect(acceptedExit).toBe(0);
    expect(acceptedError).toBe('');
    expect(acceptedOutput).toContain('"status":"completed"');
    expect(acceptedOutput).toContain('"stdout":"hello"');
    expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
  },
  90_000,
);

nativeTest(
  'cancellation stops forked descendants before returning the slot and preserves the caller reason',
  async () => {
    const context = await fixture();
    const ready = path.join(context.root, 'ready');
    const controller = new AbortController();
    const reason = new Error('caller stopped workload');
    const running = runNodeWorkload({
      ...options(context),
      budget: { memoryMb: 192, cpuPercent: 50, scratchMb: 4 },
      executable: '/bin/bash',
      args: ['-c', 'sleep 20 & printf ready > "$1"; wait', 'fixture', ready],
      signal: controller.signal,
    });
    void running.catch(() => undefined);
    await until(() => Bun.file(ready).exists());
    expect((await readRunAdmissions(context.stateRoot)).admissions).toHaveLength(1);
    expect((await readRunAdmissions(context.stateRoot)).admissions[0]?.budget).toEqual({
      memoryMb: 192,
      cpuPercent: 50,
      scratchMb: 4,
    });
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
    const next = await runNodeWorkload(options(context));
    expect(next.status).toBe('completed');
  },
);

nativeTest(
  'a supervisor SIGKILL cannot admit a replacement while its old cgroup remains populated',
  async () => {
    const context = await fixture();
    const ready = path.join(context.root, 'ready');
    const module = path.resolve(import.meta.dir, '../src/run/workload.ts');
    const script = `import {runNodeWorkload} from ${JSON.stringify(module)};await runNodeWorkload(${JSON.stringify({ ...options(context), executable: '/bin/bash', args: ['-c', 'sleep 20 & printf %s $! > "$1"; wait', 'fixture', ready] })});`;
    const caller = spawnUnderTest([process.execPath, '--eval', script], {
      cwd: path.resolve(import.meta.dir, '..'),
      stdout: 'ignore',
      stderr: 'pipe',
    });
    try {
      await until(() => Bun.file(ready).exists());
      const [before] = (await readRunAdmissions(context.stateRoot)).admissions;
      if (!before?.workload) throw new Error('workload-record-missing');
      expect(before.workload.phase).toBe('running');
      const oldManifest = path.join(
        context.stateRoot,
        'workloads',
        before.admissionId,
        'launch.json',
      );
      expect(await Bun.file(oldManifest).exists()).toBe(true);
      const query = await runWorkloadManagerCommand(before.workload, [
        'show',
        before.workload.unit,
        '--property=ControlGroup',
        '--value',
      ]);
      expect(query.exitCode).toBe(0);
      const group = new TextDecoder().decode(query.stdout).trim();
      expect(before.workload.cgroup).toBe(group);
      const directory = path.join('/sys/fs/cgroup', group);
      const pids = (await readFile(path.join(directory, 'cgroup.procs'), 'utf8'))
        .trim()
        .split('\n')
        .map(Number);
      let guardian: number | undefined;
      for (const pid of pids) {
        const command = await readFile(`/proc/${pid}/cmdline`, 'utf8');
        if (command.includes('run/workload/guard-cli.ts')) guardian = pid;
      }
      if (!guardian) throw new Error('native-guardian-pid-missing');
      process.kill(guardian, 'SIGSTOP');
      await until(async () =>
        (await readFile(`/proc/${guardian}/stat`, 'utf8')).includes(') T '),
      );
      caller.kill('SIGKILL');
      await caller.exited;
      expect(await readFile(path.join(directory, 'cgroup.events'), 'utf8')).toContain(
        'populated 1',
      );
      const childPid = Number(await readFile(ready, 'utf8'));
      expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
      expect(() => process.kill(childPid, 0)).not.toThrow();
      const next = await runNodeWorkload(options(context));
      expect(next.status).toBe('completed');
      expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
      expect(await Bun.file(oldManifest).exists()).toBe(false);
      // The manager's whole-cgroup check must pass, including children reparented by SIGKILL.
      await closeRunWorkloadScope({ ...before.workload, phase: 'closing' });
      const after = await readFile(path.join(directory, 'cgroup.events'), 'utf8').catch(
        (error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return 'gone';
          throw error;
        },
      );
      expect(after === 'gone' || after.includes('populated 0')).toBe(true);
      expect(() => process.kill(process.pid, 0)).not.toThrow();
    } finally {
      await stopProcessGroup(caller);
      await caller.exited;
    }
  },
);

nativeTest(
  'a delayed unit cannot spawn payload after its pending admission token was removed',
  async () => {
    const context = await fixture();
    const unit = `devkit-workload-${randomUUID()}.scope`;
    const scope = { unit, manager: 'system', phase: 'pending' } satisfies NonNullable<
      Parameters<typeof admitRun>[0]['workload']
    >;
    const admission = await admitRun({
      stateRoot: context.stateRoot,
      concurrentRuns: 1,
      label: 'delayed',
      workload: scope,
    });
    if (admission.status !== 'admitted') throw new Error('fixture-not-admitted');
    const marker = path.join(context.root, 'payload-marker');
    const manifestFile = path.join(context.root, 'late.json');
    const manifest = RunWorkloadManifestSchema.parse({
      stateRoot: context.stateRoot,
      admissionId: admission.admissionId,
      unit,
      scratchRoot: context.scratchRoot,
      scratchMb: 8,
      payload: {
        executable: '/bin/touch',
        args: [marker],
        cwd: context.root,
        env: {},
        envPolicy: 'declared-only',
        timeoutMs: 1000,
        maxOutputBytes: 65536,
        maxStdinBytes: 1024,
        killGraceMs: 0,
        cleanupTimeoutMs: 1000,
      },
    });
    await writeFile(manifestFile, JSON.stringify(manifest));
    await admission.release();
    const child = spawnUnderTest(
      [
        'systemd-run',
        '--system',
        '--scope',
        '--quiet',
        '--collect',
        `--unit=${unit}`,
        '--',
        process.execPath,
        path.resolve(import.meta.dir, '../src/run/workload/guard-cli.ts'),
        manifestFile,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      const stderr = await streamText(child.stderr);
      expect(await child.exited).not.toBe(0);
      expect(stderr).toBe('');
      const terminal = RunWorkloadExitSchema.parse(
        JSON.parse(await readFile(`${manifestFile}.exit`, 'utf8')),
      );
      expect(terminal.reason).toContain('run-workload-launch-fenced');
      expect(await Bun.file(marker).exists()).toBe(false);
      expect((await readRunAdmissions(context.stateRoot)).admissions).toEqual([]);
    } finally {
      await closeRunWorkloadScope({ ...scope, phase: 'closing' });
      await stopProcessGroup(child);
      await child.exited;
    }
  },
);
