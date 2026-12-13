import { describe, expect, test } from 'bun:test';
import { computeDevStandState } from '../src/node/dev-stands/activity.ts';
import type {
  DevStandActivityObservation,
  DevStandStoredState,
  NodeDevStandDeclaration,
} from '../src/node/dev-stands/contract.ts';

const stand: NodeDevStandDeclaration = {
  id: 'shop-dev',
  projectId: 'shop',
  projectRoot: '/srv/shop',
  permanent: false,
  recoverablePaths: ['node_modules'],
  roles: [],
};
const RUN_ADMITTED = '2026-12-12T09:00:00.000Z';
const SOURCE_CHANGED = '2026-12-11T09:00:00.000Z';

function activity(activeRunsSince: string | null): DevStandActivityObservation {
  return {
    status: 'measured',
    lastSourceChangeAt: SOURCE_CHANGED,
    sourceFileCount: 1,
    activeRuns: 1,
    activeRunsSince,
    reason: null,
  };
}

function stateAt(
  now: string,
  activeRunsSince: string | null,
  stored?: DevStandStoredState,
): { state: string; since: string | null } {
  return computeDevStandState({
    stand,
    stored,
    roles: [],
    recoverableExistingCount: 1,
    activity: activity(activeRunsSince),
    defaultIdleAfterSeconds: 3_600,
    now: new Date(now),
  });
}

describe('a stand held hot by a run keeps the moment it became hot', () => {
  test('two reads during one run give the same since, earlier than either read', () => {
    const first = stateAt('2026-12-12T09:10:56.305Z', RUN_ADMITTED);
    const second = stateAt('2026-12-12T09:11:56.305Z', RUN_ADMITTED);
    expect(first).toEqual({ state: 'hot', since: RUN_ADMITTED });
    expect(second).toEqual(first);
  });

  test('a source change inside the idle window began the hot state before the run did', () => {
    const editedAt = '2026-12-12T08:30:00.000Z';
    expect(
      computeDevStandState({
        stand,
        stored: undefined,
        roles: [],
        recoverableExistingCount: 1,
        activity: { ...activity(RUN_ADMITTED), lastSourceChangeAt: editedAt },
        defaultIdleAfterSeconds: 3_600,
        now: new Date('2026-12-12T09:10:00.000Z'),
      }),
    ).toEqual({ state: 'hot', since: editedAt });
  });

  test('a scope without an admission or stored state has no known start', () => {
    for (const now of ['2026-12-12T09:10:56.305Z', '2026-12-12T09:11:56.305Z'])
      expect(stateAt(now, null)).toEqual({ state: 'hot', since: null });
  });

  test('a run whose start nobody recorded keeps the stored since, not the read time', () => {
    const stored: DevStandStoredState = {
      state: 'hot',
      since: '2026-12-12T07:00:00.000Z',
      pin: null,
      extendedUntil: null,
      lastPark: null,
      lastWake: null,
    };
    expect(stateAt('2026-12-12T09:10:56.305Z', null, stored)).toEqual({
      state: 'hot',
      since: '2026-12-12T07:00:00.000Z',
    });
    expect(
      stateAt('2026-12-12T09:10:56.305Z', null, { ...stored, state: 'idle' }),
    ).toEqual({
      state: 'hot',
      since: null,
    });
  });
});
