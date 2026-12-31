import { readNodeReleases } from '../../release/src/release-history/read.ts';
import {
  publicationStateOf,
  type ReleaseHistoryReader,
  resolveReleaseRequirementsInHistory,
} from './release-history-requirements.ts';
import type { ReleaseRequirement } from './release-requirements.ts';
import { answerOf, type PublishedAnswer, type TaskAnswer } from './task-answer.ts';
import type { FoundTask } from './task-find.ts';
import type { ReleaseRequirementResolution } from './task-result-resolver.ts';

const askedFor = (requirement: ReleaseRequirement): string =>
  'requires' in requirement
    ? requirement.requires === 'work-item'
      ? 'a version that carries this task'
      : 'a version that carries its result'
    : requirement.version;

const publishedAnswer = (one: ReleaseRequirementResolution): PublishedAnswer => {
  const { task, project, registry, package: name } = one.requirement;
  return {
    task,
    project,
    registry,
    package: name,
    asked: askedFor(one.requirement),
    state: publicationStateOf(one),
    version: one.status === 'satisfied' ? one.publication.version : null,
    why:
      one.status === 'satisfied'
        ? null
        : one.status === 'waiting'
          ? one.reason
          : (one.cause ?? one.reason),
  };
};

/** The tasks that name what they need published, each with the answer of the release history. */
export async function tasksWithPublications(
  tasks: readonly FoundTask[],
  /** The releases this machine knows, its own and those it took from others. */
  read: ReleaseHistoryReader = (question) => readNodeReleases(question),
): Promise<TaskAnswer[]> {
  const naming = tasks.filter(({ card }) => card.releaseRequirements.length > 0);
  if (naming.length === 0) return [];
  const { results } = await resolveReleaseRequirementsInHistory({
    requirements: naming.flatMap(({ card }) => card.releaseRequirements),
    read,
  });
  const left = [...results];
  return naming.map(({ card, absolute }) => ({
    ...answerOf(card, absolute),
    published: left.splice(0, card.releaseRequirements.length).map(publishedAnswer),
  }));
}
