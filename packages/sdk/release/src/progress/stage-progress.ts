import type { LauncherProgressEvent } from '../artifact/launcher-progress.ts';
import type { ReleaseProgressBody } from './progress-stream.ts';

/**
 * A structural entry of the engine's stage log as a progress event of the node phase.
 *
 * The stage log is the engine's own record and stays the source: the node hands its
 * entries to the operator as they are, and this is the one place they become events.
 */
export function stageLogProgress(event: LauncherProgressEvent): ReleaseProgressBody {
  const phase = 'node';
  switch (event.type) {
    case 'stage-start':
      return { kind: 'stage.started', phase, stage: event.stage, title: event.text };
    case 'stage-finish':
      return { kind: 'stage.finished', phase, stage: event.stage, title: event.text };
    case 'command-start':
      return {
        kind: 'command.started',
        phase,
        stage: event.stage,
        command: event.text,
        ...(event.commandId === undefined ? {} : { commandId: event.commandId }),
      };
    case 'command-finish':
      return {
        kind: 'command.finished',
        phase,
        stage: event.stage,
        command: event.text,
        ...(event.commandId === undefined ? {} : { commandId: event.commandId }),
        exitCode: event.exitCode ?? null,
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      };
    case 'build-admission':
      return {
        kind: 'build.admission',
        phase,
        stage: event.stage,
        command: event.text,
        commandId: event.commandId,
        className: event.className,
        notice: event.notice,
      };
    case 'failure':
      return { kind: 'failure', phase, stage: event.stage, message: event.text };
    case 'said':
      return { kind: 'engine.said', phase, stage: event.stage, line: event.text };
    case 'step-start':
      return {
        kind: 'step.started',
        phase,
        stage: event.stage,
        step: event.text,
        outage: event.outage ?? false,
      };
    case 'step-finish':
      return {
        kind: 'step.finished',
        phase,
        stage: event.stage,
        step: event.text,
        durationMs: event.durationMs ?? 0,
        ...(event.outcome === undefined ? {} : { outcome: event.outcome }),
        outage: event.outage ?? false,
      };
  }
}
