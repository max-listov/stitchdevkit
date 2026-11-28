import { z } from 'zod';

/*
 * The sentences an operator reads about build resources, with units and with what each state
 * means. The release log keeps each record as JSON (`recordEngineEvidence`) for whoever reads it
 * by field.
 */

/** Whether the node declares build classes, as said at the start of a stage that builds. */
export function describeBuildResourcePolicy(declared: boolean): string {
  return declared
    ? '→ build resources: this node declares build classes; a classed command runs in a bounded scope'
    : '→ build resources: this node declares no build classes; a command is checked against free memory before it starts and is not limited';
}

/** A command admitted into a bounded scope, with the bounds it runs under. */
export function describeBoundedBuild(record: {
  commandLabel: string;
  class: string;
  memoryMb: number;
  admitRequiresMb: number;
  cpuPercent: number;
  tasksMax: number;
  queueSeconds: number;
}): string {
  return `→ build resources: ${record.commandLabel} runs bounded as ${record.class}: ${record.memoryMb} MiB, ${record.cpuPercent}% CPU, ${record.tasksMax} tasks; it starts once ${record.admitRequiresMb} MiB is free, waiting at most ${record.queueSeconds} s`;
}

const BuildOutcomeSchema = z.discriminatedUnion('buildResources', [
  z.object({
    buildResources: z.literal('finished'),
    commandLabel: z.string(),
    ceilingMb: z.number(),
    peakMb: z.number(),
    headroomMb: z.number(),
    waitSeconds: z.number(),
    runSeconds: z.number(),
  }),
  z.object({
    buildResources: z.literal('unmeasured'),
    commandLabel: z.string(),
    ceilingMb: z.number(),
    reason: z.string(),
    waitSeconds: z.number(),
    runSeconds: z.number(),
  }),
]);

/** The guard's outcome line as a sentence; a line the guard did not write is said as it is. */
export function describeBuildOutcome(line: string): string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // tolerates: a line that is not JSON is printed as written; the log keeps it either way
    return line;
  }
  const outcome = BuildOutcomeSchema.safeParse(value);
  if (!outcome.success) return line;
  const record = outcome.data;
  const timing = `after ${record.waitSeconds} s waiting and ${record.runSeconds} s running`;
  return record.buildResources === 'finished'
    ? `→ build resources: ${record.commandLabel} finished ${timing}; peak ${record.peakMb} of ${record.ceilingMb} MiB, ${record.headroomMb} MiB to spare`
    : `→ build resources: ${record.commandLabel} finished ${timing}; its peak was not measured (${record.reason}), ceiling ${record.ceilingMb} MiB`;
}
