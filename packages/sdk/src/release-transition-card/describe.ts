import type { ReleaseTransition } from '../release-transition.ts';
import type {
  ReleaseCard,
  ReleaseCardComponent,
  ReleaseCardKind,
  ReleaseCardLine,
  ReleaseCardPresentation,
  ReleaseIncident,
} from './contract.ts';
import { type ReleaseCardWords, releaseCardWords } from './words.ts';

/** How the card writes a date when the project names no `dateLocale`. */
const DATE_LOCALE = 'en-GB';

/** A stage is shown only as the engine's own identifier, never as free text of a failure. */
const PUBLIC_STAGE = /^[a-z][a-z0-9-]{0,63}$/;

function line(
  kind: ReleaseCardLine['kind'],
  icon: string,
  text: string,
  extra: Partial<Pick<ReleaseCardLine, 'label' | 'strong' | 'componentId'>> = {},
): ReleaseCardLine {
  return {
    kind,
    icon,
    label: extra.label ?? null,
    text,
    strong: extra.strong ?? false,
    ...(extra.componentId === undefined ? {} : { componentId: extra.componentId }),
  };
}

/** Only a later verified terminal transition of another invocation closes a release incident. */
export function resolvesReleaseIncident(
  transition: ReleaseTransition,
  incident: ReleaseIncident | null,
): boolean {
  return (
    transition.outcome === 'verified' &&
    incident !== null &&
    transition.invocationId !== incident.invocationId &&
    Date.parse(transition.at) > Date.parse(incident.at)
  );
}

function cardKind(transition: ReleaseTransition, recovering: boolean): ReleaseCardKind {
  switch (transition.outcome) {
    case 'verified':
      if (recovering) return 'recovered';
      return transition.command === 'rollback' ? 'rolled-back' : 'released';
    case 'failed':
      return 'failed';
    case 'rejected':
      return 'rejected';
    case 'no-op':
      return 'no-op';
  }
}

function impactLine(transition: ReleaseTransition, words: ReleaseCardWords) {
  switch (transition.impact) {
    case 'previous-version-serving':
      return line('impact', '🟢', words.previousServing);
    case 'nothing-changed':
      return line('impact', '🟢', words.nothingChanged);
    case 'new-version-serving':
      return line('impact', '🟢', words.newServing);
    case 'new-version-serving-unverified':
      return line('impact', '🟠', words.newUnverified);
    case 'unknown':
      return line('impact', '⚪', words.impactUnknown);
  }
}

function productLine(transition: ReleaseTransition, words: ReleaseCardWords) {
  const { before, after } = transition.product;
  if (transition.impact === 'unknown')
    return line(
      'product',
      '🏷️',
      `${words.previous} · ${before ?? words.unknownVersion}; ${words.servingUnknown}`,
    );
  return line(
    'product',
    '🏷️',
    before === after
      ? (after ?? words.unknownVersion)
      : `${before ?? words.unknownVersion} → ${after ?? words.unknownVersion}`,
  );
}

/** An unknown switch or an unknown impact is said as unknown, never as "unchanged". */
function componentLine(
  transition: ReleaseTransition,
  component: ReleaseCardComponent,
  words: ReleaseCardWords,
) {
  const state = transition.components.find((candidate) => candidate.id === component.id);
  let text: string;
  if (!state) text = words.unknownVersion;
  else if (transition.impact === 'unknown')
    text = `${words.previous} · ${state.before.version ?? words.unknownVersion}; ${words.servingUnknown}`;
  else if (state.switched === null)
    text = `${state.after.version ?? words.unknownVersion} · ${words.switchUnknown}`;
  else if (state.switched)
    text = `${state.before.version ?? words.unknownVersion} → ${state.after.version ?? words.unknownVersion}${transition.outcome === 'verified' ? '' : ` · ${words.unverified}`}`;
  else text = `${words.unchanged} · ${state.after.version ?? words.unknownVersion}`;
  return line('component', component.icon ?? '⚙️', text, {
    label: component.label,
    componentId: component.id,
  });
}

/**
 * A measured interruption is an upper bound on the sampling grid, so it is said as "at most";
 * a measurement that did not happen is never a zero.
 */
