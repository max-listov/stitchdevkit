import { describe, expect, test } from 'bun:test';
import { readFile, stat } from 'node:fs/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { EpochOpenRequest } from '../src/epochs/baseline-contract.ts';
import {
  activeBaselineFile,
  closedBaselineFile,
  EpochBaselineConflictError,
  openBaseline,
  readActiveBaseline,
} from '../src/epochs/baseline-store.ts';
import { identity } from './epochs-host-fixture.ts';

const tempRoot = temporaryRoots();

async function runtimeRoot(): Promise<string> {
  const root = await tempRoot('epochs-baseline-');
  return root;
}

const request: EpochOpenRequest = {
  epochId: 'production/2026-10-05',
  subject: identity,
  releaseSha: 'a'.repeat(40),
  auditNotBefore: '2026-10-12T00:00:00.000Z',
  cadence: 'P7D',
  scope: 'project-logs',
};
const at = (iso: string) => () => new Date(iso);

describe('epoch baseline store', () => {
  test('the host stamps startedAt and writes the active point atomically with mode 0640', async () => {
    const root = await runtimeRoot();
    const result = await openBaseline({
      runtimeRoot: root,
      request,
      now: at('2026-10-05T10:00:00.000Z'),
    });
    expect(result.outcome).toBe('opened');
    expect(result.baseline.startedAt).toBe('2026-10-05T10:00:00.000Z');
    expect(await readActiveBaseline(root)).toEqual(result.baseline);
    expect((await stat(activeBaselineFile(root))).mode & 0o777).toBe(0o640);
    expect(await readFile(activeBaselineFile(root), 'utf8')).toEndWith('}\n');
  });

  test('opening the same epoch again changes nothing, including startedAt', async () => {
    const root = await runtimeRoot();
    const first = await openBaseline({
      runtimeRoot: root,
      request,
      now: at('2026-10-05T10:00:00.000Z'),
    });
    const again = await openBaseline({
      runtimeRoot: root,
      request,
      now: at('2026-10-06T10:00:00.000Z'),
    });
    expect(again.outcome).toBe('unchanged');
    expect(again.baseline).toEqual(first.baseline);
  });

  const changes: [string, Partial<EpochOpenRequest>][] = [
    ['releaseSha', { releaseSha: 'b'.repeat(40) }],
    ['auditNotBefore', { auditNotBefore: '2026-10-20T00:00:00.000Z' }],
    ['cadence', { cadence: 'P3D' }],
    ['scope', { scope: 'logical-boundary' }],
    ['subject', { subject: { ...identity, environment: 'staging' } }],
  ];
  for (const [field, change] of changes) {
    test(`a changed ${field} is refused by name and the record stays as it was`, async () => {
      const root = await runtimeRoot();
      const first = await openBaseline({
        runtimeRoot: root,
        request,
        now: at('2026-10-05T10:00:00.000Z'),
      });
      const error = await openBaseline({
        runtimeRoot: root,
        request: { ...request, ...change },
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(EpochBaselineConflictError);
      expect(error).toMatchObject({ fields: [field] });
      expect(await readActiveBaseline(root)).toEqual(first.baseline);
    });
  }

  test('a cadence that disappears is a change, not a match', async () => {
    const root = await runtimeRoot();
    await openBaseline({ runtimeRoot: root, request });
    const { cadence: _cadence, ...withoutCadence } = request;
    await expect(
      openBaseline({ runtimeRoot: root, request: withoutCadence }),
    ).rejects.toThrow('cadence');
  });

  test('another epoch archives the previous point under closed/ before replacing it', async () => {
    const root = await runtimeRoot();
    const first = await openBaseline({
      runtimeRoot: root,
      request,
      now: at('2026-10-05T10:00:00.000Z'),
    });
    const next = await openBaseline({
      runtimeRoot: root,
      request: { ...request, epochId: 'production/2026-11-01' },
      now: at('2026-11-01T10:00:00.000Z'),
    });
    expect(next.outcome).toBe('replaced');
    expect(next.archived).toBe(closedBaselineFile(root, request.epochId));
    expect((await readActiveBaseline(root))?.epochId).toBe('production/2026-11-01');
    expect(
      JSON.parse(await readFile(closedBaselineFile(root, request.epochId), 'utf8')),
    ).toEqual(first.baseline);
  });

  test('a closed record is never rewritten with different content', async () => {
    const root = await runtimeRoot();
    await openBaseline({
      runtimeRoot: root,
      request,
      now: at('2026-10-05T10:00:00.000Z'),
    });
    await openBaseline({ runtimeRoot: root, request: { ...request, epochId: 'b' } });
    await openBaseline({ runtimeRoot: root, request });
    await expect(
      openBaseline({ runtimeRoot: root, request: { ...request, epochId: 'c' } }),
    ).rejects.toThrow('epoch-closed-baseline-differs');
  });

  test('a corrupt active record is named, not replaced', async () => {
    const root = await runtimeRoot();
    await openBaseline({ runtimeRoot: root, request });
    await Bun.write(activeBaselineFile(root), '{"epochId":');
    await expect(openBaseline({ runtimeRoot: root, request })).rejects.toThrow(
      'epoch-baseline-corrupt',
    );
  });
});
