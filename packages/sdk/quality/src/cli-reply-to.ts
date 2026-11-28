import { frontmatterHeader } from '../../src/frontmatter.ts';
import {
  handoffReferenceOf,
  participantsOf,
  replyTarget,
} from './backlog-contract-journal.ts';
import { type CliCommand, refuse, resolvePath } from './cli-context.ts';

/**
 * `reply-to <task file>`: who the result of a handed-over task goes to, answered from the task.
 *
 * It ships here rather than living as a script in each repository for the reason every
 * default in this package ships: a routing decision reimplemented per project is two
 * projects eventually disagreeing about who to answer, and the way that failure appears is
 * a finished result arriving at the wrong session. The refusals are the point as much as
 * the answer — a handover naming a title has no place to reply to, and the address another
 * entry happens to carry is printed and not chosen.
 */
export const runReplyTo: CliCommand = async (context) => {
  const file = context.paths[0];
  if (!file || context.paths.length > 1) {
    return refuse(context, 'Usage: devkit-quality reply-to <task file>', 2);
  }
  const source = await Bun.file(resolvePath(context, file)).text();
  const header = frontmatterHeader(source);
  if (header === null) {
    return refuse(
      context,
      `${file}: the task has no frontmatter, so it names nobody to answer`,
      2,
    );
  }
  const target = replyTarget(participantsOf(header), handoffReferenceOf(header));
  if (target.status === 'refused') {
    context.err(`reply refused: ${target.reason}`);
    if (target.candidate !== undefined)
      context.err(
        `the ${target.candidate.role} entry does carry ${target.candidate.address}; it is printed and not used, because choosing it is a decision and not a derivation`,
      );
    return 2;
  }
  context.out(
    target.status === 'native-handoff'
      ? JSON.stringify(target)
      : `${target.address}\t${target.role}`,
  );
  return 0;
};
