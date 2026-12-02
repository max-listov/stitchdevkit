import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectGateFreshness } from '../packages/sdk/src/gate-freshness.ts';
import { captureRunProof, recordRunProof } from '../scripts/gate-freshness-receipt.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * The receipt `bun run gates` writes after a green run: a whole run and a selective one each
 * record theirs under its own mode, and a receipt that cannot be written is said without turning
 * the run red.
 */

const tempRoot = temporaryRoots();
const WHOLE: { mode: 'full' } = { mode: 'full' };

async function checkout(): Promise<string> {
  const root = await tempRoot('gate-freshness-run-');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await requireProcess(['git', 'init', '-q', '-b', 'main'], root);
  return root;
}

async function wholeRun(root: string, environment: Record<string, string>) {
  const proof = await captureRunProof({
    checkout: root,
    snapshotRoot: root,
    environment,
  });
  if (proof === null) throw new Error('a whole run proved nothing');
  return proof;
}

describe('the freshness receipt of a gate run', () => {
  test('a whole run proves the snapshot taken before its stages and writes it', async () => {
    const root = await checkout();
    const environment = { XDG_STATE_HOME: await tempRoot('gate-freshness-state-') };
    const proof = await wholeRun(root, environment);
    /* An edit after the snapshot was taken is one the gate did not see. */
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 2;\n');
    const recorded = await recordRunProof({
      scope: WHOLE,
      checkout: root,
      proof,
      environment,
    });
    expect(recorded.written).toBe(true);
    expect(recorded.line).toStartWith(
      `→ gate freshness receipt: ${environment.XDG_STATE_HOME}/stitchdevkit/gate-freshness/`,
    );
    const afterEdit = await inspectGateFreshness({ root, environment });
    expect(afterEdit.status).toBe('stale');
    if (afterEdit.status === 'stale') expect(afterEdit.modified).toEqual(['src/a.ts']);
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
    expect((await inspectGateFreshness({ root, environment })).status).toBe('fresh');
  });

  /*
   * A patch owes a selective gate, and a release reads the receipt as its proof of the gate: a
   * selective run that left nothing made every patch release refuse after green gates.
   */
  test('a selective run records its own receipt, which a reader asking for a whole gate refuses', async () => {
    const root = await checkout();
    const environment = { XDG_STATE_HOME: await tempRoot('gate-freshness-state-') };
    const proof = await wholeRun(root, environment);
    const recorded = await recordRunProof({
      scope: { mode: 'selective' },
      checkout: root,
      proof,
      environment,
    });
    expect(recorded.written).toBe(true);
    expect(await inspectGateFreshness({ root, environment })).toMatchObject({
      status: 'stale',
      mode: 'selective',
    });
    expect(
      (await inspectGateFreshness({ root, environment, requireFull: false })).status,
    ).toBe('fresh');
  });

  test('a selective run after a whole one keeps the whole receipt of the same tree', async () => {
    const root = await checkout();
    const environment = { XDG_STATE_HOME: await tempRoot('gate-freshness-state-') };
    const proof = await wholeRun(root, environment);
    await recordRunProof({ scope: WHOLE, checkout: root, proof, environment });
    const kept = await recordRunProof({
      scope: { mode: 'selective' },
      checkout: root,
      proof,
      environment,
    });
    expect(kept.line).toContain('the whole-gate receipt of this tree is kept');
    expect((await inspectGateFreshness({ root, environment })).status).toBe('fresh');
    /* Once the tree moved on, the whole receipt proves nothing, and the selective one replaces it. */
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 3;\n');
    const moved = await wholeRun(root, environment);
    await recordRunProof({
      scope: { mode: 'selective' },
      checkout: root,
      proof: moved,
      environment,
    });
    expect(await inspectGateFreshness({ root, environment })).toMatchObject({
      status: 'stale',
      mode: 'selective',
    });
  });

  test('a waived receipt and an undeclared state root prove nothing', async () => {
    const root = await checkout();
    const environment = { XDG_STATE_HOME: await tempRoot('gate-freshness-state-') };
    const proof = (
      extra: Record<string, string> = {},
      base: Record<string, string> = environment,
    ) =>
      captureRunProof({
        checkout: root,
        snapshotRoot: root,
        environment: { ...base, ...extra },
      });
    expect(await proof()).toHaveProperty('snapshot');
    expect(await proof({ DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT: '1' })).toBeNull();
    /* Only the waiving value waives it. */
    expect(await proof({ DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT: '0' })).toHaveProperty(
      'snapshot',
    );
    expect(await proof({ DEVKIT_RELEASE_STATE_ROOT: '/srv/release-state' })).toBeNull();
    expect(await proof({}, {})).toBeNull();
  });

  test('a receipt that cannot be written is said and leaves the run green', async () => {
    const root = await checkout();
    const proof = await wholeRun(root, {
      XDG_STATE_HOME: await tempRoot('gate-freshness-state-'),
    });
    expect(
      await recordRunProof({ scope: WHOLE, checkout: root, proof, environment: {} }),
    ).toEqual({
      written: false,
      line: expect.stringContaining('gate-freshness-state-root-undeclared'),
    });
    /* A state home that is a file: the store cannot be made, and the run says where. */
    const blocked = path.join(await tempRoot('gate-freshness-blocked-'), 'state');
    await writeFile(blocked, 'not a directory\n');
    const refused = await recordRunProof({
      scope: WHOLE,
      checkout: root,
      proof,
      environment: { XDG_STATE_HOME: blocked },
    });
    expect(refused.written).toBe(false);
    expect(refused.line).toStartWith(
      '→ gate passed, but local freshness receipt was not written: ',
    );
    expect(refused.line).toContain(blocked);
    /* A snapshot that could not be taken is said the same way, once the run is green. */
    expect(
      await recordRunProof({
        scope: WHOLE,
        checkout: root,
        proof: { unrecorded: 'source-path-not-utf8: bad\\xff.txt is not UTF-8' },
        environment: { XDG_STATE_HOME: blocked },
      }),
    ).toEqual({
      written: false,
      line: '→ gate passed, but local freshness receipt was not written: source-path-not-utf8: bad\\xff.txt is not UTF-8',
    });
  });
});
