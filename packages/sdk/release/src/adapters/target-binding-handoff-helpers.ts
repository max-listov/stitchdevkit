import type { ReleaseProcessActivationInput } from '../contract/adapters.ts';
import {
  type ReleaseProcessSnapshot,
  sameProcessStartTime,
} from '../process/process-binding.ts';

export function defaultSameSkippedInstance(
  previous: ReleaseProcessSnapshot,
  current: ReleaseProcessSnapshot,
): boolean {
  if (
    previous.pid !== current.pid ||
    previous.restartCount !== current.restartCount ||
    previous.startedAt !== current.startedAt
  ) {
    return false;
  }
  if (previous.startTime !== undefined && current.startTime !== undefined) {
    return sameProcessStartTime(previous, current);
  }
  return true;
}

export function distinctSnapshotShas(
  label: string,
  snapshots: Record<string, ReleaseProcessSnapshot>,
): string[] {
  const values = [
    ...new Set(Object.values(snapshots).map(({ releaseSha }) => releaseSha)),
  ].sort();
  if (values.length === 0) throw new Error(`${label} is empty`);
  return values;
}

export function exactBindingSha(input: ReleaseProcessActivationInput): string {
  const values = new Set(
    Object.entries(input.bindings).flatMap(([name, binding]) =>
      input.actions[name] === 'skip' ? [] : [binding.sha],
    ),
  );
  if (values.size !== 1)
    throw new Error('Mutated target process bindings span multiple release SHAs');
  const [sha] = values;
  if (!sha) throw new Error('Mutated target process bindings are empty');
  return sha;
}

export function assertExactTarget(
  input: ReleaseProcessActivationInput,
  snapshots: Record<string, ReleaseProcessSnapshot>,
  sameSkipped: (
    previous: ReleaseProcessSnapshot,
    current: ReleaseProcessSnapshot,
  ) => boolean,
  deferred?: ReadonlySet<string>,
): void {
  const expectedNames = Object.keys(input.actions).sort();
  const actualNames = Object.keys(snapshots).sort();
  if (
    expectedNames.length !== actualNames.length ||
    expectedNames.some((name, index) => name !== actualNames[index])
  ) {
    throw new Error(`Target snapshot keys differ: ${actualNames.join(', ')}`);
  }
  for (const name of expectedNames) {
    const snapshot = snapshots[name];
    const binding = input.bindings[name];
    if (!snapshot || !binding) throw new Error(`Target snapshot is missing: ${name}`);
    if (input.actions[name] === 'skip' || deferred?.has(name)) {
      const previous = input.before[name];
      if (!previous || !sameSkipped(previous, snapshot)) {
        throw new Error(`Skipped process changed during target start: ${name}`);
      }
      continue;
    }
    assertTargetProcess(name, snapshot, binding);
  }
}

/** One started process is online, canonical and runs exactly the release its binding names. */
export function assertTargetProcess(
  name: string,
  snapshot: ReleaseProcessSnapshot | undefined,
  binding: { sha: string; releaseRoot: string },
): void {
  if (
    snapshot?.status !== 'online' ||
    !snapshot.definitionCanonical ||
    snapshot.releaseSha !== binding.sha ||
    snapshot.releaseRoot !== binding.releaseRoot
  ) {
    throw new Error(`Target process differs from its exact binding: ${name}`);
  }
}

export function assertExactPrevious(
  input: ReleaseProcessActivationInput,
  snapshots: Record<string, ReleaseProcessSnapshot>,
): void {
  const expectedNames = Object.keys(input.before).sort();
  const actualNames = Object.keys(snapshots).sort();
  if (
    expectedNames.length !== actualNames.length ||
    expectedNames.some((name, index) => name !== actualNames[index])
  ) {
    throw new Error(`Restored previous snapshot keys differ: ${actualNames.join(', ')}`);
  }
  for (const name of expectedNames) {
    const expected = input.before[name];
    const snapshot = snapshots[name];
    if (
      !expected ||
      !snapshot ||
      snapshot.status !== 'online' ||
      !snapshot.definitionCanonical ||
      snapshot.releaseSha !== expected.releaseSha ||
      snapshot.releaseRoot !== expected.releaseRoot
    ) {
      throw new Error(`Restored process differs from its previous binding: ${name}`);
    }
  }
}
