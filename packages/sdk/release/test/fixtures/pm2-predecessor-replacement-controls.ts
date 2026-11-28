import { expect } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  observeProcessInstance,
  type ProcessInstance,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import { restoreStoppedPm2Predecessors } from '../../src/adapters/index.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../../src/engine/metadata.ts';
import {
  activeRoot,
  attempt,
  failedActivation,
  frozen,
  names,
  pm2,
  ready,
  replacementFixture,
  selected,
  stops,
} from './pm2-predecessor-replacement-state.ts';

function causeText(value: unknown): string {
  if (!(value instanceof Error)) return String(value);
  return [
    String(value),
    value.cause === undefined ? '' : causeText(value.cause),
    ...(value instanceof AggregateError ? value.errors.map(causeText) : []),
  ].join('\n');
}

/** Native PM2 still stops the real app; only one readback field is corrupted by this control. */
async function mismatchedReadback(root: string) {
  const executable = Bun.which('pm2');
  if (!executable) throw new Error('Native pm2 executable missing');
  const shimRoot = path.join(root, 'pm2-shim');
  await mkdir(shimRoot);
  const shim = path.join(shimRoot, 'pm2');
  await writeFile(
    shim,
    `#!${process.execPath}
const args=process.argv.slice(2);
const result=Bun.spawnSync([${JSON.stringify(executable)},...args],{stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:10000,maxBuffer:1048576});
if(result.exitedDueToTimeout||result.exitedDueToMaxBuffer||result.exitCode===null)process.exit(91);
let output=result.stdout;
if(args[0]==='jlist'&&result.exitCode===0){
 // A daemon spawned by this very call prints its banner before the list; only the list line is rewritten.
 const lines=new TextDecoder().decode(output).split('\\n');
 const at=lines.findLastIndex((line)=>line.trimStart().startsWith('['));
 const rows=JSON.parse(lines[at]);
 for(const row of rows)if(row.name==='backend'&&row.pm2_env.status==='stopped')row.pm2_env.exit_code=0;
 lines[at]=JSON.stringify(rows);
 output=new TextEncoder().encode(lines.join('\\n'));
}
process.stdout.write(output);process.stderr.write(result.stderr);process.exit(result.exitCode);
`,
  );
  await chmod(shim, 0o700);
  const previous = z.string().min(1).parse(Bun.env.PATH);
  Bun.env.PATH = `${shimRoot}:${previous}`;
  return () => {
    Bun.env.PATH = previous;
  };
}

