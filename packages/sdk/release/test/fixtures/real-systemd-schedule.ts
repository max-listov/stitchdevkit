import { chown, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { mkdirExactMode, writeFileExactMode } from '../../../src/index.ts';
import type { ProductionRuntimeTargetSchema } from '../../src/contract/runtime-manifest.ts';
import type { SystemdScheduleBindingInput } from '../../src/contract/systemd-schedule.ts';
import type { ReleaseLayout } from '../../src/engine/layout.ts';
import { revisionBoundSystemdUnitArtifactPath } from '../../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnitsOf } from '../../src/supervisor/systemd-schedule-units.ts';

/**
 * Scheduled roles of the real-systemd fixture deployment (`real-systemd-release.ts`): each runs a
 * program of its release as the units' account, which writes a line as it starts and one as it
 * ends into a log the test reads, works for `workMs` and exits with `exitCode`.
 */
export interface ProbeSchedule {
  name: string;
  run: SystemdScheduleBindingInput['run'];
  workMs: number;
  exitCode: number;
  /** Wait up to workMs for this file and echo its contents in the end record. */
  holdUntilFile?: string;
}

/** The account the scheduled units run as: the fixture's `nobody`, uid and gid. */
const SCHEDULE_ACCOUNT = { user: 'nobody', group: 'nogroup', uid: 65534, gid: 65534 };

export function probeScheduleBindings(
  schedules: readonly ProbeSchedule[],
  unitOf: (role: string) => string,
  launcher: string,
): Record<string, SystemdScheduleBindingInput> {
  return Object.fromEntries(
    schedules.map((schedule) => [
      schedule.name,
      {
        unit: unitOf(schedule.name),
        launcher,
        entrypoint: `dist/${schedule.name}.js`,
        user: SCHEDULE_ACCOUNT.user,
        group: SCHEDULE_ACCOUNT.group,
        memoryMb: 128,
        cpuPercent: 100,
        run: schedule.run,
      } satisfies SystemdScheduleBindingInput,
    ]),
  );
}

/** A runtime target as a declaration states it. */
export type DeclaredRuntimeTarget = z.input<typeof ProductionRuntimeTargetSchema>;

export function probeScheduleTargets(
  schedules: readonly ProbeSchedule[],
  unitOf: (role: string) => string,
  probe: string,
): DeclaredRuntimeTarget[] {
  return schedules.map((schedule) => ({
    id: schedule.name,
    kind: 'systemd',
    unit: unitOf(schedule.name),
    lifecycle: 'scheduled',
    criticality: 'non-critical',
    resourceBudget: { memoryMb: 128, cpuPercent: 100 },
    operator: { app: probe, process: schedule.name },
  }));
}

/** Where a scheduled role's program writes its lines: a directory of the state its account owns. */
export function scheduleLog(runtimeRoot: string, name: string): string {
  return path.join(runtimeRoot, 'state', 'schedule-log', `${name}.log`);
}

function scheduledProgram(input: {
  log: string;
  release: string;
  schedule: ProbeSchedule;
}) {
  const hold =
    input.schedule.holdUntilFile === undefined
      ? `await new Promise((resolve) => setTimeout(resolve, ${input.schedule.workMs}));`
      : `const gate = ${JSON.stringify(input.schedule.holdUntilFile)};
const deadline = Date.now() + ${input.schedule.workMs};
while (!existsSync(gate) && Date.now() < deadline)
  await new Promise((resolve) => setTimeout(resolve, 25));
if (existsSync(gate)) releasedBy = readFileSync(gate, 'utf8');`;
  return `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
let releasedBy;
const line = (what) => appendFileSync(${JSON.stringify(input.log)}, JSON.stringify({ what, release: ${JSON.stringify(input.release)}, invocation: process.env.INVOCATION_ID, at: Date.now(), releasedBy }) + '\\n');
line('start');
${hold}
line('end');
process.exit(${input.schedule.exitCode});
`;
}

/**
 * Writes each scheduled role's program and its two unit artifacts into the release, and the log
 * directory, owned by the units' account, into the state.
 */
export async function writeProbeSchedules(
  deployment: {
    runtimeRoot: string;
    schedules: readonly ProbeSchedule[];
    project: Parameters<typeof createScheduledSystemdUnitsOf>[0]['project'];
  },
  layout: ReleaseLayout,
  sha: string,
): Promise<void> {
  if (deployment.schedules.length === 0) return;
  const logs = path.dirname(scheduleLog(deployment.runtimeRoot, 'x'));
  await mkdirExactMode(logs, { mode: 0o755, recursive: true });
  await chown(logs, SCHEDULE_ACCOUNT.uid, SCHEDULE_ACCOUNT.gid);
  for (const schedule of deployment.schedules)
    await writeFileExactMode(
      path.join(layout.releaseRoot, `dist/${schedule.name}.js`),
      scheduledProgram({
        log: scheduleLog(deployment.runtimeRoot, schedule.name),
        release: sha,
        schedule,
      }),
      { mode: 0o644 },
    );
  for (const units of createScheduledSystemdUnitsOf({
    project: deployment.project,
    releaseSha: sha,
  }))
    for (const unit of [units.service, units.timer]) {
      const artifact = revisionBoundSystemdUnitArtifactPath(
        layout.releaseRoot,
        unit.unit,
      );
      await mkdirExactMode(path.dirname(artifact), { mode: 0o755, recursive: true });
      await writeFileExactMode(artifact, unit.contents, { mode: 0o644 });
    }
}

const ScheduleLineSchema = z.strictObject({
  what: z.enum(['start', 'end']),
  release: z.string(),
  invocation: z.string(),
  at: z.number(),
  releasedBy: z.string().optional(),
});
type ScheduleLine = z.infer<typeof ScheduleLineSchema>;

/** The lines a scheduled role's runs wrote, in order; none before its first run. */
export async function scheduleLines(
  runtimeRoot: string,
  name: string,
): Promise<ScheduleLine[]> {
  let text: string;
  try {
    text = await readFile(scheduleLog(runtimeRoot, name), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => ScheduleLineSchema.parse(JSON.parse(line)));
}

/** Each run's start and end, by invocation; a run still going has no end. */
export function scheduleRuns(lines: readonly ScheduleLine[]) {
  const runs = new Map<string, { release: string; start: number; end: number | null }>();
  for (const line of lines) {
    const run = runs.get(line.invocation) ?? {
      release: line.release,
      start: line.at,
      end: null,
    };
    if (line.what === 'end') run.end = line.at;
    runs.set(line.invocation, run);
  }
  return [...runs.entries()].map(([invocation, run]) => ({ invocation, ...run }));
}
