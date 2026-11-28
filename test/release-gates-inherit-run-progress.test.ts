import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { NodeRunPlace } from 'stitchdevkit/release';
import {
  openRunProgress,
  readNodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import { NODE_RUN_ENVIRONMENT } from '../packages/sdk/src/node-run-environment.ts';
import {
  parseRunProgressEnvironment,
  RUN_PROGRESS_ENVIRONMENT,
} from '../packages/sdk/src/run-progress-contract.ts';
import { gateBudgetLine } from '../scripts/gate-budget-line.ts';
import { createTransactionContext } from '../scripts/release-transaction/context.ts';
import { productionEnvironment } from '../scripts/release-transaction/environment.ts';
import { runGates } from '../scripts/release-transaction/gate-run.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('release gates inherit run-progress from the outer release run place', () => {
  test('runGates forwards DEVKIT_RUN_PROGRESS carrying admissionId and scope.unit so stitchdevkit-gates links to the release slot', async () => {
    const root = await tempRoot('release-gates-progress-');
    const progressRoot = path.join(root, 'run-progress');
    const workspace = path.join(root, 'workspace');
    const logs = path.join(root, 'logs');
    await mkdir(workspace, { recursive: true });
    await mkdir(logs, { recursive: true });
    await mkdir(path.join(root, 'state', '0.292.0'), { recursive: true });

    const admissionId = randomUUID();
    const unit = 'devkit-run-abcdef012345.scope';
    const grantedPlace: Extract<NodeRunPlace, { status: 'granted' }> = {
      status: 'granted',
      held: {
        unit,
        manager: 'system',
        scratchBytes: 3 * 1024 * 1024 * 1024,
        cpuPercent: 1200,
      },
      wrapper: ['systemd-run', '--scope', `--unit=${unit}`, '--'],
      memoryMb: 9216,
      admissionId,
      progressRoot,
      progressVisibility: 'private',
      project: 'stitchdevkit',
      release: async () => {},
    };

    const prod = productionEnvironment(undefined, grantedPlace);
    let capturedGateEnv: Readonly<Record<string, string>> | undefined;
    const tx = createTransactionContext(
      {
        schemaVersion: 2,
        version: '0.292.0',
        candidateSha: 'a'.repeat(40),
        sealedAt: '2026-11-28T09:00:00.000Z',
        expiresAt: '2026-11-29T09:00:00.000Z',
        retentionUntil: '2026-12-28T09:00:00.000Z',
        repositoryRoot: root,
        originRoot: path.join(root, 'origin'),
        stateRoot: path.join(root, 'state'),
        publicKeyPath: path.join(root, 'signing.pub'),
        privateKeyPath: path.join(root, 'signing.key'),
        channel: 'stable',
        producerId: 'test-producer',
        taggerName: 'Test Tagger',
        taggerEmail: 'tagger@example.invalid',
        gateUser: 'gate-user',
        mirror: { enabled: false, remote: 'origin' },
      },
      {
        ...prod,
        host: async (input) => {
          if (input.argv.join(' ') === 'bun run gates') {
            capturedGateEnv = input.environment;
            return gateBudgetLine('full', 120, 600);
          }
          return '';
        },
        roomBesideGates: async () => 'smoke runs after gates in unit test',
      },
    );

    await runGates(tx, workspace, logs);

    expect(capturedGateEnv).toBeDefined();
    expect(capturedGateEnv?.[NODE_RUN_ENVIRONMENT]).toBeDefined();
    const rawProgress = capturedGateEnv?.[RUN_PROGRESS_ENVIRONMENT];
    expect(rawProgress).toBeDefined();
    const parsed = parseRunProgressEnvironment(rawProgress);
    expect(parsed).toMatchObject({
      root: progressRoot,
      runId: admissionId,
      parentId: null,
      admissionId,
      project: 'stitchdevkit',
      scope: { unit, manager: 'system' },
    });

    /* Opening stitchdevkit-gates with that exact forwarded environment records admissionId and scope. */
    const session = await openRunProgress({
      kind: 'gate',
      label: 'stitchdevkit-gates',
      project: 'stitchdevkit',
      steps: [{ name: 'install:idempotent', wave: 1 }],
      environment: capturedGateEnv,
    });
    expect(session.id).toBe(admissionId);
    await session.startStep('install:idempotent');
    await session.finishStep('install:idempotent', 'passed');
    await session.finish('passed');

    const snapshot = await readNodeRunProgress({ progressRoot });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status !== 'ok')
      throw new Error('expected readable run-progress snapshot');
    const recorded = snapshot.runs.find((run) => run.id === admissionId);
    expect(recorded).toBeDefined();
    expect(recorded?.admissionId).toBe(admissionId);
    expect(recorded?.scope).toEqual({ unit, manager: 'system' });
    expect(recorded?.label).toBe('stitchdevkit-gates');
    expect(recorded?.project).toBe('stitchdevkit');
  });
});