export async function restoreControls() {
  const f = await replacementFixture();
  try {
    const immutable = await frozen(f.old);
    const request = await f.capture();
    await f.controls({ blocked: 'after-stop' });
    const { failure, activation } = await failedActivation(f.options(f.fixed, [request]));
    expect(failure.result.progress).toMatchObject({
      candidateStart: 'not-attempted',
      currentSwitch: 'not-attempted',
      activationCompleted: false,
    });
    const evidence = (await f.metadata()).processActivation;
    if (!evidence) throw new Error('Replacement partial failure lost durable evidence');
    expect(stops(evidence).find((stop) => stop.name === 'backend')).toMatchObject({
      commandIssued: true,
      observedStopped: true,
      exitCode: 1,
      journalExitCode: 1,
      replacement: { attempt: activation },
    });
    expect(
      stops(evidence)
        .filter((stop) => stop.removed)
        .map((stop) => stop.name),
    ).toEqual(['worker', 'web']);
    const context = { ...f.fixed, activation };
    const partial = await f.supervisor.inspect(f.fixed);
    const counts = () =>
      Promise.all(
        names.map((name) => readFile(path.join(f.stateRoot, `${name}-starts`), 'utf8')),
      );
    const partialCounts = await counts();
    await expect(
      restoreStoppedPm2Predecessors({
        context: { ...context, activation: attempt(f.fixed.sha) },
        evidence,
      }),
    ).rejects.toThrow('pm2-replacement-recovery-attempt-mismatch');
    expect(await f.supervisor.inspect(f.fixed)).toEqual(partial);
    expect(await counts()).toEqual(partialCounts);
    await expect(
      restoreStoppedPm2Predecessors({
        context,
        evidence: {
          ...evidence,
          activatedAt: new Date(Date.parse(evidence.activatedAt) + 1).toISOString(),
        },
      }),
    ).rejects.toThrow('pm2-replacement-recovery-checkpoint-mismatch-or-consumed');
    expect(await counts()).toEqual(partialCounts);

    const layout = createReleaseLayout(f.options(f.fixed));
    const checkpoint = await readReleaseMetadata(layout);
    await writeReleaseMetadata(layout, {
      ...checkpoint,
      pm2PredecessorRestore: {
        attemptId: activation.attemptId,
        activationId: activation.activationId,
        status: 'reserved',
        at: new Date().toISOString(),
      },
    });
    await expect(restoreStoppedPm2Predecessors({ context, evidence })).rejects.toThrow(
      'pm2-replacement-recovery-checkpoint-mismatch-or-consumed',
    );
    expect(await counts()).toEqual(partialCounts);
    // Restore the controlled checkpoint to qualify the independent successful recovery path.
    await writeReleaseMetadata(layout, checkpoint);
    await f.controls({});
    const backend = evidence.operations
      .flatMap((operation) => operation.stops ?? [])
      .find((stop) => stop.name === 'backend')?.replacement;
    const port = backend?.resources.listeners[0]?.port;
    if (!port) throw new Error('Recovery control needs a captured backend listener');
    const foreign = Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch: () => new Response('foreign recovery listener'),
    });
    try {
      await expect(restoreStoppedPm2Predecessors({ context, evidence })).rejects.toThrow(
        'pm2-predecessor-replacement-port-still-listening',
      );
      expect(await counts()).toEqual(partialCounts);
      expect(await f.supervisor.inspect(f.fixed)).toEqual(partial);
      expect((await readReleaseMetadata(layout)).pm2PredecessorRestore).toEqual(
        checkpoint.pm2PredecessorRestore,
      );
      expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(
        'foreign recovery listener',
      );
    } finally {
      await foreign.stop(true);
    }
    const restored = await restoreStoppedPm2Predecessors({
      context,
      evidence,
      async assertReady({ name, snapshot }) {
        await ready(f.old, { [name]: snapshot });
      },
    });
    expect(restored.restoredProcesses).toEqual(selected);
    expect(restored.readiness).toBe('checked');
    expect(restored.after.retained?.pid).toBe(f.initial.after.retained?.pid);
    expect((await f.metadata()).pm2PredecessorRestore).toMatchObject({
      status: 'restored',
      attemptId: activation.attemptId,
    });
    expect(await counts()).toEqual(['2', '1', '2', '2']);
    expect(await activeRoot(f.old)).toBe(f.old.releaseRoot);
    expect(await frozen(f.old)).toEqual(immutable);
    const restoredSnapshots = await f.supervisor.inspect(f.old);
    await expect(restoreStoppedPm2Predecessors({ context, evidence })).rejects.toThrow(
      'pm2-predecessor-restore-instance-drift: backend',
    );
    expect(await f.supervisor.inspect(f.old)).toEqual(restoredSnapshots);
    expect(await counts()).toEqual(['2', '1', '2', '2']);

    const nextRequest = await f.capture();
    expect(nextRequest.pid).not.toBe(request.pid);
    await f.controls({ blocked: 'after-stop' });
    const nextFailure = await failedActivation(f.options(f.fixed, [nextRequest]));
    expect(nextFailure.activation.attemptId).not.toBe(activation.attemptId);
    const nextEvidence = (await f.metadata()).processActivation;
    if (!nextEvidence)
      throw new Error('Fresh attempt lost its durable native checkpoint');
    const nextPartial = await f.supervisor.inspect(f.fixed);
    await expect(restoreStoppedPm2Predecessors({ context, evidence })).rejects.toThrow(
      'pm2-predecessor-restore-instance-drift: backend',
    );
    expect(await f.supervisor.inspect(f.fixed)).toEqual(nextPartial);
    expect(await counts()).toEqual(['2', '1', '2', '2']);
    await f.controls({});
    const second = await restoreStoppedPm2Predecessors({
      context: { ...f.fixed, activation: nextFailure.activation },
      evidence: nextEvidence,
      async assertReady({ name, snapshot }) {
        await ready(f.old, { [name]: snapshot });
      },
    });
    expect(second.restoredProcesses).toEqual(selected);
    expect(second.after.retained?.pid).toBe(f.initial.after.retained?.pid);
    expect((await f.metadata()).pm2PredecessorRestore).toMatchObject({
      status: 'restored',
      attemptId: nextFailure.activation.attemptId,
    });
    expect(await counts()).toEqual(['3', '1', '3', '3']);
    const secondSnapshots = await f.supervisor.inspect(f.old);
    await expect(
      restoreStoppedPm2Predecessors({
        context: { ...f.fixed, activation: nextFailure.activation },
        evidence: nextEvidence,
      }),
    ).rejects.toThrow('pm2-predecessor-restore-instance-drift: backend');
    expect(await f.supervisor.inspect(f.old)).toEqual(secondSnapshots);
    expect(await counts()).toEqual(['3', '1', '3', '3']);
    expect(await frozen(f.old)).toEqual(immutable);
    console.log('NATIVE_PM2_SCOPED_RECOVERY_VERIFIED');
  } finally {
    await pm2(['delete', 'all'], f.old.releaseRoot);
  }
}

