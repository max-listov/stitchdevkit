import type { RunAdmissionRegistry } from './admission-registry.ts';
import { readRunExpected } from './run-expected.ts';

/*
 * What the runs that work were promised and do not hold yet. A run takes minutes to reach the memory it needs, and
 * until then the machine shows that memory as free: two runs that do not fit together were both let in, the second one
 * by the memory of the first.
 */

/** How much each of these processes holds with everything it started; `null` when that could not be measured. */
export type MeasureHeld = (
  pids: ReadonlySet<number>,
) => Promise<ReadonlyMap<number, number> | null>;

/**
 * How many bytes of the free memory belong to `living`. A run of an earlier DevKit did not say what it needs and is
 * not counted, and neither is anyone when nobody can say what they hold.
 */
export async function promisedMemory(
  stateRoot: string,
  living: RunAdmissionRegistry['admissions'],
  measureHeld: MeasureHeld,
): Promise<number> {
  const promises = (
    await Promise.all(
      living.map(async ({ admissionId, pid }) => {
        const needs = (await readRunExpected(stateRoot, admissionId))?.needsBytes;
        return needs === undefined ? [] : [{ pid, needs }];
      }),
    )
  ).flat();
  if (promises.length === 0) return 0;
  const held = await measureHeld(new Set(promises.map(({ pid }) => pid)));
  return held === null
    ? 0
    : promises.reduce(
        (sum, { pid, needs }) => sum + Math.max(0, needs - (held.get(pid) ?? 0)),
        0,
      );
}
