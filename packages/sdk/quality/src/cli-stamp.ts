import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';
import { appendParticipant } from './document-participants.ts';
import { type StampableField, stampDocument } from './document-stamp.ts';
import { describeStampZone } from './document-stamp-zone.ts';
import { PARTICIPANT_ROLES, parseParticipantArgument } from './participant-identity.ts';
import { RepositoryPolicySchema } from './repository-content-contract.ts';
import { inspectDocumentBody } from './task-body-document.ts';

/**
 * `stamp [--completed] [--created] <document...>` and `stamp --participant <fields> <document>`:
 * write the time fields of documents, reading the clock here.
 *
 * A verb and not a per-repository script: it was a script in three repositories at once,
 * which is the shape this suite refuses. The switches name the fields rather than taking a
 * value, because the one thing a caller must never be able to supply is the number.
 *
 * A task that owes the body form (`rules.taskBodySince`) is read after it is stamped, and
 * a form the backlog check would refuse is named by line and reason on stderr with exit 1.
 * With `--completed` the task is read as the closed record it is about to become.
 */
const PARTICIPANT_POLICIES = RepositoryPolicySchema.options.join('|');
const PARTICIPANT_ROLE_LIST = PARTICIPANT_ROLES.join('|');
const PARTICIPANT_USAGE = `Usage: devkit quality stamp --participant role=implemented,harness=<harness>,model=<runtime-model>,address=<route>[,title=<thread-name, only when the address names no session>][,project=<project-key>][,event=open|slice:<N>|close] [--project <project-key>] [--participant-policy ${PARTICIPANT_POLICIES}] <document>`;
const STAMP_USAGE = [
  'Usage: devkit quality stamp [--completed] [--created] <document...>',
  '       devkit quality stamp --participant <fields> [--project <project-key>] [--participant-policy <policy>] <document>',
  '',
  '  Two separate modes; every timestamp is read from the clock, never supplied.',
  '',
  '  Date mode (one or more documents):',
  '    --created                     also write `created` alongside `updated`',
  '    --completed                   also write `completed` alongside `updated` and validate the document as closed',
  '',
  '  Participant mode (strictly one document; `--created` and `--completed` are ignored):',
  '    --participant <fields>        append one `participants` row (requires exactly one <document>);',
  '                                  accepts unique comma-separated `key=value` pairs (keys trimmed, values preserved)',
  '                                  or a JSON object with string values (preserves commas and punctuation).',
  `                                  Roles: ${PARTICIPANT_ROLE_LIST}.`,
  '                                  AI: role, harness, model (may be "" until participantModelRequiredSince),',
  '                                  and for own-private address (or title before participantSessionNameSince);',
  '                                  optional project, event=open|slice:<N>|close (N >= 1).',
  '                                  public-source/client-source strip address, title, and project.',
  '                                  Human: role, name[, event=open|slice:<N>|close]. Passing `at` is rejected (`participant-field-unknown`).',
  '    --project <project-key>       set `project` on own-private AI rows (valid only with --participant; overrides',
  '                                  caller/document passport default; conflicts with a differing `project=` in --participant)',
  `    --participant-policy <policy> identity policy (${PARTICIPANT_POLICIES}) when the document has no effective`,
  '                                  declared or derived policy (including outside a passport); cannot override an',
  '                                  effective policy (`participant-policy-conflict`); ignored without --participant',
  '',
  '  --help                          print this help and exit 0',
].join('\n');

export const runStamp: CliCommand = async (context) => {
  if (context.options.has('--help') || context.paths.includes('--help')) {
    context.out(STAMP_USAGE);
    return 0;
  }
  if (context.paths.length === 0 || context.options.has('--report')) {
    return refuse(context, STAMP_USAGE, 2);
  }
  /* The owner file is the caller's; a repository that declares its zone needs none. */
  const environment = context.environment ?? null;
  /*
   * The journal row is the one place the header tool could not reach, and the
   * place a hand typed a time two minutes off. Its fields are given here; its
   * `at` never is.
   */
  const participant = context.options.get('--participant');
  const project = context.options.get('--project');
  if (participant === undefined && project !== undefined) {
    return refuse(context, '--project is only valid with --participant', 2);
  }
  if (participant !== undefined) {
    const file = context.paths[0];
    if (context.paths.length !== 1 || file === undefined) {
      return refuse(context, PARTICIPANT_USAGE, 2);
    }
    try {
      const policy = context.options.get('--participant-policy');
      const written = await appendParticipant({
        file: resolvePath(context, file),
        fields: parseParticipantArgument(participant),
        environment,
        callerDirectory: context.cwd,
        ...(project === undefined ? {} : { project }),
        ...(policy === undefined ? {} : { policy: RepositoryPolicySchema.parse(policy) }),
      });
      context.out(
        written.collapsed
          ? `${file}: same session's edit, updated = ${written.at} · ${describeStampZone(written.zone)}`
          : `${file}: participant at ${written.at} · ${describeStampZone(written.zone)}`,
      );
      const findings = await inspectDocumentBody({ file: resolvePath(context, file) });
      for (const finding of findings)
        context.err(`${file}:${finding.line}: ${finding.reason} — ${finding.hint}`);
      context.onStepOutput?.({ stamped: 1, findings: findings.length });
      return findings.length === 0 ? 0 : 1;
    } catch (error) {
      context.err(`${file}: ${describeFailure(error)}`);
      return 1;
    }
  }
  const fields: StampableField[] = ['updated'];
  if (context.options.has('--completed')) fields.push('completed');
  if (context.options.has('--created')) fields.push('created');
  let refused = false;
  let stampedCount = 0;
  let findingsCount = 0;
  for (const file of context.paths) {
    try {
      const stamped = await stampDocument({
        file: resolvePath(context, file),
        fields,
        environment,
      });
      stampedCount += 1;
      context.out(
        `${file}: ${stamped.fields.join(', ')} = ${stamped.stamp} · ${describeStampZone(stamped.zone)}`,
      );
      /*
       * The time is written whatever the body says, because it is true either way. The
       * body is judged after, by the check the repository runs at the end of a pass, so a
       * form the gate would refuse is named here, with its line, while it is being written.
       */
      const findings = await inspectDocumentBody({
        file: resolvePath(context, file),
        closing: context.options.has('--completed'),
      });
      findingsCount += findings.length;
      for (const finding of findings) {
        context.err(`${file}:${finding.line}: ${finding.reason} — ${finding.hint}`);
        refused = true;
      }
    } catch (error) {
      /*
       * Each document is reported on its own line and the rest still run: a
       * refusal on one file is about that file, and stopping the pass would leave
       * the caller guessing which of ten were written.
       */
      context.err(`${file}: ${describeFailure(error)}`);
      refused = true;
    }
  }
  context.onStepOutput?.({ stamped: stampedCount, findings: findingsCount });
  return refused ? 1 : 0;
};
