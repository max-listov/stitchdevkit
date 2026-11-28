import type { BacklogContractReport } from './backlog-contract-schema.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { BACKLOG_STAGES } from './backlog-reference.ts';
import { replaceInspectedBacklogFile } from './backlog-repair-file.ts';
import { readPassport } from './passport.ts';
import { backlogSettingsFromPassport } from './passport-content.ts';
import { resolveBacklogRoots } from './repository-layout.ts';
import { DEFAULT_BACKLOG_ROOTS } from './repository-layout-schema.ts';

/**
 * Applying exactly the repairs the inspection reported.
 *
 * Separate from the inspection in file only: it applies what `findings` already
 * carried and invents nothing, which is the whole reason a checker and a
 * migrator are one body of code here. What it adds is the question of where
 * writing is allowed at all — a stage the repository declared unwritable keeps
 * its findings and loses its repairs.
 */

/** Apply exactly the repairs the inspection reported. */
/**
 * How many times repairs are re-applied before the pass gives up.
 *
 * One pass is not a fixed point: a form repair can uncover a finding the old form
 * hid, so the report printed after a single pass says "repaired" over findings
 * that are still there. The bound exists because a repair that keeps producing
 * work is a defect in the repair, and an unbounded loop would hide that rather
 * than name it. Measured on a real backlog of 528 tasks: two passes were enough,
 * three left nothing.
 */
export const MAX_BACKLOG_REPAIR_PASSES = 6;

/**
 * Apply exactly the repairs the inspection reported, in the stages allowed to
 * change.
 *
 * The search is the whole repository and the write is not, because those are
 * different questions. `done/` is immutable in the convention this contract
 * already enforces — it is the same rule that makes a `status` disagreeing
 * with its directory a finding — and one backlog carried three hundred and
 * thirty-three findings inside it against ninety-one outside: a single command
 * would have rewritten nine tenths of a record nobody had agreed to touch.
 *
 * The default therefore writes every stage but `done`, and naming stages
 * overrides it. That is a repository's decision and not this package's: a
 * second reader pointed out that a stage dropped from a reference whose target
 * still exists repairs a path without changing a word, and conserving it keeps
 * a path that resolves nowhere. Both are right about their own backlog, so the
 * choice is theirs to state.
 *
 * Withheld repairs are returned, never silently skipped: the finding stands
 * either way.
 */
export async function repairBacklogContract(input: {
  root: string;
  report: BacklogContractReport;
  backlogRoots?: readonly string[];
  /** Stages whose files may be rewritten. Defaults to every stage but `done`. */
  writeStages?: readonly string[];
}): Promise<{
  written: string[];
  withheld: string[];
  /** The stages the write was allowed to cover. */
  stages: string[];
  /** True when those stages came from the repository's declaration. */
  declared: boolean;
}> {
  /*
   * The declaration is the floor here too. It carries `writeStages` and
   * nothing read it: a repository stated which stages it allows rewriting and
   * had to repeat itself on the command line every time, which is the state a
   * declaration exists to leave.
   */
  const declared = await readPassport(input.root);
  const declaredRoots =
    input.backlogRoots ??
    (declared === null
      ? undefined
      : backlogSettingsFromPassport(declared).backlogRoots) ??
    DEFAULT_BACKLOG_ROOTS;
  const roots = (await resolveBacklogRoots(input.root, declaredRoots)).roots;
  const allowed = new Set(
    input.writeStages ??
      declared?.rules?.writeStages ??
      BACKLOG_STAGES.filter((stage) => stage !== 'done'),
  );
  /*
   * Where the permission came from, so the message about what was withheld can
   * say it. A setting that changes behaviour and cannot be seen is the defect
   * this file spent a day removing from its own report, and a repository that
   * declares its stages and then reads "name the stages with --write-stages"
   * has been told to repeat what it already said.
   */
  const declaredStages =
    input.writeStages === undefined && declared?.rules?.writeStages !== undefined;
  const written: string[] = [];
  const withheld: string[] = [];
  for (const [file, contents] of input.report.repairs) {
    const original = input.report.repairOriginals.get(file);
    if (original === undefined)
      throw new Error(`backlog-repair-original-missing: ${file}`);
    const location = backlogFileLocation(file, roots);
    if (
      location.kind === 'invalid-task' ||
      location.kind === 'invalid-outbox' ||
      (location.kind === 'task' && !allowed.has(location.stage))
    ) {
      withheld.push(file);
      continue;
    }
    await replaceInspectedBacklogFile({ root: input.root, file, original, contents });
    written.push(file);
  }
  return {
    written: written.sort(),
    withheld: withheld.sort(),
    stages: [...allowed].sort(),
    declared: declaredStages,
  };
}
