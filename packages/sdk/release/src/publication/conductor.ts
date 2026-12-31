import type { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import type { ReleaseAttemptNumber } from '../../../src/release-observability.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readDeclaredReleaseContent } from '../release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  type ReleaseContent,
} from '../release/content-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import { resolveRunCwd } from '../run/run-cwd.ts';
import { PublicationPlannedStagesSchema } from './observation-contract.ts';
import {
  type EarlierPublicationParts,
  type EarlierPublicationPartsQuestion,
  type PublicationPart,
  publicationPartBounds,
  readEarlierPublicationParts,
} from './parts.ts';
import {
  type PublicationProgress,
  publicationProgressEnvironment,
} from './parts-contract.ts';
import { assertPublicationProjectMatchesRepository } from './project-id-guard.ts';
import { publicationFailureDetail } from './projection.ts';
import { publisherEnvironment } from './publisher-process.ts';

/**
 * Run a publication stage by stage and write every transition to the ledger.
 *
 * This exists because the writing rules are fragile and shared. The ledger folds
 * a run's state from its LAST transition, so `verified` belongs exactly once, on
 * the last stage — written on an intermediate one it shows the whole release as
 * finished while half of it is still ahead. A stage that completed is shown by
 * the next one starting, a run that stopped is shown by one `failed` and nothing
 * after it, and evidence learned mid-run has to appear on every transition from
 * then on or the finished run points at nothing.
 *
 * A release may be made in parts: built now, published later, installed later still. It stays one record.
 * The project gives the whole plan and names the part, a part goes on in the record the one before it
 * stopped in, and only the last stage of the plan writes `verified`. Projects that cut the plan themselves
 * wrote every part as a release of its own, the first of them verified before anything was published.
 *
 * None of that is a project's business, and two projects had already written it
 * twice: line for line the same code, differing only in identity and in which
 * evidence flag one of them had learned to pass. A fix in one did not reach the
 * other, and the copies drifted silently. The ledger and `publication-observe`
 * belong to this package, so how they are written belongs here too; a project
 * declares its stages and its identity and nothing else.
 *
 * The identity is this package's own publication identity minus the two fields
 * that say what kind of record it is — a project names a registry and a package,
 * and the schema version and the kind are the ledger's answer, not a project's.
 * It is derived from that schema rather than spelled a third way, so a project
 * and the ledger cannot disagree about what a publication is called.
 */
