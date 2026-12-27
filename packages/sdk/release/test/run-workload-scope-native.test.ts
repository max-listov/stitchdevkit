import { describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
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
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { runShardedBunTestInNodePlace } from '../src/node/bun-test-shards.ts';
import type { NodeRunPlace } from '../src/node/run-place-acquire.ts';
import { runInNodePlace } from '../src/node/run-place-command.ts';
import { admitRun, releaseRun } from '../src/run/admission.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { runEnvelopeCommand } from '../src/run/envelope.ts';
import {
  closeRunWorkloadScope,
  RunWorkloadScopeSchema,
  runWorkloadManagerCommand,
} from '../src/run/workload/scope.ts';
import { manualInterrupts } from './fixtures/run-interrupts.ts';

const tempRoot = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);

testRequiring(
  missingFrom(
    needs.linux(),
    existsSync(`/run/user/${process.getuid?.()}`)
      ? null
      : 'a systemd user manager (/run/user/<uid>)',
  ),
)('user manager tools ignore a substituted env executable in ambient PATH', async () => {
  const root = await tempRoot('run-manager-path-');
  const marker = path.join(root, 'substituted-env');
  const fakeEnv = path.join(root, 'env');
  await writeFile(
    fakeEnv,
    `#!/bin/sh\n/bin/touch ${JSON.stringify(marker)}\necho LoadState=not-found\nexit 4\n`,
  );
  await chmod(fakeEnv, 0o755);
  const scopeModule = path.resolve(import.meta.dir, '../src/run/workload/scope.ts');
  const envelopeModule = path.resolve(import.meta.dir, '../src/run/envelope-stop.ts');
  const unit = `devkit-workload-${randomUUID()}.scope`;
  const script = [
    `import {runWorkloadManagerCommand} from ${JSON.stringify(scopeModule)};`,
    `import {userManagerPrefix} from ${JSON.stringify(envelopeModule)};`,
    "import {runNativeCommand} from 'stitchkit/process';",
    "const prefix=userManagerPrefix('user');if(prefix[0]!=='env')throw new Error('fixture-missing-env-prefix');",
    `const args=['show',${JSON.stringify(unit)},'--property=LoadState'];`,
    `const observed=await runWorkloadManagerCommand({unit:${JSON.stringify(unit)},manager:'user',phase:'pending'},args);`,
    "const baseline=await runNativeCommand({executable:'/usr/bin/env',args:[...prefix.slice(1),'/usr/bin/systemctl','--user',...args],envPolicy:'ambient',timeoutMs:2000,maxOutputBytes:65536,capture:true});",
    'const project=(r)=>({exitCode:r.exitCode,stdout:[...r.stdout],stderr:[...r.stderr]});console.log(JSON.stringify({observed:project(observed),baseline:project(baseline)}));',
  ].join('\n');
  const { stdout, stderr, exitCode } = await runProcess(
    [process.execPath, '--eval', script],
    path.resolve(import.meta.dir, '..'),
    {
      exact: true,
      environmentWith: { PATH: `${root}:/usr/bin:/bin`, XDG_RUNTIME_DIR: undefined },
    },
  );
  expect(exitCode).toBe(0);
  expect(stderr).toBe('');
  const result = JSON.parse(stdout);
  expect(result.observed).toEqual(result.baseline);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test('running scope identity requires a measured cgroup without path traversal', () => {
  const running = {
    unit: `devkit-workload-${randomUUID()}.scope`,
    manager: 'system',
    phase: 'running',
  };
  expect(RunWorkloadScopeSchema.safeParse(running).success).toBe(false);
  expect(
    RunWorkloadScopeSchema.safeParse({ ...running, cgroup: '/system.slice/../other' })
      .success,
  ).toBe(false);
  expect(
    RunWorkloadScopeSchema.safeParse({
      ...running,
      cgroup: `/system.slice/${running.unit}`,
    }).success,
  ).toBe(true);
});

testRequiring(missingFrom(needs.linux(), needs.root(), needs.systemd()))(
  'manager absence cannot release a kernel-populated workload or its manifest',
  async () => {
    const stateRoot = await tempRoot('run-workload-manager-loss-');
    const unit = `devkit-workload-${randomUUID()}.scope`;
    const scope = RunWorkloadScopeSchema.parse({
      unit,
      manager: 'system',
      phase: 'pending',
    });
    const holder = spawnUnderTest(
      [
        '/usr/bin/systemd-run',
        '--system',
        '--scope',
        '--quiet',
        `--unit=${unit}`,
        '--',
        '/bin/sleep',
        '20',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    try {
      const cgroup = await untilRead(
        async () => {
          const query = await runWorkloadManagerCommand(scope, [
            'show',
            unit,
            '--property=ControlGroup',
            '--value',
          ]);
          return query.exitCode === 0
            ? new TextDecoder().decode(query.stdout).trim()
            : '';
        },
        (found) => found !== '',
        15_000,
        'fixture-cgroup-unavailable',
      );
      scope.cgroup = cgroup;
      scope.phase = 'running';
      const admission = await admitRun({
        stateRoot,
        concurrentRuns: 1,
        label: 'manager-loss',
        workload: scope,
      });
      if (admission.status !== 'admitted') throw new Error('fixture-not-admitted');
      const manifest = path.join(
        stateRoot,
        'workloads',
        admission.admissionId,
        'launch.json',
      );
      await mkdir(path.dirname(manifest), { recursive: true });
      await writeFile(manifest, 'private launch fields');
      const module = path.resolve(import.meta.dir, '../src/run/admission.ts');
      const managerAbsent =
        'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n';
      const script = `import {mock} from 'bun:test';const actual=await import('stitchkit/process');mock.module('stitchkit/process',()=>({...actual,runNativeCommand:async()=>({exitCode:4,signal:null,stdout:new TextEncoder().encode(${JSON.stringify(managerAbsent)}),stderr:new Uint8Array()})}));const {releaseRun}=await import(${JSON.stringify(module)});try{await releaseRun(${JSON.stringify({ stateRoot, admissionId: admission.admissionId })});console.log('released');}catch(error){console.log(error.message);process.exitCode=1;}`;
      const probe = async () => {
        const { stdout, stderr, exitCode } = await runProcess(
          [process.execPath, '--eval', script],
          path.resolve(import.meta.dir, '..'),
          { exact: true },
        );
        return { stdout, stderr, exitCode };
      };
      expect(
        await readFile(path.join('/sys/fs/cgroup', cgroup, 'cgroup.events'), 'utf8'),
      ).toContain('populated 1');
      const refused = await probe();
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toBe('');
      expect(refused.stdout).toContain('manager lost a still populated cgroup');
      expect((await readRunAdmissions(stateRoot)).admissions[0]?.workload?.phase).toBe(
        'closing',
      );
      expect(await Bun.file(manifest).exists()).toBe(true);
      await closeRunWorkloadScope({ ...scope, phase: 'closing' });
      await holder.exited;
      const empty = await probe();
      expect(empty).toEqual({ stdout: 'released\n', stderr: '', exitCode: 0 });
      expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
      expect(await Bun.file(manifest).exists()).toBe(false);
    } finally {
      await closeRunWorkloadScope({ ...scope, phase: 'closing' });
      await holder.exited;
      await stopProcessGroup(holder);
      for (const entry of (await readRunAdmissions(stateRoot)).admissions)
        await releaseRun({ stateRoot, admissionId: entry.admissionId });
    }
  },
);

/** A place granted in a real scope of `memoryMb`, as the node would grant it. */
function realScopePlace(memoryMb: number): Extract<NodeRunPlace, { status: 'granted' }> {
  const unit = `devkit-run-${randomBytes(6).toString('hex')}.scope`;
  return {
    status: 'granted',
    held: { unit, manager: 'system', scratchBytes: 1_024 ** 3, cpuPercent: 200 },
    wrapper: runEnvelopeCommand(
      { memoryMb, cpuPercent: 200, scratchMb: 1_024 },
      { unit, manager: 'system', runtimeMaxSeconds: 240 },
    ),
    memoryMb,
    release: async () => {},
  };
}

/** A program that takes memory until the kernel stops it. */
const ALLOCATE = [
  'const kept = [];',
  'for (;;) {',
  '  kept.push(Buffer.alloc(8 * 1024 * 1024, 1));',
  '  await Bun.sleep(5);',
  '}',
].join('\n');

/*
 * Which code a run killed for memory ends with is a race, not a fact: 143 when systemd stops the
 * scope (`OOMPolicy=stop`) before the run's own process has ended, 137 when that process reports
 * the killed child first. Both were measured on this test. The fact is the kill, which systemd
 * writes to the unit's journal and `run-memory-exceeded:` is read from, so that is what these
 * tests hold the run to, beside a failure that is not memory and must not be called memory.
 */
const KILLED_FOR_MEMORY = [137, 143];

describe('a run the kernel killed for memory', () => {
  nativeTest(
    'says run-memory-exceeded with its scope, peak and envelope; a failure for another reason does not',
    async () => {
      const root = await tempRoot('oom-run-');
      const allocate = path.join(root, 'allocate.ts');
      await writeFile(allocate, ALLOCATE);
      /* The kernel kills the allocating child; systemd stops the shell that is still waiting. */
      const survivor = `${process.execPath} ${allocate} & sleep 120; wait`;
      const run = async (argv: [string, ...string[]]) => {
        const place = realScopePlace(128);
        const lines: string[] = [];
        const outcome = await runInNodePlace({
          label: 'oom-run',
          argv,
          report: (line) => lines.push(line),
          deps: {
            held: () => null,
            disk: null,
            interrupts: manualInterrupts(),
            take: async () => place,
            scopeMemory: {},
          },
        });
        return { outcome, lines, unit: place.held?.unit ?? '' };
      };

      const killed = await run(['/bin/sh', '-c', survivor]);
      expect(killed.outcome.status).toBe('ran');
      expect(KILLED_FOR_MEMORY).toContain(
        killed.outcome.status === 'ran' ? killed.outcome.exitCode : -1,
      );
      const refusal = killed.lines.find((line) =>
        line.startsWith('run-memory-exceeded:'),
      );
      expect(refusal).toContain(killed.unit);
      expect(refusal).toContain('(oom-kill)');
      expect(refusal).toContain('envelope 128 MiB');
      expect(refusal).toMatch(/peak (\d+ MiB|at the envelope)/u);

      const failed = await run(['/bin/sh', '-c', 'exit 3']);
      expect(failed.outcome).toEqual({ status: 'ran', exitCode: 3 });
      expect(failed.lines.some((line) => line.includes('run-memory-exceeded'))).toBe(
        false,
      );
    },
  );

  nativeTest(
    'says it when one of the shards is the process the kernel killed',
    async () => {
      const root = await tempRoot('oom-shards-');
      await writeFile(
        path.join(root, 'grows.test.ts'),
        `import { test } from 'bun:test';\ntest('grows', async () => {\n${ALLOCATE}\n}, 200_000);\n`,
      );
      await writeFile(
        path.join(root, 'small.test.ts'),
        `import { expect, test } from 'bun:test';\ntest('small', () => expect(1).toBe(1));\n`,
      );
      const place = realScopePlace(512);
      const lines: string[] = [];
      const outcome = await runShardedBunTestInNodePlace({
        label: 'oom-shards',
        kind: 'test',
        shards: 2,
        argv: ['bun', 'test', '--timeout', '200000', '.'],
        cwd: root,
        runtimeMaxSeconds: 240,
        report: (line) => lines.push(line),
        deps: {
          held: () => null,
          heldQueue: async () => null,
          disk: null,
          interrupts: manualInterrupts(),
          take: async () => place,
          scopeMemory: {},
        },
      });
      expect(outcome.status).toBe('ran');
      expect(KILLED_FOR_MEMORY).toContain(
        outcome.status === 'ran' ? outcome.exitCode : -1,
      );
      const refusal = lines.find((line) => line.startsWith('run-memory-exceeded:'));
      expect(refusal).toContain(place.held?.unit ?? 'missing');
      expect(refusal).toContain('(oom-kill)');
      expect(refusal).toContain('envelope 512 MiB');
      expect(refusal).toMatch(/peak (\d+ MiB|at the envelope)/u);
    },
  );
});