function availabilityLine(transition: ReleaseTransition, words: ReleaseCardWords) {
  const availability = transition.serviceAvailability;
  switch (availability.status) {
    case 'measured': {
      if (availability.interruptionMs === 0)
        return line('availability', '⏱️', words.noneObserved, {
          label: words.interruption,
        });
      const measured = words.measured.replace(
        '{ms}',
        String(availability.interruptionMs),
      );
      const resolution = availability.resolution
        ? ` (${words.resolution.replace('{ms}', String(availability.resolution.sampleIntervalMs))})`
        : '';
      return line('availability', '⏱️', `${measured}${resolution}`, {
        label: words.interruption,
      });
    }
    case 'not-measured':
      return line('availability', '⚪', words.notMeasured);
    case 'incomplete':
      return line('availability', '⚪', words.incomplete);
    case 'unavailable':
      return line('availability', '⚪', words.unavailable);
    case 'observer-failed':
      return line('availability', '⚪', words.observerFailed);
  }
}

function timeLine(transition: ReleaseTransition, presentation: ReleaseCardPresentation) {
  const stamp = new Intl.DateTimeFormat(presentation.dateLocale ?? DATE_LOCALE, {
    timeZone: presentation.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).format(new Date(transition.at));
  return line('time', '📅', stamp);
}

/**
 * The card of one terminal transition: pure, total and free of any channel. It reads no clock,
 * file or process state. Internal availability reasons, raw failures and process timing are not
 * in it; what a project declared public (labels, an available summary) is.
 *
 * `incident` is the release incident open when this transition arrived, as the journal keeps it.
 */
export function describeReleaseTransition(
  transition: ReleaseTransition,
  presentation: ReleaseCardPresentation,
  incident: ReleaseIncident | null = null,
): ReleaseCard {
  const words = releaseCardWords(presentation.words);
  const recovering = resolvesReleaseIncident(transition, incident);
  const kind = cardKind(transition, recovering);
  const switched = presentation.components.some((component) =>
    transition.components.some(
      (state) => state.id === component.id && state.switched === true,
    ),
  );
  const verified = transition.outcome === 'verified';
  const stage = transition.failedStage;
  const titles: Record<ReleaseCardKind, string> = {
    released: words.released,
    'rolled-back': words.rolledBack,
    recovered: words.recovered,
    failed: words.failed,
    rejected: words.rejected,
    'no-op': words.noOp,
  };
  const lines: ReleaseCardLine[] = [
    line('project', '📦', presentation.project, { strong: true }),
    line('environment', '🌍', presentation.environment, { strong: true }),
    ...(recovering && transition.command === 'rollback'
      ? [line('rollback', '↩️', words.rolledBack)]
      : []),
    impactLine(transition, words),
    productLine(transition, words),
    ...presentation.components.map((component) =>
      componentLine(transition, component, words),
    ),
    ...(verified || kind === 'no-op'
      ? []
      : [
          line(
            'stage',
            '💥',
            stage && PUBLIC_STAGE.test(stage) ? stage : words.stageUnknown,
            { label: words.stage },
          ),
        ]),
    ...(!verified && transition.stages.includes('rolled-back')
      ? [line('rolled-back', '↩️', words.rolledBackAfterFailure)]
      : []),
    ...(transition.summary.status === 'available'
      ? [line('summary', '💬', transition.summary.text)]
      : transition.summary.status === 'unavailable'
        ? [line('summary', '⚪', words.summaryUnknown)]
        : []),
    availabilityLine(transition, words),
    timeLine(transition, presentation),
  ];
  return {
    kind,
    tone: verified ? 'success' : kind === 'no-op' ? 'neutral' : 'failure',
    /*
     * A run that changed nothing a reader knows is not news by default: a no-op, or a verified
     * deploy that switched no declared component. A rollback and a recovery always are.
     */
    worthAnnouncing: kind !== 'no-op' && (kind !== 'released' || switched),
    icon: verified ? '🟢' : kind === 'no-op' ? '⚪' : '🔴',
    title: titles[kind],
    lines,
    transition,
  };
}
