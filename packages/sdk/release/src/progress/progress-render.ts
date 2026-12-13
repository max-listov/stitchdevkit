import { describeBuildWaitReason } from '../build/build-admission-contract.ts';
import type { ReleaseProgressEvent } from './progress-contract.ts';

/** An event to render: what its producer stated, with or without the stream's envelope. */
type Renderable = ReleaseProgressEvent extends infer Event
  ? Event extends ReleaseProgressEvent
    ? Omit<Event, 'schema' | 'seq' | 'at' | 'invocationId' | 'phase'>
    : never
  : never;

function seconds(durationMs: number | undefined): string {
  return durationMs === undefined ? '' : ` in ${(durationMs / 1000).toFixed(1)}s`;
}

export function exitText(exitCode: number | null | undefined): string {
  return exitCode === null || exitCode === undefined
    ? 'no exit code'
    : `exit ${exitCode}`;
}

function renderBuildAdmission(
  event: Extract<Renderable, { kind: 'build.admission' }>,
): string | null {
  const { notice, className, command } = event;
  const label = `${className} · ${command}`;
  switch (notice.status) {
    case 'waiting':
      return `  waiting for a build slot (${label}) because ${describeBuildWaitReason(notice.reason)}`;
    case 'admitted':
      return notice.waitMs === 0
        ? null
        : `  build admitted (${label}) after ${(notice.waitMs / 1000).toFixed(1)}s`;
    case 'refused':
      return `✗ build admission refused (${label}) after ${(notice.waitMs / 1000).toFixed(1)}s because ${describeBuildWaitReason(notice.reason)}`;
    case 'cancelled':
      return `  build wait cancelled (${label})`;
  }
}

/**
 * The operator's line for one progress event, or null for an event the terminal does not show.
 *
 * Every line the release prints about its own progress comes from here, so the
 * terminal is a view of the stream and the two cannot disagree. Events a person
 * has no use for line by line (a heartbeat, a gate that passed, the terminal
 * event, whose summary is the release result) render as nothing.
 */
export function renderReleaseProgress(event: Renderable): string | null {
  switch (event.kind) {
    case 'attempt.started':
      return `→ release progress: ${event.eventsFile}`;
    case 'release.named':
      if (event.naming === 'bumped')
        return event.carriedNotesFrom
          ? `→ release named ${event.tag}, committed and tagged (carried notes from ${event.carriedNotesFrom})`
          : `→ release named ${event.tag}, committed and tagged`;
      if (event.naming === 'tagged') return `→ release tagged ${event.tag}`;
      return null;
    case 'wave.started':
      return `→ release gate wave ${event.wave}/${event.of}: ${event.gates.length}`;
    case 'gate.finished':
      return event.outcome === 'satisfied'
        ? `✓ gate satisfied by an identical engine command on this candidate: ${event.command}`
        : null;
    case 'stage.started':
      return `→ stage ${event.stage ?? 'release'}: ${event.title}`;
    case 'stage.finished':
      return `✓ stage ${event.stage ?? 'release'} finished in ${event.title}`;
    case 'command.started':
      return `  ${event.stage ?? 'release'} $ ${event.command}`;
    case 'command.finished':
      return `  ${event.stage ?? 'release'} ${exitText(event.exitCode)}${seconds(event.durationMs)}: ${event.command}`;
    case 'build.admission':
      return renderBuildAdmission(event);
    case 'failure':
      return `✗ ${event.stage ?? 'release'}: ${event.message}`;
    case 'engine.said':
      return `  ${event.stage ?? 'release'} ${event.line}`;
    case 'step.started':
      return event.outage ? `  ${event.stage ?? 'release'} · ${event.step}` : null;
    case 'step.finished':
      return event.outage
        ? `  ${event.stage ?? 'release'} ${event.outcome === 'failed' ? '✗' : event.outcome === 'passed' ? '✓' : '·'} ${event.step}${seconds(event.durationMs)}`
        : null;
    case 'verdict':
      return `${event.line} at stage ${event.stage ?? 'not admitted'}${event.lastCommand === null ? '; no command ran' : `; last command ${event.lastCommand}`}`;
    case 'wave.finished':
    case 'heartbeat':
    case 'attempt.finished':
      return null;
  }
}
