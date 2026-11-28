import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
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
import { admitRun, readRunAdmissions, releaseRun } from '../src/run/admission.ts';
import {
  closeRunWorkloadScope,
  RunWorkloadScopeSchema,
  runWorkloadManagerCommand,
} from '../src/run/workload/scope.ts';

const tempRoot = temporaryRoots();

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
        2_000,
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
