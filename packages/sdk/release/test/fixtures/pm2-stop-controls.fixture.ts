import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { Pm2StopFailure, stopPm2Waves } from '../../src/adapters/pm2-stop.ts';
import { Pm2StopRowSchema } from '../../src/adapters/pm2-stop-instance.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import type { ProcessStopEvidence } from '../../src/process/process-activation-stop.ts';
import { createReleaseFixture } from '../project-fixture.ts';

const temp = temporaryRoots();
for (const mode of [
  'accepted',
  'missing-before',
  'missing-exit',
  'conflict',
  'arbitrary-7',
  'killed',
  'wrong-instance',
  'post-stop-instance-drift',
  'pre-stopped',
]) {
  test(`stop barrier provider control: ${mode}`, async () => {
    const f = await createReleaseFixture();
    const root = await temp('stop-control-');
    const manager = Bun.env.PM2_HOME;
    if (!manager) throw new Error('Private manager path required');
    await mkdir(manager, { recursive: true });
    const row = (name: string, pmId: number, pid: number) =>
      Pm2StopRowSchema.parse({
        name,
        pid,
        pm_id: pmId,
        pm2_env: {
          status: 'online',
          pm_uptime: 100,
          restart_time: 0,
          pm_cwd: f.root,
          pm_exec_path: path.join(f.root, `${name}.js`),
          args: [],
          node_args: [],
          exec_interpreter: process.execPath,
          kill_timeout: 100,
          DEVKIT_RELEASE_SHA: f.sha,
          DEVKIT_RELEASE_ROOT: f.root,
        },
      });
    const expected = { web: row('web', 1, 42), api: row('api', 2, 43) };
    const state = path.join(root, 'rows.json');
    const calls = path.join(root, 'calls.jsonl');
    const journal = path.join(manager, 'pm2.log');
    await rm(journal, { force: true });
    if (mode !== 'missing-before')
      await writeFile(
        journal,
        'App [web:1] exited with code [130] via signal [SIGINT]\n',
      );
    const rows = Object.values(expected).map((r) => ({
      ...r,
      pm2_env: { ...r.pm2_env },
    }));
    if (mode === 'wrong-instance' && rows[0]) rows[0].pid++;
    if (mode === 'pre-stopped' && rows[0]) {
      rows[0].pid = 0;
      rows[0].pm2_env.status = 'stopped';
    }
    await writeFile(state, JSON.stringify(rows));
    const executable = path.join(root, 'pm2');
    await writeFile(
      executable,
      `#!${process.execPath}
const fs=require('node:fs');
const argv=process.argv.slice(2); const file=${JSON.stringify(state)};
const rows=JSON.parse(fs.readFileSync(file,'utf8'));
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(argv)+'\\n');
if(argv[0]==='jlist'){console.log(JSON.stringify(rows));process.exit(0);}
const id=Number(argv[1]);const row=rows.find(r=>r.pm_id===id);
if(argv[0]==='stop'&&row){
 row.pid=0;row.pm2_env.status='stopped';
 ${mode === 'post-stop-instance-drift' ? 'row.pm2_env.pm_uptime++;' : ''}
 const code=row.name==='api'?0:${mode === 'arbitrary-7' ? 7 : mode === 'killed' ? 0 : 130};
 row.pm2_env.exit_code=${mode === 'conflict' ? '0' : 'code'};
 ${mode === 'missing-exit' ? '' : `fs.appendFileSync(${JSON.stringify(journal)},'App ['+row.name+':'+id+'] exited with code ['+code+'] via signal [${mode === 'killed' ? 'SIGKILL' : 'SIGINT'}]\\n');`}
 fs.writeFileSync(file,JSON.stringify(rows));process.exit(0);
}
if(argv[0]==='delete'){fs.writeFileSync(file,JSON.stringify(rows.filter(r=>r.pm_id!==id)));process.exit(0);}
process.exit(3);
`,
    );
    await chmod(executable, 0o700);
    const context: ReleaseProcessContext = {
      project: f.project,
      sha: f.sha,
      releaseRoot: f.root,
      stateRoot: path.join(f.runtimeRoot, 'state'),
      currentLink: path.join(f.runtimeRoot, 'current'),
    };
    const evidence: ProcessStopEvidence[] = [];
    const execute = () =>
      stopPm2Waves({
        context,
        waves: [['web'], ['api']],
        environment: { PATH: root },
        evidence,
        expectedInstances: expected,
        policies: {
          web: {
            source: 'generation',
            generationDigest: 'a'.repeat(64),
            contract: { kind: 'signal-exit-code', codes: [130, 143] },
          },
        },
      });
    let failure: unknown;
    try {
      await execute();
    } catch (error) {
      failure = error;
    }
    const issued = (await readFile(calls, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    if (mode === 'accepted') {
      if (failure) throw failure;
      expect(evidence.map((e) => e.status)).toEqual(['clean', 'clean']);
      expect(evidence.every((e) => e.removed)).toBeTrue();
      expect(issued.filter((argv) => argv[0] === 'stop').map((argv) => argv[1])).toEqual([
        '1',
        '2',
      ]);
    } else {
      expect(failure).toBeInstanceOf(Pm2StopFailure);
      if (!(failure instanceof Pm2StopFailure)) throw failure;
      expect(failure.processName).toBe('web');
      expect(evidence[1]).toMatchObject({
        name: 'api',
        status: 'untouched',
        commandIssued: false,
        observedStopped: null,
      });
      expect(issued.some((argv) => argv[0] === 'stop' && argv[1] === '2')).toBeFalse();
      expect(issued.some((argv) => argv[0] === 'delete')).toBeFalse();
      if (
        mode === 'missing-before' ||
        mode === 'wrong-instance' ||
        mode === 'pre-stopped'
      )
        expect(evidence[0]?.commandIssued).toBeFalse();
      if (mode === 'missing-exit' || mode === 'missing-before')
        expect(failure.code).toBe('exit-evidence-unavailable');
      if (mode === 'post-stop-instance-drift') {
        expect(failure.code).toBe('stop-readback');
        expect(evidence[0]?.observedStopped).toBeNull();
        expect(evidence[0]?.exitCode).toBeNull();
      }
      if (['conflict', 'arbitrary-7', 'killed'].includes(mode))
        expect(failure.code).toBe('unclean-exit');
    }
  });
}
