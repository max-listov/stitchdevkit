import { inspectBacklogContract } from './backlog-contract.ts';
import { describeBacklogContract } from './backlog-contract-report.ts';
import {
  auditExitCode,
  BACKLOG_USAGE,
  describeShapeChange,
  describeUnsettledRepairs,
  describeWithheldRepairs,
  repairUntilSettled,
  writeBacklogReport,
} from './cli-backlog-report.ts';
import { backlogInvocation } from './cli-backlog-settings.ts';
import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';

/**
 * `backlog [root] [options]`: the backlog contract, as a check or with `--write` as the
 * repairs the check reported.
 *
 * One command, two modes, one body of code behind both. `--write` applies exactly the
 * repairs the check reported, so the two can never come to disagree about what a correct
 * reference looks like — which is what a separate migrator beside a separate gate would
 * eventually do.
 */
export const runBacklog: CliCommand = async (context) => {
  /*
   * Answered before anything is read. `--help` was parsed as a path, so the first thing a
   * newcomer typed produced a red report diagnosing a backlog that was never examined.
   */
  if (context.options.has('--help') || context.paths.includes('--help')) {
    context.out(BACKLOG_USAGE);
    return 0;
  }
  if (context.options.has('--audit-participants') && context.options.has('--write')) {
    return refuse(
      context,
      '--audit-participants is read-only and cannot be combined with --write',
      2,
    );
  }
  const invocation = backlogInvocation(context);
  const { root, settings } = invocation;
  const requestedReport = context.options.get('--report');
  const reportPath =
    requestedReport === undefined ? undefined : resolvePath(context, requestedReport);
  /*
   * A malformed declaration is the repository saying something it cannot mean. Printed as a
   * refusal with the reason, not as a stack trace: the reader has to fix a file, and a trace
   * tells them about this program instead.
   */
  let report: Awaited<ReturnType<typeof inspectBacklogContract>>;
  try {
    report = await inspectBacklogContract({ root, ...settings });
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
  if (context.options.has('--audit-participants')) {
    const audit = `${JSON.stringify({ schema: 'participant-identity-audit/v1', ...report.participantIdentity }, null, 2)}\n`;
    if (reportPath !== undefined) await Bun.write(reportPath, audit);
    context.out(audit.trimEnd());
    return auditExitCode(report.participantIdentity);
  }
  const consequence = describeShapeChange(report);
  if (context.options.has('--write')) {
    const outcome = await repairUntilSettled({
      invocation,
      report,
      announce: (file) => context.out(`  repaired ${file}`),
    });
    const unsettled = describeUnsettledRepairs(outcome);
    if (unsettled) context.out(unsettled);
    const withheld = describeWithheldRepairs(outcome);
    if (withheld) context.out(withheld);
    await writeBacklogReport(reportPath, outcome.report);
    context.out(describeBacklogContract(outcome.report));
    if (consequence) context.out(consequence);
    return outcome.report.findings.length === 0 ? 0 : 1;
  }
  await writeBacklogReport(reportPath, report);
  context.out(describeBacklogContract(report));
  if (report.findings.length > 0) {
    /*
     * The summary already separates what a write fixes from what it never will. Repeating
     * half of it here left a reader with two numbers for one question, and the shorter one
     * arrived last.
     */
    if (consequence) context.err(consequence);
    return 1;
  }
  return 0;
};