async function survivingChildControl(mode: 'orphan-before-capture' | 'late-child') {
  const f = await replacementFixture();
  let childPid: number | undefined;
  let childInstance: ProcessInstance | undefined;
  const failures: unknown[] = [];
  try {
    if (mode === 'orphan-before-capture')
      expect(
        (
          await fetch(`${await f.origin()}/spawn-child`, {
            signal: AbortSignal.timeout(2000),
          })
        ).status,
      ).toBe(200);
    let assertLateRefusal: (() => Promise<void>) | undefined;
    if (mode === 'late-child') {
      // Stock PM2 kills every descendant in its pre-stop snapshot. A child born
      // during SIGINT is outside that snapshot and must still fence activation.
      const request = await f.capture();
      await f.controls({ stop: 'late-child' });
      // Defer every outcome assertion until the child epoch is owned by cleanup,
      // including the negative-control failure where activation was admitted.
      const outcome = await failedActivation(f.options(f.fixed, [request])).then(
        (value) => () => value,
        (error: unknown) => () => {
          throw error;
        },
      );
      assertLateRefusal = async () => {
        const { failure } = outcome();
        expect(causeText(failure)).toContain(
          'pm2-predecessor-resources-cgroup-unknown-member',
        );
        const evidence = (await f.metadata()).processActivation;
        if (!evidence) throw new Error('Late child refusal lost durable evidence');
        const backend = stops(evidence).find((stop) => stop.name === 'backend');
        expect(backend?.observedStopped).toBeTrue();
        expect(backend?.replacement?.request).toEqual(request);
        expect(evidence.progress?.candidateStart).toBe('not-attempted');
      };
    }
    await until(
      () => Bun.file(path.join(f.stateRoot, 'child-start')).exists(),
      5000,
      'Native child did not start',
    );
    const start = z
      .strictObject({ pid: z.number().int().positive(), executable: z.string() })
      .parse(await Bun.file(path.join(f.stateRoot, 'child-start')).json());
    childPid = start.pid;
    const observed = await observeProcessInstance(start.pid);
    if (observed.state !== 'observed')
      throw new Error('Own native child epoch unavailable', { cause: observed.cause });
    childInstance = observed.instance;
    await assertLateRefusal?.();
    const childFile = path.join(f.stateRoot, 'child.json');
    try {
      await until(
        async () => {
          const errorFile = Bun.file(path.join(f.stateRoot, 'child-error'));
          if (await errorFile.exists()) {
            const error = await errorFile.text();
            if (error) throw new Error(`Native child startup failed: ${error}`);
          }
          return Bun.file(childFile).exists();
        },
        5000,
        'Native child listener did not start',
      );
    } catch (cause) {
      throw new Error(
        `Child ${start.pid} (${start.executable}): ${await Bun.file(`/proc/${start.pid}/cmdline`).text()}`,
        { cause },
      );
    }
    const child = z
      .strictObject({
        pid: z.number().int().positive(),
        port: z.number().int().positive(),
      })
      .parse(await Bun.file(childFile).json());
    expect(child.pid).toBe(start.pid);
    if (mode === 'orphan-before-capture') {
      await expect(f.capture()).rejects.toThrow(
        'pm2-predecessor-resources-foreign-group-member',
      );
      expect((await f.supervisor.inspect(f.old)).backend?.pid).toBe(
        f.initial.after.backend?.pid,
      );
      expect(await Bun.file(path.join(f.stateRoot, 'backend-starts')).text()).toBe('1');
    }
    expect(await activeRoot(f.old)).toBe(f.old.releaseRoot);
    const response = await fetch(`http://127.0.0.1:${child.port}`, {
      signal: AbortSignal.timeout(2000),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('child');
    console.log(`NATIVE_PM2_CHILD_${mode}_REFUSED`);
  } catch (error) {
    failures.push(error);
  }
  try {
    if (childPid !== undefined && childInstance) {
      const owner = await probeProcessOwner(childPid, childInstance);
      if (owner.identity === 'matched' && owner.liveness === 'alive')
        process.kill(childPid, 'SIGKILL');
      else if (owner.identity !== 'pid-gone')
        throw new Error('Own native child cleanup epoch changed');
      await until(
        async () => !(await Bun.file(`/proc/${childPid}/stat`).exists()),
        5000,
        'Own native child was not reaped',
      );
    }
  } catch (error) {
    failures.push(error);
  }
  try {
    // Cleanup may signal a still-running predecessor or an unexpectedly admitted
    // candidate. Disarm the injected stop fault before either can spawn a child.
    await f.controls({});
    await pm2(['delete', 'all'], f.old.releaseRoot);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length)
    throw new AggregateError(failures, 'Native child refusal or cleanup failed');
}

export async function survivingChild() {
  await survivingChildControl('orphan-before-capture');
  await survivingChildControl('late-child');
  console.log('NATIVE_PM2_SURVIVING_CHILD_REFUSED');
}

export async function survivingListener() {
  const f = await replacementFixture();
  let holder: ReturnType<typeof Bun.serve> | undefined;
  const controller = new AbortController();
  const port = Number(await readFile(path.join(f.stateRoot, 'backend-port'), 'utf8'));
  try {
    const request = await f.capture();
    /*
     * The released port is taken inside the after-stop probe, which runs between the two port
     * checks of the replacement: the second check sees the listener however slow the node is.
     */
    await f.controls({ occupyAfterStop: true });
    const reached = path.join(f.stateRoot, 'after-stop-reached');
    const occupancy = until(
      async () => {
        if (controller.signal.aborted) return true;
        if (!(await Bun.file(reached).exists())) return false;
        try {
          holder = Bun.serve({
            hostname: '127.0.0.1',
            port,
            fetch: () => new Response('foreign listener'),
          });
          await writeFile(path.join(f.stateRoot, 'after-stop-occupied'), '');
          return true;
        } catch (cause) {
          if (cause instanceof Error && 'code' in cause && cause.code === 'EADDRINUSE')
            return false;
          throw cause;
        }
      },
      10000,
      'Foreign listener did not occupy the released predecessor port',
    );
    // Awaiting the controlled occupancy prevents an unhandled rejection while activation runs.
    const outcome = await Promise.allSettled([
      failedActivation(f.options(f.fixed, [request])),
      occupancy,
    ]);
    if (outcome[0]?.status !== 'fulfilled') throw outcome[0]?.reason;
    if (outcome[1]?.status !== 'fulfilled') throw outcome[1]?.reason;
    expect(holder).toBeDefined();
    expect(causeText(outcome[0].value.failure)).toContain(
      'pm2-predecessor-replacement-port-still-listening',
    );
    expect(outcome[0].value.failure.result.progress?.candidateStart).toBe(
      'not-attempted',
    );
    expect(await activeRoot(f.old)).toBe(f.old.releaseRoot);
    console.log('NATIVE_PM2_SURVIVING_LISTENER_REFUSED');
  } finally {
    controller.abort();
    holder?.stop(true);
    await pm2(['delete', 'all'], f.old.releaseRoot);
  }
}

export async function strictReplacementControls() {
  for (const mode of ['exit7', 'killed', 'mismatch', 'before-stop']) {
    const f = await replacementFixture();
    let restorePath: (() => void) | undefined;
    try {
      const request = await f.capture();
      await f.controls(mode === 'before-stop' ? { blocked: mode } : { stop: mode });
      if (mode === 'mismatch') restorePath = await mismatchedReadback(f.root);
      const { failure } = await failedActivation(f.options(f.fixed, [request]));
      expect(failure.result.progress).toMatchObject({
        candidateStart: 'not-attempted',
        currentSwitch: 'not-attempted',
        activationCompleted: false,
      });
      const evidence = (await f.metadata()).processActivation;
      if (!evidence) throw new Error(`Control ${mode} lost its durable checkpoint`);
      const backend = stops(evidence).find((stop) => stop.name === 'backend');
      if (mode === 'before-stop') {
        expect(stops(evidence)).toEqual([]);
        expect(evidence.progress?.predecessorStop).toBe('not-attempted');
        expect((await f.supervisor.inspect(f.old)).backend?.pid).toBe(request.pid);
      } else {
        expect(backend?.replacement?.request).toEqual(request);
        expect(backend?.observedStopped).toBeTrue();
        expect(backend?.refusal).toBe('unclean-exit');
        if (mode === 'exit7') expect(backend?.exitCode).toBe(7);
        if (mode === 'killed') expect(backend?.signal).toBe('SIGKILL');
        if (mode === 'mismatch') {
          expect(backend?.exitCode).toBe(0);
          expect(backend?.journalExitCode).toBe(1);
        }
      }
      expect(backend?.removed).not.toBeTrue();
      expect(await activeRoot(f.old)).toBe(f.old.releaseRoot);
      console.log(`NATIVE_PM2_STRICT_${mode}_REFUSED`);
    } finally {
      restorePath?.();
      await pm2(['delete', 'all'], f.old.releaseRoot);
    }
  }
  console.log('NATIVE_PM2_STRICT_CONTROLS_VERIFIED');
}
