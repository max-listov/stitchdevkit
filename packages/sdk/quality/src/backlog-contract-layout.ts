import type { BacklogFinding } from './backlog-contract-schema.ts';
import { type BacklogStage, isTaskFileName } from './backlog-reference.ts';

/** The denominator before the numerator, and the identity of a task being one name. */
export function inspectTaskNames(input: {
  backlogRoots: readonly string[];
  tasks: Map<string, BacklogStage[]>;
}): BacklogFinding[] {
  const findings: BacklogFinding[] = [];
  const { backlogRoots, tasks } = input;
  /*
   * A green report over an empty scan is the defect this whole contract exists
   * to refuse, turned on the checker itself: it reads as "the backlog is
   * clean" and means "I found no backlog". A caller whose backlog lives
   * somewhere other than the default root got exactly that — zero tasks, a
   * tick, and two hundred and eighty-five documents nobody looked at. Assert
   * the denominator before anyone trusts the numerator.
   */
  /*
   * A repository that declared no backlog roots has no backlog, and saying so is
   * not the empty scan this guard exists to catch — that one is roots declared
   * and nothing under them.
   */
  if (tasks.size === 0 && backlogRoots.length > 0) {
    findings.push({
      file: backlogRoots.join(', '),
      line: 1,
      token: '',
      reason: 'no-tasks-found',
      hint: `No task was found under ${backlogRoots
        .map((backlogRoot) => `${backlogRoot}/<stage>/`)
        .join(
          ', ',
        )} — name the roots this repository uses rather than reading a tick over an empty scan`,
      repairable: false,
    });
  }
  for (const [name, stages] of tasks) {
    /*
     * The name is the task's identity, and a reference to it is checked against the same grammar:
     * a task named without its date can be found on disk and never referred to, since every
     * `related:` naming it is refused as `malformed-task-name`.
     */
    if (!isTaskFileName(name))
      findings.push({
        file: stages.map((stage) => `${stage}/${name}`).join(', '),
        line: 1,
        token: name,
        reason: 'task-name-undated',
        hint: `A task's name is its creation date and its words (\`YYYY-MM-DD-<words>.md\`), and a reference to this one would be refused as malformed; rename it to the date of its \`created:\``,
        repairable: false,
      });
    if (stages.length > 1) {
      findings.push({
        file: `${name}`,
        line: 1,
        token: name,
        reason: 'one-name-two-stages',
        hint: `The name is the identity, and it is in ${stages.join(' and ')}`,
        repairable: false,
      });
    }
  }
  return findings;
}
