import path from 'node:path';
import packageManifest from '../../package.json' with { type: 'json' };
import { devkitVersion } from '../../src/devkit-version.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import type { BacklogContractReport } from './backlog-contract-schema.ts';
import { formatPairedReposReminder } from './passport-content.ts';

/**
 * Who checked, and what the answer reads like to a person.
 *
 * The identity of the checker belongs beside the rendering rather than beside
 * the rules: it exists so that a report says whether it came from inside the
 * tree it judged, and a reader who cannot tell a gate from a review cannot tell
 * a green from a courtesy. The rendering is the only place in this package that
 * decides how many decimals a number gets.
 */

/**
 * Where the checker itself came from, when that is not the tree it checked.
 *
 * "My gate is green" and "a neighbour looked and said green" printed the same
 * tick. Several repositories declared a contract they cannot yet enforce —
 * their vendored suite predates the subcommand — and every green they have is
 * from someone else's checkout, which is a review and not a gate. The
 * difference has to be visible in the line, because a file in the root looks
 * like a working gate and the next reader will assume it is one.
 */
/**
 * Whether the checker belongs to the tree it checked, asked of the checker's
 * own directory.
 *
 * The first version asked it of the enclosing checkout, computed as three
 * levels above this file. In this workspace that is the repository root and
 * the answer was right; installed as a dependency it is the consumer's
 * `node_modules`, which never contains the repository being checked — so every
 * properly installed gate declared itself a review, and the path it printed
 * was assembled rather than observed: `<repo>/node_modules/packages/sdk/quality`,
 * a directory that exists nowhere. The fabricated path was the proof.
 *
 * The honest question is where the checker lives, not what encloses it. A
 * package installed into the tree it checks sits under that tree; a workspace
 * package does too. A neighbour's checkout pointed at someone else's backlog
 * does not, which is the one case the line exists for.
 */
export function checkerOriginLine(checkedRoot: string, packageRoot: string): string {
  const checked = path.resolve(checkedRoot);
  const origin = path.resolve(packageRoot);
  if (origin === checked || origin.startsWith(`${checked}${path.sep}`)) return '';
  /*
   * Named before located. Installed through a content-addressed store the path
   * carries thirty characters of hash and plus signs, and the two facts a
   * reader needs — which package and which version — are buried in the middle
   * of it. A consumer read the line and could not tell at a glance what had
   * checked their tree. The path stays, because it is the evidence; it stops
   * being the first thing.
   */
  return `\n   checker: ${packageManifest.name} ${packageManifest.version} at ${origin} — outside the tree it checked, so this is a review and not this repository's gate`;
}

export function checkerOrigin(root: string): string {
  return checkerOriginLine(root, devkitPackageRoot);
}

