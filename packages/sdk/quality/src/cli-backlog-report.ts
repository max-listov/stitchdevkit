import { devkitVersion } from '../../src/devkit-version.ts';
import { inspectBacklogContract } from './backlog-contract.ts';
import {
  MAX_BACKLOG_REPAIR_PASSES,
  repairBacklogContract,
} from './backlog-contract-repair.ts';
import type { BacklogContractReport } from './backlog-contract-schema.ts';
import type { BacklogInvocation } from './cli-backlog-settings.ts';
import type { ParticipantIdentityAudit } from './participant-identity-audit.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

export const BACKLOG_USAGE = [
  'Usage: devkit-quality backlog [root] [options]',
  '',
  '  --write                     apply the repairs the check reported',
  '  --audit-participants       print the complete identity audit without repairs; cannot combine with --write',
  '  --write-stages <a,b>        stages whose files may be rewritten (default: all but done)',
  '  --backlog-roots <a,b>       where the stage directories live (default: docs/backlog)',
  '  --documentation-roots <a,b> which markdown is subject to the contract (default: docs)',
  '  --fields <a,b>              frontmatter fields carrying references',
  '  --keys <a,b>                repository keys a reference may name',
  '  --repository-key <owner/repo>  this repository, so a requester naming it is refused',
  '  --raw-artifact-registry <file> exact SHA-256 raw-artifact registry; directory entries grant no exemption',
  '  --source <dir>              checkout of the paired source repository (default: the sibling named after it)',
  '  --require <field:date>      a field this repository requires, from a date',
  '',
  '  A value shape and the roles a participants log must carry are declared in',
  `  ${PASSPORT_FILE}, not on the command line: they belong to the`,
  '  repository rather than to whoever typed the command.',
].join('\n');

/**
 * The machine-readable report of one check.
 *
 * `--report` is in the usage line every operation shares, so it read as supported here and
 * was discarded: a consumer passed a path, got exit 0 and no file, and not a word on stderr.
 * An accepted flag that does nothing is worse than an unknown one, because an unknown one
 * complains. It also put the one number that says whether `findings` is the whole answer out
 * of reach of anyone using the command rather than the API.
 */
