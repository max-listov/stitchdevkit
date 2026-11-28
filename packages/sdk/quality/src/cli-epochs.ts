import {
  type CliCommand,
  describeFailure,
  listOption,
  refuse,
  resolvePath,
} from './cli-context.ts';
import { epochDueLane, epochsLane } from './cli-lanes.ts';

/**
 * `epochs [root]`: the rule check over the epoch journals, or with `--due` the question an
 * alarm asks.
 *
 * Journals are read by a lane loaded on demand, so a failure to read them is printed as a
 * refusal with its reason and exits 2, never as a trace: the reader has to fix a directory
 * or a file, and a trace tells them about this program. `--due` has its own three exit
 * codes (0 not due, 10 due, 2 unreadable); the rule check exits 0 clean, 1 with findings.
 */
export const runEpochs: CliCommand = async (context) => {
  if (context.options.has('--help') || context.paths.includes('--help')) {
    context.out(
      [
        'Usage: devkit-quality epochs [root] [options]',
        '',
        '  --epochs-dir <path>     where the journals live, relative to the root (default: docs/epochs)',
        '  --backlog-roots <a,b>   where finding tasks are resolved (default: docs/backlog)',
        '  --due                   print whether the next slice is due as JSON;',
        '                          exit 0 not due, 10 due, 2 journal unreadable',
        '  --now <iso>             the instant --due compares with (default: the current time)',
      ].join('\n'),
    );
    return 0;
  }
  const root = resolvePath(context, context.paths[0] ?? '.');
  const epochsDirectory = context.options.get('--epochs-dir');
  const failWith = (error: unknown): never => refuse(context, describeFailure(error), 2);
  if (context.options.has('--due')) {
    const requested = context.options.get('--now');
    const now = requested === undefined ? new Date() : new Date(requested);
    if (Number.isNaN(now.getTime())) failWith(new Error('--now takes an ISO instant'));
    const due = await epochDueLane();
    const status = await due
      .inspectEpochDue({ root, now, ...(epochsDirectory ? { epochsDirectory } : {}) })
      .catch(failWith);
    context.out(due.describeEpochDue(status));
    return due.dueExitCode(status);
  }
  const lane = await epochsLane();
  const backlogRoots = listOption(context, '--backlog-roots');
  const report = await lane
    .inspectEpochJournals({
      root,
      ...(epochsDirectory ? { epochsDirectory } : {}),
      ...(backlogRoots?.length ? { backlogRoots } : {}),
    })
    .catch(failWith);
  context.out(lane.describeEpochConformance(report));
  return report.findings.length === 0 ? 0 : 1;
};