export function describeBacklogContract(report: BacklogContractReport): string {
  const relations = `\n   relations: ${report.taskRelations.edges.length} resolved, ${report.taskRelations.unresolved.length} unresolved (repository catalog incomplete; graph not certified across these references)`;
  const expandedRoots =
    report.backlogRootExpansions.length === 0
      ? ''
      : `\n   backlog roots: ${report.backlogRootExpansions
          .map((entry) => `${entry.pattern} -> ${entry.roots.join(', ')}`)
          .join('; ')}`;
  /*
   * A threshold that is applied and not printed makes green mean "green in the
   * part I looked at". `created` is written by hand and a date can be moved,
   * which is not a reason to drop the threshold and is exactly the reason the
   * report has to say which one it used.
   */
  /*
   * A class nobody looked at reads exactly like a class with nothing in it, so
   * it is named. Not a finding — a closed record may not be edited — but a
   * number, because "every reference names a file" was said over six of these
   * in one backlog, two of them already dead.
   */
  const unexamined =
    report.unexaminedProseInClosedRecords === 0
      ? ''
      : `\n   not examined: ${report.unexaminedProseInClosedRecords} stage path(s) in the prose of closed records, which are immutable` +
        (report.unexaminedProseAlreadyRotted > 0
          ? ` — ${report.unexaminedProseAlreadyRotted} already rotted: the target has left the stage the path names, so the path is dead while the name still resolves`
          : '') +
        (report.unexaminedProseStillMoving > 0
          ? ` — ${report.unexaminedProseStillMoving} name a stage the target can still leave, so they are alive today and die at its next move`
          : '') +
        (report.unexaminedProseDead > 0
          ? ` — ${report.unexaminedProseDead} name no task this backlog holds`
          : '') +
        (report.unexaminedProsePatterns > 0
          ? ` — ${report.unexaminedProsePatterns} are patterns rather than names, so they never resolved`
          : '') +
        (report.unexaminedProseAlreadyRotted === 0 &&
        report.unexaminedProseStillMoving === 0 &&
        report.unexaminedProseDead === 0 &&
        report.unexaminedProsePatterns === 0
          ? ' — all of them resolve where they say, and name done/, which is terminal'
          : '');
  /*
   * Named, never counted among the findings. "Needs a decision" is a promise
   * that one can be made; when every record involved is closed, the honest
   * report is that this will not move, and saying so is what keeps the rest of
   * the number worth reading.
   */
  const unsettleable =
    report.unsettleable.length === 0
      ? ''
      : `\n   not settleable: ${report.unsettleable.length} finding(s) no owner of this backlog can repair or decide — inside closed records, or in history written before the rule that names them` +
        /*
         * A dead pointer is named apart from the rest. Both are unrepairable
         * and both belong here, but they are not equally consequential: one is
         * a reference to a task that exists nowhere, the other is two ways of
         * spelling a name. Printed as one number the serious one is invisible
         * — a consumer found their dead pointer sitting among thirty-one
         * spelling differences, and the version before had told them plainly
         * that the target existed nowhere. Classifying by place must not
         * swallow what was known about nature.
         */
        `${
          report.unsettleable.some((finding) => finding.reason.endsWith('-and-dead'))
            ? ` — ${
                report.unsettleable.filter((finding) =>
                  finding.reason.endsWith('-and-dead'),
                ).length
              } of them point at a task that exists nowhere, which is a different thing from a difference of spelling`
            : ''
        } — ${report.unsettleable
          .map((finding) => `${finding.file}:${finding.line} ${finding.reason}`)
          .join(', ')}`;
  /*
   * The empty case is named, because it is the one that misleads. A consumer
   * wrote a task with none of the fields they believed were required and got
   * zero findings: no requirement had been declared, so none was checked, and
   * "nothing is wrong" and "nothing was asked" printed the same green.
   */
  /*
   * The one number that answers "is `findings` the whole answer", printed
   * whether or not it is zero — the zero is the statement, and a class nobody
   * looked at reads exactly like a class with nothing in it. It was added to
   * the report object and not to this text, which put the two surfaces back in
   * disagreement the other way round: the field existed and no reader saw it.
   */
  const outside =
    report.outsideFindings === 0
      ? `\n   outside findings: nothing, so this count is the whole answer${relations}`
      : `\n   outside findings: ${report.outsideFindings} noted and not counted above, so this count is not the whole answer${relations}`;
  /*
   * The mark a conversion leaves, below the line every requirement is drawn
   * at. Printed only when there is one, because unlike the count above it is
   * not a claim about completeness — it is a claim that something specific
   * happened, and a zero would be noise on every backlog that never carried
   * the old field.
   */
  const acceptedHistory =
    report.ownerAcceptedHistory.length === 0
      ? ''
      : `\n   owner-accepted historical unknown: ${report.ownerAcceptedHistory.map(({ finding, decision }) => `${finding.file}: ${finding.reason}/${finding.token}; accepted by ${decision.acceptedBy} at ${decision.acceptedAt}; evidence ${decision.evidence.file}@${decision.evidence.sha256}; ${decision.reason}`).join('; ')}; authorship remains unknown`;
  const converted =
    report.authorlessJournals === 0
      ? ''
      : report.ownerAcceptedHistory.length > 0
        ? `\n   journals with no author: ${report.authorlessJournals}, including exact owner-accepted unknown history; no author is inferred`
        : `\n   journals with no author: ${report.authorlessJournals}, ${report.ownerAcceptedHistory.length > 0 ? 'including exact owner-accepted unknown history' : report.authoredRequirementDeclared ? 'all older than the threshold' : 'and this repository declares no `authored` requirement, so nothing asked for one'}, and nothing failed — this is the shape a one-line \`responsible\` leaves when it is correctly converted, and it says nobody wrote those tasks. Restore an author only where the document itself proves one; where it does not, say where the fact went and check that it went there`;
  /*
   * What could not be converted, which is a third answer and not a failure.
   * A signature of fewer than two parts names neither a harness nor a model,
   * and writing one in would be the same defect as writing in an hour.
   */
  const prose =
    report.proseExecutors === 0
      ? ''
      : `\n   executor signatures still written as one string: ${report.proseExecutors}, none of them splittable without inventing the missing part — named here rather than failed, because a red that can only burn forever teaches ignoring the next real one`;
  /*
   * Questions that were not asked, named rather than omitted. Without the
   * repository's own key three of them cannot be asked at all, and a report
   * that stays silent about that reads as though they were asked and passed.
   */
  const participantSummary = `\n   participant identity: policy ${report.participantIdentity.policy ?? 'undeclared'}, since ${report.participantIdentity.since ?? 'audit only'}${report.participantIdentity.sessionNameSince === null ? '' : `, session name once since ${report.participantIdentity.sessionNameSince}`}${report.participantIdentity.modelRequiredSince === null ? '' : `, non-empty model since ${report.participantIdentity.modelRequiredSince}`}${report.participantIdentity.projectSince === null ? '' : `, project since ${report.participantIdentity.projectSince}`}; ${report.participantIdentity.entries} entries, ${report.participantIdentity.complete} complete, ${report.participantIdentity.incomplete} incomplete, ${report.participantIdentity.unknown} unknown`;
  const rawRootsNote =
    report.rawArtifactRegistryRootsIgnored === 0
      ? ''
      : `\n   raw artifact registry: ${report.rawArtifactRegistryRootsIgnored} declared root(s) are owned by content validation and grant no backlog exemptions (only exact files+sha256 seal records)`;
  const pairedReminder = formatPairedReposReminder(report.pairedRepos);
  const pairedReposNote = pairedReminder === null ? '' : `\n   ${pairedReminder}`;
  const warningsSummary =
    report.warnings.length === 0
      ? ''
      : `\n   warnings: ${report.warnings.length} — ${report.warnings
          .map(
            (warning) =>
              `${warning.file}:${warning.line} ${warning.reason} (${warning.token})`,
          )
          .join(', ')}`;
  const identity =
    participantSummary +
    (report.repositoryKeyDeclared
      ? ''
      : '\n   identity.repositoryId: not declared, so nothing was asked about a requester or an implementation repository naming this one');
  const categories =
    '\n   category and priority: present values checked against their vocabularies in inbox, planned, in-progress and icebox; done excluded';
  const applied =
    report.appliedRequirements.length === 0
      ? '\n   required fields: none declared, so no task was checked for one'
      : `\n   required from: ${report.appliedRequirements
          .map(
            (requirement) =>
              `${requirement.field} since ${requirement.since} by ${requirement.basis}${requirement.reason === undefined ? '' : ` (${requirement.reason})`}`,
          )
          .join(', ')}`;
  if (report.findings.length === 0) {
    return `✅ backlog contract ${devkitVersion()}: ${report.tasks.size} tasks, every reference names a file${expandedRoots}${categories}${applied}${identity}${rawRootsNote}${pairedReposNote}${warningsSummary}${outside}${converted}${acceptedHistory}${prose}${unexamined}${unsettleable}${report.checkerOrigin}`;
  }
  /* One hint under every finding it answers: a hundred tasks to rewrite read as a list of tasks. */
  const lines = report.findings.map((finding, index) => {
    const line = `  ${finding.repairable ? '~' : '✗'} ${finding.file}:${finding.line} ${finding.reason}`;
    return report.findings[index + 1]?.hint === finding.hint
      ? line
      : `${line}\n      ${finding.hint}`;
  });
  /*
   * Three counts, because they answer three different questions and a single
   * "N findings, M repairable" hides the third. A finding the tool cannot
   * repair by construction — a reference whose target exists nowhere — will
   * still be there after every `--write`, and in a report that shows only what
   * shrinks it becomes indistinguishable from nothing. One consumer had
   * nineteen of them and no number that would ever move.
   */
  const repairable = report.findings.filter((finding) => finding.repairable).length;
  const dead = report.findings.filter((finding) =>
    finding.reason.endsWith('-and-dead'),
  ).length;
  const decisions = report.findings.length - repairable - dead;
  const kinds = [...Map.groupBy(report.findings, ({ reason }) => reason)]
    .map(([reason, found]) => ({
      count: found.length,
      said: `${found.length} ${reason}${found.every((one) => one.repairable) ? ' (--write repairs)' : ''}`,
    }))
    .sort((left, right) => right.count - left.count);
  return [
    `❌ backlog contract ${devkitVersion()}: ${report.findings.length} findings — ` +
      `${repairable} repaired by --write, ${dead} beyond repair (the target exists nowhere), ` +
      `${decisions} needing a decision${expandedRoots}${categories}${applied}${identity}${rawRootsNote}${pairedReposNote}${warningsSummary}${outside}${converted}${acceptedHistory}${prose}${unexamined}${unsettleable}${report.checkerOrigin}`,
    ...lines,
    `${report.findings.length} findings by kind: ${kinds.map(({ said }) => said).join(', ')}`,
  ].join('\n');
}
