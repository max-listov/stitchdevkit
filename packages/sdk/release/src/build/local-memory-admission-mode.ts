import { z } from 'zod';

/**
 * How a local command was let start.
 *
 * `alone-in-node-run`: inside a node's run place a command that does not fit the room measured
 * while nothing else runs starts alone instead of being refused; the place's scope bounds it.
 * `alone-short-of-memory`: outside a place, the same command starts alone too when what it lacks
 * is the machine's free memory and not a cgroup's headroom. A command that declares nothing starts
 * in that state, so refusing it would make a declaration turn a passing release red.
 */
export const LocalMemoryAdmissionModeSchema = z.enum([
  'exclusive-unbudgeted',
  'admitted',
  'alone-in-node-run',
  'alone-short-of-memory',
]);
export type LocalMemoryAdmissionMode = z.infer<typeof LocalMemoryAdmissionModeSchema>;
