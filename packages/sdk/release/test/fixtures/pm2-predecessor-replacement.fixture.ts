import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  Pm2StopFailure,
  restoreStoppedPm2Predecessors,
} from '../../src/adapters/index.ts';
import { ReleaseVerificationSchema } from '../../src/engine/evidence-schema.ts';
import { activateRelease } from '../../src/engine/stages/activate.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import type { Pm2PredecessorReplacementRequest } from '../../src/supervisor/pm2-predecessor-replacement-contract.ts';
import { predecessorPartitions } from './pm2-predecessor-cases.ts';
import {
  restoreControls,
  strictReplacementControls,
  survivingChild,
} from './pm2-predecessor-replacement-controls.ts';
import { survivingListener } from './pm2-predecessor-replacement-listener-control.ts';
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
  verify,
} from './pm2-predecessor-replacement-state.ts';

const qualifierSdkRoot = path.dirname(
  Bun.resolveSync('../../src/index.ts', import.meta.dir),
);

const cases = new Map<
  string,
  { name: string; run: () => Promise<void>; timeoutMs: number }
>();
function registerCase(
  key: keyof typeof predecessorPartitions,
  run: () => Promise<void>,
  timeoutMs: number,
): void {
  if (cases.has(key)) throw new Error(`Duplicate native PM2 case: ${key}`);
  cases.set(key, { name: predecessorPartitions[key].name, run, timeoutMs });
}