export async function writeBacklogReport(
  reportPath: string | undefined,
  contract: BacklogContractReport,
): Promise<void> {
  if (reportPath === undefined) return;
  await Bun.write(
    reportPath,
    `${JSON.stringify(
      {
        schema: 'backlog-contract-report/v1',
        version: devkitVersion(),
        tasks: contract.tasks.size,
        findings: contract.findings,
        warnings: contract.warnings,
        rawFindings: contract.rawFindings,
        ownerAcceptedHistory: contract.ownerAcceptedHistory,
        unsettleable: contract.unsettleable,
        outsideFindings: contract.outsideFindings,
        externalRelations: contract.externalRelations,
        authorlessJournals: contract.authorlessJournals,
        participantIdentity: contract.participantIdentity,
        backlogRootExpansions: contract.backlogRootExpansions,
        unknownStageFolders: contract.unknownStageFolders,
        rawArtifactRegistryRootsIgnored: contract.rawArtifactRegistryRootsIgnored,
        pairedRepos: contract.pairedRepos,
        appliedRequirements: contract.appliedRequirements,
        unexamined: {
          inClosedRecords: contract.unexaminedProseInClosedRecords,
          stillMoving: contract.unexaminedProseStillMoving,
          alreadyRotted: contract.unexaminedProseAlreadyRotted,
          dead: contract.unexaminedProseDead,
          patterns: contract.unexaminedProsePatterns,
        },
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * The exit code of the participant-identity audit: 1 when an enforced issue exists, 2 when
 * the audit could not judge (an unknown identity, or a participants log nobody configured),
 * 0 when it is clean.
 */
export function auditExitCode(
  identity: Pick<ParticipantIdentityAudit, 'issues' | 'unknown'>,
): number {
  if (identity.issues.some((issue) => issue.disposition === 'enforced')) return 1;
  const unjudged =
    identity.unknown > 0 ||
    identity.issues.some(
      (issue) => issue.field === 'participants' && issue.disposition === 'unconfigured',
    );
  return unjudged ? 2 : 0;
}

/**
 * A repair rewrites a reference from a path to the bare name, which is the whole point and
 * also a change of shape that leaves this repository: a reader resolving references by full
 * path stops finding them, and its links become dead text while the contract reports green.
 * One consumer caught it with two hundred and forty-two references about to be rewritten and
 * had to teach its resolver bare names first. The count is printed so nobody learns that from
 * their own interface.
 */
export function describeShapeChange(report: BacklogContractReport): string {
  const normalised = report.findings.filter(
    (finding) => finding.repairable && finding.reason === 'stage-in-reference',
  ).length;
  return normalised > 0
    ? `\n  ${normalised} reference(s) become a bare file name. A reader that resolves ` +
        'references by full path will not find them until it resolves names.'
    : '';
}

interface RepairOutcome {
  report: BacklogContractReport;
  passes: number;
  withheld: Awaited<ReturnType<typeof repairBacklogContract>>['withheld'];
  stages: string[];
  declared: boolean;
}

/**
 * Repairs are applied until they stop producing new ones, because one pass is not a fixed
 * point and the report after one pass said otherwise. A form repair can uncover a finding
 * the old form hid — the field order is read after the quotes come off, the stage after the
 * reference is rewritten — so a single pass printed "14 findings, 14 repaired by --write" and
 * exited 1, and the next run of the same command repaired two more and went green. Whoever
 * believed the first line walked away with a red gate and the conviction it was green.
 *
 * Bounded, and the bound is reported rather than hidden: a repair that keeps producing work
 * is a defect in the repair, and looping over it forever would hide exactly that.
 */
export async function repairUntilSettled(input: {
  invocation: BacklogInvocation;
  report: BacklogContractReport;
  announce(file: string): void;
}): Promise<RepairOutcome> {
  const { root, settings, backlogRoots, writeStages } = input.invocation;
  let current = input.report;
  let passes = 0;
  let withheld: RepairOutcome['withheld'] = [];
  let stages: string[] = [];
  let declared = false;
  while (passes < MAX_BACKLOG_REPAIR_PASSES) {
    const pass = await repairBacklogContract({
      root,
      report: current,
      ...(backlogRoots?.length ? { backlogRoots } : {}),
      ...(writeStages?.length ? { writeStages } : {}),
    });
    passes += 1;
    withheld = pass.withheld;
    stages = pass.stages;
    declared = pass.declared;
    for (const file of pass.written) input.announce(file);
    current = await inspectBacklogContract({ root, ...settings });
    if (pass.written.length === 0) break;
  }
  return { report: current, passes, withheld, stages, declared };
}

/** The line printed when the repair bound was reached with repairable findings still open. */
export function describeUnsettledRepairs(outcome: RepairOutcome): string | null {
  return outcome.passes >= MAX_BACKLOG_REPAIR_PASSES &&
    outcome.report.findings.some((finding) => finding.repairable)
    ? `\n  stopped after ${outcome.passes} repair pass(es) with repairable findings left: a repair that ` +
        'keeps producing work is a defect in the repair, not something another pass will settle.'
    : null;
}

/**
 * Named, not hidden. Every repair this tool offers is content-preserving by construction —
 * a stage is dropped only when the task it names exists, and quoting changes no bytes inside
 * the value — so the owner is deciding about form, not about the record. One backlog carried
 * three hundred and thirty-three of these inside `done/` against ninety-one outside, and a
 * single command would have rewritten nine tenths of a record nobody had agreed to touch.
 */
export function describeWithheldRepairs(outcome: RepairOutcome): string | null {
  if (outcome.withheld.length === 0) return null;
  return (
    `\n  ${outcome.withheld.length} repair(s) withheld: the search covers the repository, the write ` +
    `covers ${outcome.stages.join(', ')}, ${
      outcome.declared
        ? `which ${PASSPORT_FILE} declares`
        : 'which is every stage but done/ by default'
    }. They ` +
    'change form and not content — a stage is dropped only when the task it names exists, ' +
    'and quoting changes no bytes inside the value. ' +
    'For canonical tasks, select writable stages with ' +
    '--write-stages inbox,planned,in-progress,icebox,done. A task in an unknown folder must be moved to a canonical stage first (and files under `<backlogRoot>/outbox/` moved to `<documentationRoot>/outbox/<recipient>/`); this flag never makes those locations writable.'
  );
}
