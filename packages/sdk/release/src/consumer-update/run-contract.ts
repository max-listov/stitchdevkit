import { z } from 'zod';
import { ConsumerMechanicalMigrationSchema } from '../../../src/consumer-update/mechanical-migrations-schema.ts';
import { ConsumerUpdateSuiteIdentitySchema } from '../../../src/consumer-update/owner-contract.ts';
import {
  type ConsumerPassportMigration,
  type ConsumerVocabularyDeclaration,
  vocabularyDeclarationNotice,
} from '../../../src/consumer-update/passport-migration-record.ts';
import { ConsumerUpdateApplyOutcomeSchema } from '../../../src/consumer-update/schemas.ts';
import { ReleaseVersionSchema } from '../../../src/release-version.ts';
import { ConsumerChangesSchema } from './breaking-changes.ts';

export const ConsumerUpdateRunResultSchema = z.strictObject({
  schema: z.literal('consumer-update-run/v1'),
  /**
   * `applied-action-required`: the suite is applied and pins in the consumer still name the
   * replaced one; `detail` lists them with their replacements and the commands to run after.
   */
  status: z.enum([
    'applied',
    'applied-action-required',
    'dry-run',
    'adoption-required',
    'failed',
    'cancelled',
  ]),
  consumerRoot: z.string().startsWith('/').max(4096),
  /** The node that issued authority; null for a preview, which asks for none. */
  issuer: z.string().nullable(),
  launchId: z.uuid().nullable(),
  workerPid: z.number().int().positive().nullable(),
  suite: ConsumerUpdateSuiteIdentitySchema.nullable(),
  /** Target package identity when updated through the public npm / signed GitHub Releases path. */
  npmRelease: z
    .strictObject({
      version: ReleaseVersionSchema,
      integrity: z.string().min(1).nullable(),
    })
    .optional(),
  changes: ConsumerChangesSchema.optional(),
  /** Mechanical consumer migrations planned (`--check`), applied, or warned during the update. */
  appliedMigrations: z.array(ConsumerMechanicalMigrationSchema).optional(),
  outcome: ConsumerUpdateApplyOutcomeSchema.nullable(),
  exitCode: z.number().int(),
  detail: z.string().min(1).max(4096),
  elapsedMs: z.number().nonnegative(),
});
export type ConsumerUpdateRunResult = z.infer<typeof ConsumerUpdateRunResultSchema>;

/**
 * Why an applied update is not done, in the worker's terms: the follow-through command that
 * failed and what it left unrun, or the stale references an older worker failed on.
 */
export function incompleteUpdateDetail(
  output: {
    result: object;
    followThrough?: {
      status: 'completed' | 'failed';
      steps: readonly {
        command: string;
        exitCode: number;
        outputTail?: string | undefined;
      }[];
      skipped: readonly string[];
    } | null;
  },
  notice = '',
): string {
  const failed = output.followThrough?.status === 'failed' ? output.followThrough : null;
  const step = failed?.steps.at(-1);
  /* What the update did besides, such as a passport key it removed, is said under the first line. */
  const said = notice === '' ? [] : [notice.slice(0, 1024)];
  if (!failed || !step)
    return [incompleteWithoutFollowThrough(output.result), ...said].join('\n');
  const skipped =
    failed.skipped.length > 0
      ? ` and ${failed.skipped.map((command) => `\`${command}\``).join(', ')} did not run`
      : '';
  const rerun = `run ${[step.command, ...failed.skipped].join(' && ')} in the consumer`;
  /* A worker before the tail was kept says only what failed. */
  if (step.outputTail === undefined || step.outputTail === '')
    return [
      `target applied the bound suite; \`${step.command}\` exited ${step.exitCode}${skipped}: ${rerun}`.slice(
        0,
        ACTION_REQUIRED_DETAIL_MAX - 1025,
      ),
      ...said,
    ].join('\n');
  /*
   * The command's own refusal leads: a verdict that said only "exited 1" sent the operator to run
   * it again by hand to learn that the passport held a key the new suite had removed.
   */
  const lines = step.outputTail.split('\n');
  const refusal = lines.find((line) => REFUSAL_LINE.test(line)) ?? lines.at(-1) ?? '';
  const head = `\`${step.command}\` exited ${step.exitCode}: ${refusal.trim()}`.slice(
    0,
    1024,
  );
  const footer =
    `target applied the bound suite; \`${step.command}\` exited ${step.exitCode}${skipped}: ${rerun}`.slice(
      0,
      1024,
    );
  /* The verdict is bounded; the quoted output gives way from its front, never the refusal or the command to run. */
  const quoted = lines.map((line) => `  ${line}`);
  const detail = () => [head, ...said, 'its output ends:', ...quoted, footer].join('\n');
  while (quoted.length > 0 && detail().length > ACTION_REQUIRED_DETAIL_MAX)
    quoted.shift();
  return detail().slice(0, ACTION_REQUIRED_DETAIL_MAX);
}