registerCase(
  'forward',
  async () => {
    await pm2(['ping'], process.cwd());
    const f = await replacementFixture({ shutdownError: true });
    try {
      const immutable = await frozen(f.old);
      const retainedPid = f.initial.after.retained?.pid;
      const original = await f.capture();
      if (original.instance.platform !== 'linux')
        throw new Error('Linux native epoch required');
      const negativeRequests: {
        request: Pm2PredecessorReplacementRequest;
        reason: string;
      }[] = [
        {
          request: { ...original, generationDigest: 'e'.repeat(64) },
          reason: 'generation-mismatch',
        },
        {
          request: { ...original, instanceDigest: 'e'.repeat(64) },
          reason: 'instance-mismatch',
        },
        {
          request: {
            ...original,
            instance: {
              ...original.instance,
              startId: String(BigInt(original.instance.startId) + 1n),
            },
          },
          reason: 'native-mismatch',
        },
      ];
      for (const { request, reason } of negativeRequests) {
        const { failure } = await failedActivation(f.options(f.fixed, [request]));
        expect(String(failure.cause)).toContain(`pm2-predecessor-replacement-${reason}`);
        expect(failure.result.progress?.predecessorStop).toBe('not-attempted');
        expect((await f.supervisor.inspect(f.old)).backend?.pid).toBe(original.pid);
        expect(await activeRoot(f.old)).toBe(f.old.releaseRoot);
      }
      let unscoped: InstanceType<typeof ProcessActivationFailure> | undefined;
      try {
        await activateRelease(f.options(f.fixed, [original]), {});
      } catch (error) {
        if (!(error instanceof ProcessActivationFailure)) throw error;
        unscoped = error;
      }
      if (!unscoped) throw new Error('Grant without invocation attempt was admitted');
      expect(String(unscoped.cause)).toContain(
        'pm2-predecessor-replacement-scope-unproven',
      );
      expect((await f.supervisor.inspect(f.old)).backend?.pid).toBe(original.pid);
      const strict = await failedActivation(f.options(f.fixed));
      expect(strict.failure.cause).toBeInstanceOf(Pm2StopFailure);
      expect(strict.failure.cause).toMatchObject({
        code: 'unclean-exit',
        processName: 'backend',
      });
      const strictMetadata = await f.metadata();
      const strictEvidence = strictMetadata.processActivation;
      if (!strictEvidence)
        throw new Error('Default native refusal lost its durable checkpoint');
      expect(stops(strictEvidence).find((stop) => stop.name === 'backend')).toMatchObject(
        {
          status: 'failed',
          refusal: 'unclean-exit',
          exitCode: 1,
          journalExitCode: 1,
          observedStopped: true,
          commandIssued: true,
        },
      );
      expect(
        stops(strictEvidence)
          .filter((stop) => stop.removed)
          .map((stop) => stop.name),
      ).toEqual(['worker', 'web']);
      expect(strictEvidence.progress).toMatchObject({
        candidateStart: 'not-attempted',
        currentSwitch: 'not-attempted',
      });
      const restored = await restoreStoppedPm2Predecessors({
        context: f.fixed,
        evidence: strictEvidence,
      });
      await ready(f.old, restored.after);
      expect(restored.restoredProcesses).toEqual(selected);
      expect(restored.after.retained?.pid).toBe(retainedPid);
      await expect(
        restoreStoppedPm2Predecessors({ context: f.fixed, evidence: strictEvidence }),
      ).rejects.toThrow('pm2-predecessor-restore-instance-drift');
      const stale = await failedActivation(f.options(f.fixed, [original]));
      expect(String(stale.failure.cause)).toContain(
        'pm2-predecessor-replacement-instance-mismatch',
      );
      expect(stale.failure.result.progress?.predecessorStop).toBe('not-attempted');

      const request = await f.capture();
      expect(request.pid).not.toBe(original.pid);
      const fixedAttempt = attempt(f.fixed.sha);
      const fixed = await activateRelease(
        f.options(f.fixed, [request]),
        {},
        {
          activation: fixedAttempt,
        },
      );
      await ready(f.fixed, fixed.after);
      const actual = stops(fixed).find((stop) => stop.name === 'backend');
      expect(actual).toMatchObject({
        status: 'failed',
        refusal: 'unclean-exit',
        exitCode: 1,
        journalExitCode: 1,
        signal: 'SIGINT',
        commandIssued: true,
        observedStopped: true,
        removed: true,
        replacement: { request, attempt: fixedAttempt, probeId: 'durable-work-v1' },
      });
      expect(actual?.replacement?.checkedAfterAt).toBeDefined();
      expect(actual?.replacement?.resources.leader.pid).toBe(request.pid);
      expect(actual?.replacement?.resources.listeners.length).toBeGreaterThan(0);
      expect(fixed.progress?.activationCompleted).toBeTrue();
      expect(fixed.after.retained?.pid).toBe(retainedPid);
      await verify(f.options(f.fixed));
      const fixedMetadata = await f.metadata();
      expect(fixedMetadata.predecessorLogOffsets?.backend?.error).toBeLessThan(
        fixedMetadata.logOffsets?.backend?.error ?? 0,
      );
      const fixedReport = ReleaseVerificationSchema.parse(
        JSON.parse(
          await readFile(
            path.join(f.stateRoot, f.project.verificationReportFile),
            'utf8',
          ),
        ),
      );
      expect(fixedReport.sha).toBe(f.fixed.sha);
      expect(fixedReport.processActivation?.after.backend?.pid).toBe(
        fixed.after.backend?.pid,
      );
      expect(
        await readFile(path.join(f.stateRoot, 'logs/backend-error'), 'utf8'),
      ).toContain('ReferenceError: known predecessor shutdown defect');

      const ordinaryNext = f.options(f.next);
      expect(ordinaryNext.predecessorReplacements).toBeUndefined();
      const next = await activateRelease(ordinaryNext, {});
      await ready(f.next, next.after);
      expect(stops(next).find((stop) => stop.name === 'backend')).toMatchObject({
        status: 'clean',
        exitCode: 0,
        journalExitCode: 0,
        signal: 'SIGINT',
        removed: true,
      });
      expect(stops(next).every((stop) => stop.replacement === undefined)).toBeTrue();
      expect(next.after.retained?.pid).toBe(retainedPid);
      await verify(ordinaryNext);
      expect(await frozen(f.old)).toEqual(immutable);
      expect(
        await Promise.all(
          names.map((name) => readFile(path.join(f.stateRoot, `${name}-starts`), 'utf8')),
        ),
      ).toEqual(['4', '1', '4', '4']);
      const probeCalls = (
        await readFile(path.join(f.stateRoot, 'probe-calls.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(probeCalls).toEqual([
        { phase: 'before-stop', name: 'backend', cwd: f.fixed.releaseRoot },
        { phase: 'before-stop', name: 'backend', cwd: f.fixed.releaseRoot },
        { phase: 'after-stop', name: 'backend', cwd: f.fixed.releaseRoot },
        { phase: 'after-stop', name: 'backend', cwd: f.fixed.releaseRoot },
      ]);
      console.log('NATIVE_PM2_EXACT_FORWARD_VERIFIED', qualifierSdkRoot);
    } finally {
      await pm2(['delete', 'all'], f.old.releaseRoot);
    }
  },
  90000,
);

registerCase(
  'strict',
  async () => {
    await strictReplacementControls();
  },
  120000,
);

registerCase('recovery', restoreControls, 120000);

/* Above the readiness wait of the surviving child (60 s). */
registerCase('child', survivingChild, 90000);
/* Above the after-stop probe's engine deadline (45 s), so a probe that gives up fails by its own name. */
registerCase('listener', survivingListener, 120000);

registerCase(
  'successor',
  async () => {
    const f = await replacementFixture({ shutdownError: true });
    try {
      await f.controls({ successorError: true });
      const request = await f.capture();
      const fixed = await activateRelease(
        f.options(f.fixed, [request]),
        {},
        {
          activation: attempt(f.fixed.sha),
        },
      );
      await ready(f.fixed, fixed.after);
      await expect(verify(f.options(f.fixed))).rejects.toThrow(
        'successor runtime control',
      );
      const metadata = await f.metadata();
      expect(metadata.predecessorLogOffsets?.backend?.error).toBeLessThan(
        metadata.logOffsets?.backend?.error ?? 0,
      );
      console.log('NATIVE_PM2_SUCCESSOR_LOG_REFUSAL_VERIFIED');
    } finally {
      await pm2(['delete', 'all'], f.old.releaseRoot);
    }
  },
  45000,
);

const requested = Bun.env.DEVKIT_PM2_PREDECESSOR_CASE;
const selectedCase = requested === undefined ? undefined : cases.get(requested);
if (!selectedCase)
  throw new Error(`Exact native PM2 case is required: ${requested ?? 'absent'}`);
test(selectedCase.name, selectedCase.run, selectedCase.timeoutMs);