export { type Actor, ActorSchema, parseActorSpec } from '../../../src/actor.ts';
export {
  type ReleaseAttemptNumber,
  ReleaseAttemptNumberSchema,
  type ReleaseMigrationsAudit,
  ReleaseMigrationsAuditSchema,
  type ReleaseOperationCommand,
  ReleaseOperationCommandSchema,
  type ReleaseOperatorTiming,
  ReleaseOperatorTimingSchema,
  type ReleaseTimingBreakdown,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
export {
  type MuxSessionActorInfo,
  resolveActor,
  resolveActorAsync,
} from '../actor/resolve.ts';

export const PublicationConductorIdentitySchema = ReleasePublicationIdentitySchema.omit({
  schemaVersion: true,
  kind: true,
});
export type PublicationConductorIdentity = z.infer<
  typeof PublicationConductorIdentitySchema
>;

/**
 * One publication in flight.
 *
 * The two evidence fields are mutable on purpose and read at the moment each
 * transition is written: a run learns its CI run and its release URL part way
 * through, and every transition after that carries them. A snapshot taken when
 * the run was declared would leave the finished release pointing at nothing,
 * which is the state the ledger is read to escape.
 */
export type ConductedPublication = {
  /** Capture the owner's declared units at `sha` before the first stage. */
  readonly repositoryRoot?: string;
  /** Working directory (checkout root) the publication is conducted from; defaults to `repositoryRoot` or `process.cwd()`. */
  readonly cwd?: string | null;
  /** Optional `owner/repo` fallback when `repositoryRoot` has no committed `.passport.json`. */
  readonly repositoryId?: string;
  readonly releaseContent?: ReleaseContent;
  readonly releaseIntent?: ReleaseIntentDeclaration;
  readonly actor?: Actor;
  readonly attemptNumber?: ReleaseAttemptNumber;
  readonly identity: PublicationConductorIdentity;
  /** The run id; the ledger keys a run by it. A part that goes on in an earlier record keeps that record's id. */
  readonly id: string;
  readonly version: string;
  readonly sha: string;
  /** The tag this publication is cut from, when the project cuts one. */
  readonly tag?: string | null;
  /** The whole plan of the release, in order, also when this start runs a part of it. */
  readonly stages: readonly string[];
  /** The stage after which anybody can take the version. What follows it installs, rolls out or attests. */
  readonly publishStage: string;
  /** The run that actually published, once there is one to point at. */
  ciUrl: string | null;
  /** Where the published thing can be seen. It is recorded from the moment the version is out. */
  releaseUrl: string | null;
};

export type ConductedTransition = PublicationProgress & {
  readonly stage: string;
  readonly state: 'running' | 'verified' | 'failed';
  readonly durationMs: number | null;
  /** Stable transition discriminator within a stage (for example `'stage-completed'`). */
  readonly transitionKey?: string;
  /** Why a failed stage failed, bounded as the journal bounds it. */
  readonly detail?: string;
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** `null` when the transition was recorded, otherwise why it was not. */
export type PublicationConductorJournal = {
  (
    publication: ConductedPublication,
    transition: ConductedTransition,
  ): Promise<string | null>;
  /** What this journal holds of the same release. Without it every part is a record of its own. */
  readonly earlierParts?: (
    question: EarlierPublicationPartsQuestion,
  ) => Promise<EarlierPublicationParts>;
};

export type ConductedStage = { readonly name: string; readonly run: () => Promise<void> };

export type ConductedOutcome = {
  /** `paused`: every stage of this part is done, and the release has stages left. */
  state: 'verified' | 'failed' | 'paused';
  /** The record of the release, which is an earlier one when this part went on in it. */
  id: string;
  /** When the version came out; `null` while it has not. */
  publishedAt: string | null;
  /** The stage to go on with; `null` unless the release is paused. */
  pausedBefore: string | null;
  /** The stage that stopped the run, or `null` when none did. */
  failedStage: string | null;
  /**
   * How many transitions the journal refused.
   *
   * Counted and returned rather than thrown: a release is not made to fail by
   * its own observer. But a run the ledger lost is invisible, so a refusal is
   * never silent either.
   */
  journalFailures: number;
  durations: Record<string, number>;
};

/**
 * The arguments one transition is written with.
 *
 * Separate from the spawning so a caller can see what would be written, and so
 * the flags are provable without a child process.
 */
function explicitPublicationCwd(
  publication: Pick<ConductedPublication, 'cwd' | 'repositoryRoot'>,
): string | null {
  if (publication.cwd === null) return null;
  if (publication.cwd !== undefined) return resolveRunCwd(publication.cwd);
  if (publication.repositoryRoot !== undefined)
    return resolveRunCwd(publication.repositoryRoot);
  return null;
}

export function publicationObserveArgv(
  publication: ConductedPublication,
  transition: ConductedTransition,
  command = 'publication-observe',
): string[] {
  const cwd = explicitPublicationCwd(publication);
  return [
    command,
    '--project',
    publication.identity.projectId,
    '--registry',
    publication.identity.registry,
    '--package',
    publication.identity.packageName,
    '--version',
    publication.version,
    ...(publication.tag === undefined || publication.tag === null
      ? []
      : ['--tag', publication.tag]),
    '--sha',
    publication.sha,
    '--run',
    publication.id,
    '--stages',
    publication.stages.join(','),
    ...(publication.releaseContent === undefined
      ? []
      : ['--release-content', JSON.stringify(publication.releaseContent)]),
    ...(publication.releaseIntent === undefined
      ? []
      : ['--release-intent', JSON.stringify(publication.releaseIntent)]),
    ...(publication.actor === undefined
      ? []
      : ['--actor', JSON.stringify(publication.actor)]),
    ...(publication.attemptNumber === undefined
      ? []
      : ['--attempt-number', String(publication.attemptNumber)]),
    ...(cwd === null ? [] : ['--cwd', cwd]),
    '--stage',
    transition.stage,
    '--state',
    transition.state,
    ...(transition.durationMs === null
      ? []
      : ['--duration-ms', String(Math.round(transition.durationMs))]),
    ...(transition.transitionKey === undefined
      ? []
      : ['--transition-key', transition.transitionKey]),
    ...(transition.detail === undefined ? [] : ['--detail', transition.detail]),
    ...(publication.ciUrl === null ? [] : ['--ci-url', publication.ciUrl]),
    ...(publication.releaseUrl === null ? [] : ['--release-url', publication.releaseUrl]),
  ];
}

export type PublicationJournalSpawn = (
  argv: readonly string[],
  /** What the transition says beside its arguments. */
  environment: Readonly<Record<string, string>>,
) => Promise<{
  exitCode: number | null;
  stderr: string;
}>;

/** How long one journal write may take before it is treated as a refusal. */
export const PUBLICATION_JOURNAL_TIMEOUT_MS = 10_000;

/** A journal write is a line of text; its diagnostic is a short one. */
const PUBLICATION_JOURNAL_MAX_OUTPUT_BYTES = 65_536;

const spawnPublicationObserve: PublicationJournalSpawn = async (argv, environment) => {
  const [command, ...args] = argv;
  if (command === undefined) throw new Error('publication-journal-command-empty');
  try {
    const result = await runFiniteCommand({
      argv: [command, ...args],
      environment: ambientEnvironmentWithoutInspector({
        ...(await publisherEnvironment()),
        ...environment,
      }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: PUBLICATION_JOURNAL_MAX_OUTPUT_BYTES } },
      timeoutMs: PUBLICATION_JOURNAL_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode,
      stderr: commandText(result, 'stderr', { trim: false, invalid: 'replace' }),
    };
  } catch (error) {
    /* A write that outlived its bound was killed, which the ledger reads as a refusal. */
    if (overranCommandBound(error, 'timeout')) return { exitCode: null, stderr: '' };
    throw error;
  }
};

/**
 * Write transitions by calling the journal command.
 *
 * One retry, and only one: the writer is idempotent per transition — the event
 * id is a digest of the run, the stage, the state and the ordinal — so a second
 * call can fill a gap left by a transient failure and can never append a
 * duplicate. A third would only lengthen a release nobody is watching.
 */
export function commandPublicationJournal(
  input: {
    command?: string;
    spawn?: PublicationJournalSpawn;
    /** Where the command keeps the journal, when that is not the place of this machine. */
    publicationRoot?: string;
  } = {},
): PublicationConductorJournal {
  const command = input.command ?? 'publication-observe';
  const spawn = input.spawn ?? spawnPublicationObserve;
  const write = async (
    publication: ConductedPublication,
    transition: ConductedTransition,
  ): Promise<string | null> => {
    let detail = '';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await spawn(
        publicationObserveArgv(publication, transition, command),
        publicationProgressEnvironment(transition),
      );
      if (result.exitCode === 0) return null;
      detail = `exit ${result.exitCode ?? 'killed'}: ${result.stderr.trim().slice(-300)}`;
    }
    return detail;
  };
  return Object.assign(write, {
    earlierParts: async (question: EarlierPublicationPartsQuestion) =>
      await readEarlierPublicationParts(
        input.publicationRoot ?? hostAppsPlatformPaths({}).publicationRoot,
        question,
      ),
  });
}

type ConductInput = {
  publication: ConductedPublication;
  /** Every stage of the plan, also when `from` or `until` names a part of it. */
  stages: readonly ConductedStage[];
  journal: PublicationConductorJournal;
  report: (line: string) => void;
  /** Injected so a test measures durations without waiting for them. */
  clock?: () => number;
  now?: () => Date;
} & PublicationPart;

/** Everything a declaration can be refused for, read before the first stage runs. */
async function checkedReleaseContent(
  input: ConductInput,
): Promise<ReleaseContent | undefined> {
  const { publication, stages } = input;
  PublicationConductorIdentitySchema.parse(publication.identity);
  const releaseContent =
    publication.releaseContent ??
    (publication.repositoryRoot
      ? await readDeclaredReleaseContent({
          repositoryRoot: publication.repositoryRoot,
          sha: publication.sha,
          ...(publication.repositoryId === undefined
            ? {}
            : { repositoryId: publication.repositoryId }),
        })
      : undefined);
  if (releaseContent) {
    assertReleaseContentIdentity(releaseContent, {
      sha: publication.sha,
      version: publication.version,
    });
    assertReleaseContentNotes(releaseContent);
  }
  if (publication.repositoryRoot !== undefined) {
    await assertPublicationProjectMatchesRepository({
      repositoryRoot: publication.repositoryRoot,
      projectId: publication.identity.projectId,
      sha: publication.sha,
      ...(publication.repositoryId === undefined
        ? {}
        : { repositoryId: publication.repositoryId }),
      ...(releaseContent === undefined ? {} : { releaseContent }),
    });
  }
  PublicationPlannedStagesSchema.parse([...publication.stages]);
  if (
    stages.length === 0 ||
    stages.map((stage) => stage.name).join(',') !== publication.stages.join(',')
  )
    throw new Error('a publication declares every stage of its plan, and at least one');
  if (!publication.stages.includes(publication.publishStage))
    throw new Error(
      `the stage that publishes is ${publication.publishStage}; stages are ${publication.stages.join(', ')}`,
    );
  return releaseContent;
}

/**
 * Run the stages in order, or the part of them that `from` and `until` name, and write their transitions.
 *
 * The declaration is validated before the first stage runs, not as each
 * transition is written: a run refused half way through has already published
 * something, and the refusal it deserved was available before it started.
 *
 * A part begins in the record of the same version and commit that stopped right before `from`. When there is
 * none, as after a failure, it begins a record of its own, whose plan is the stages still ahead: declaring
 * the others would show a run stuck before a step it never takes.
 */
export async function conductPublication(input: ConductInput): Promise<ConductedOutcome> {
  const { publication, stages, journal, report } = input;
  const clock = input.clock ?? (() => performance.now());
  const now = input.now ?? (() => new Date());
  const releaseContent = await checkedReleaseContent(input);
  const { first, end } = publicationPartBounds(publication.stages, input);
  const actor = publication.actor ?? (await resolveActorAsync());
  const cwd =
    publication.cwd === null
      ? null
      : (explicitPublicationCwd(publication) ?? resolveRunCwd());
  let journalFailures = 0;
  let earlier: EarlierPublicationParts = { continues: null, publishedAt: null };
  try {
    earlier =
      (await journal.earlierParts?.({ ...publication, from: input.from })) ?? earlier;
  } catch (error) {
    // tolerates: a release does not fail by its observer; the part is recorded on its own and the loss is counted.
    journalFailures += 1;
    report(`journal did not tell the earlier parts of the release: ${message(error)}`);
  }
  const id = earlier.continues ?? publication.id;
  const plan =
    earlier.continues === null ? publication.stages.slice(first) : publication.stages;
  let { publishedAt } = earlier;
  if (earlier.continues !== null) report(`goes on in the record ${id}`);
  const durations: Record<string, number> = {};
  const record = async (transition: ConductedTransition) => {
    const failure = await journal(
      {
        ...publication,
        id,
        stages: plan,
        releaseUrl: publishedAt === null ? null : publication.releaseUrl,
        /* The record has its number since its first part. */
        ...(earlier.continues === null ? {} : { attemptNumber: undefined }),
        actor,
        ...(cwd === null ? {} : { cwd }),
        ...(releaseContent ? { releaseContent } : {}),
      },
      { ...transition, ...(publishedAt === null ? {} : { publishedAt }) },
    );
    if (failure === null) return;
    journalFailures += 1;
    report(`journal did not record ${transition.stage} ${transition.state}: ${failure}`);
  };
  const outcome = (
    state: ConductedOutcome['state'],
    said: Partial<Pick<ConductedOutcome, 'failedStage' | 'pausedBefore'>> = {},
  ): ConductedOutcome => ({
    state,
    id,
    publishedAt,
    pausedBefore: null,
    failedStage: null,
    ...said,
    journalFailures,
    durations,
  });
  const pausedBefore = publication.stages[end];
  for (const [index, stage] of stages.slice(first, end).entries()) {
    await record({ stage: stage.name, state: 'running', durationMs: null });
    report(`${stage.name} running`);
    const began = clock();
    try {
      await stage.run();
    } catch (error) {
      const durationMs = Math.round(clock() - began);
      durations[stage.name] = durationMs;
      await record({
        stage: stage.name,
        state: 'failed',
        durationMs,
        detail: publicationFailureDetail(message(error)),
      });
      report(`${stage.name} failed after ${durationMs} ms: ${message(error)}`);
      return outcome('failed', { failedStage: stage.name });
    }
    const durationMs = Math.round(clock() - began);
    durations[stage.name] = durationMs;
    report(`${stage.name} done in ${durationMs} ms`);
    if (stage.name === publication.publishStage) publishedAt ??= now().toISOString();
    if (first + index === stages.length - 1)
      await record({ stage: stage.name, state: 'verified', durationMs });
    else
      await record({
        stage: stage.name,
        state: 'running',
        durationMs,
        transitionKey: 'stage-completed',
        ...(first + index === end - 1 && pausedBefore !== undefined
          ? { pausedBefore }
          : {}),
      });
  }
  if (pausedBefore === undefined) return outcome('verified');
  report(`paused before ${pausedBefore}`);
  return outcome('paused', { pausedBefore });
}