/** The first line a command's output gives to its refusal, when one reads as such. */
const REFUSAL_LINE = /^\s*(?:error\b|Error\b|[✗×]|\w*Error:|refus)/;

function incompleteWithoutFollowThrough(result: object): string {
  const stale =
    'staleReferences' in result && Array.isArray(result.staleReferences)
      ? result.staleReferences.length
      : 0;
  if (stale > 0)
    return `target applied the bound suite and reported ${stale} stale reference(s) to the replaced suite`;
  return 'target applied the bound suite and reported incomplete consumer checks';
}

/**
 * What the update did or would do to the manifests that disagree with the suite's pins, in the
 * verdict itself: a preview and the update after it say the same, so nobody has to know that the
 * rewrite is a flag of the command and that a preview without it only reports.
 */
export function alignmentNotice(alignment: {
  applied: boolean;
  findings: readonly { name: string }[];
}): string {
  if (alignment.findings.length === 0) return '';
  const counts = new Map<string, number>();
  for (const finding of alignment.findings)
    counts.set(finding.name, (counts.get(finding.name) ?? 0) + 1);
  const names = [...counts]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(', ');
  const count = alignment.findings.length;
  return alignment.applied
    ? `; ${count} manifest value(s) aligned with the suite's pins (${names})`
    : `; ${count} manifest value(s) differ from the suite's pins and stay as declared (${names}): add --align to the same command to have them written`;
}

/**
 * What the update did or would do to the passport: a key the suite it installs refuses, when
 * removing the key is the whole migration, and a vocabulary the suite requires it to declare.
 * Said in the verdict of the preview and of the update alike.
 */
export function passportNotice(outcome: {
  passport?: ConsumerPassportMigration | undefined;
  vocabulary?: ConsumerVocabularyDeclaration | undefined;
}): string {
  const { passport, vocabulary } = outcome;
  const removed =
    passport === undefined
      ? ''
      : passport.applied
        ? `; ${passport.file}: ${passport.removed.join(', ')} removed, which the suite refuses (${passport.note})`
        : `; ${passport.file} declares ${passport.removed.join(', ')}, which the suite refuses and an update without --align will not apply over: add --align to the same command to have it removed`;
  return `${removed}${vocabulary === undefined ? '' : `; ${vocabularyDeclarationNotice(vocabulary)}`}`;
}

/** A one-line verdict with the alignment and passport notices after it. */
export function withAlignmentNotice(
  detail: string,
  outcome: {
    alignment: Parameters<typeof alignmentNotice>[0];
  } & Parameters<typeof passportNotice>[0],
): string {
  return `${detail}${alignmentNotice(outcome.alignment)}${passportNotice(outcome)}`.slice(
    0,
    ACTION_REQUIRED_DETAIL_MAX,
  );
}

/**
 * The action an update leaves, or a preview says it will leave: each pin that still names the
 * replaced suite, with its replacement when it is a digest, then the commands to run once they
 * are edited.
 */
export function actionRequiredDetail(
  output: {
    result: {
      staleReferences: readonly {
        file: string;
        line: number;
        name: string;
        replacement?: string | undefined;
      }[];
      verification: { nextCommands: readonly string[] };
    };
  },
  tense: 'applied' | 'previewed' = 'applied',
  /** Said once under the first line, before the list of pins, which is the part that gives way to the bound. */
  notice = '',
): string {
  const pins = output.result.staleReferences.map(
    (pin) =>
      `${pin.file}:${pin.line} ${pin.name}${pin.replacement ? ` → ${pin.replacement}` : ''}`,
  );
  const head =
    tense === 'applied'
      ? `target applied the bound suite; ${pins.length} pin(s) still name the replaced suite:`
      : `target previewed the bound suite; applying it leaves ${pins.length} pin(s) naming the replaced suite:`;
  const tail = `then: ${output.result.verification.nextCommands.join(' && ')}`;
  /* The verdict is bounded; the list gives way first, and only commands longer than the bound are cut. */
  const room =
    ACTION_REQUIRED_DETAIL_MAX - head.length - notice.length - tail.length - 80;
  const shown: string[] = [];
  let used = 0;
  for (const pin of pins) {
    if (used + pin.length + 3 > room) break;
    shown.push(`  ${pin}`);
    used += pin.length + 3;
  }
  const omitted = pins.length - shown.length;
  return [
    head,
    ...(notice === '' ? [] : [notice]),
    ...shown,
    ...(omitted > 0
      ? [`  … and ${omitted} more: run the consumer update again to list them`]
      : []),
    tail,
  ]
    .join('\n')
    .slice(0, ACTION_REQUIRED_DETAIL_MAX);
}

const ACTION_REQUIRED_DETAIL_MAX = 4096;
