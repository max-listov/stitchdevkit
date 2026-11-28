import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';
import { declaredRequirementsLane } from './cli-lanes.ts';

/**
 * `declared-requirements [root]`: the other half of a green backlog report. A checker that
 * lost its declaration, or a threshold that reaches past every real task, finds nothing —
 * and that green is identical to a clean backlog's. This asks what a finding looks like
 * before believing there are none, and it asks it of the declaration rather than of the
 * backlog, which is why it lives here rather than as a private copy in every consumer.
 *
 * Three outcomes, not two. A requirement this lane cannot exercise is not a requirement
 * that failed, and giving both the same code left a repository declaring a legitimate rule
 * unable to ever pass — which teaches the reader to stop running the lane, not to fix
 * anything.
 */
export const runDeclaredRequirements: CliCommand = async (context) => {
  const { describeDeclaredRequirements, inspectDeclaredRequirements } =
    await declaredRequirementsLane();
  /*
   * One refusal, one consumer experience. The reader refuses a superseded name,
   * an unknown version and a malformed document; without this the same three
   * arrived here as a stack trace with source lines from inside the package,
   * telling the reader about this program instead of about their repository —
   * while the neighbouring lane printed the sentence.
   */
  let report: Awaited<ReturnType<typeof inspectDeclaredRequirements>>;
  try {
    report = await inspectDeclaredRequirements(
      resolvePath(context, context.paths[0] ?? '.'),
    );
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  context.out(describeDeclaredRequirements(report));
  const failed = report.outcomes.some(
    (outcome) => outcome.failure !== null && !outcome.unexamined,
  );
  const unexamined = report.outcomes.some((outcome) => outcome.unexamined);
  return failed ? 1 : unexamined ? 2 : 0;
};
