import type { ReleaseUnit } from '../release/unit-contract.ts';
import {
  canCarryVersionNotes,
  changelogSectionOf,
  nextVersionNotes,
  releaseNotesMissing,
  returnVersionNotesToUnreleased,
  type SupersededDeploymentState,
  type SupersededVersion,
} from './product-changelog.ts';
import type { SupersededVersionState } from './product-superseded-projection.ts';
import { runProductVersionGit } from './product-version-git.ts';

/**
 * The release the deployment being released serves, as the planner read it: `known: false` when
 * the transport does not read the deployment (a hosted run), `sha: null` when it serves nothing.
 * Naming uses it for refusal wording and to gate automatic carry-forward of proven-unserved notes.
 */
export type NamingServing = { known: true; sha: string | null } | { known: false };

export type InspectSupersededVersion = (target: {
  unitId: string;
  version: string;
  sha: string;
}) => Promise<SupersededVersionState>;

/** How the served commit relates to `commit`, by git ancestry in this repository. */
async function servingRelation(
  root: string,
  commit: string,
  serving: NamingServing | undefined,
): Promise<SupersededVersion['serving']> {
  if (!serving?.known) return { relation: 'unknown' };
  if (serving.sha === null) return { relation: 'none' };
  const ancestry = await runProductVersionGit(root, [
    'merge-base',
    '--is-ancestor',
    commit,
    serving.sha,
  ]);
  if (ancestry.code === 0) return { relation: 'contains', sha: serving.sha };
  if (ancestry.code === 1) return { relation: 'lacks', sha: serving.sha };
  return { relation: 'unknown' };
}

/** Whether `## <version>` in `priorNotes` still matches what the tagged commit wrote. */
async function sectionUnchangedSinceTag(
  root: string,
  tagged: string,
  changelogFile: string,
  priorNotes: string,
  version: string,
): Promise<boolean> {
  const prior = changelogSectionOf(priorNotes, version)?.notes;
  if (prior === undefined) return false;
  const taggedResult = await runProductVersionGit(
    root,
    ['show', `${tagged}:${changelogFile}`],
    { trim: false },
  );
  if (taggedResult.code !== 0) return false;
  const taggedSection = changelogSectionOf(taggedResult.out, version)?.notes;
  return taggedSection !== undefined && prior === taggedSection;
}

/**
 * Computes the next changelog text before any write or gate admission. When a changed delivery
 * supersedes a calendar version the target deployment does not contain, inspects the target once
 * and carries the superseded section's notes forward only if the deployment proves that version
 * attempted deployment and never served.
 */
export async function resolveNextVersionNotes(input: {
  root: string;
  unit: ReleaseUnit;
  version: string;
  tag: string;
  tagged: string;
  next: string;
  priorNotes: string;
  sameDelivery: boolean;
  invocationComponents?: readonly string[];
  serving?: NamingServing;
  inspectSuperseded?: InspectSupersededVersion;
}): Promise<{ notes: string; carriedNotesFrom?: string }> {
  const components = input.invocationComponents
    ? { components: input.invocationComponents }
    : {};
  const directNotes = nextVersionNotes(input.priorNotes, input.next, {
    ...components,
    notesRequired: !input.sameDelivery,
  });
  const canInspectCarry =
    !input.sameDelivery &&
    input.inspectSuperseded !== undefined &&
    canCarryVersionNotes(input.priorNotes, input.version);

  if (directNotes !== null) {
    if (!canInspectCarry || !input.inspectSuperseded) return { notes: directNotes };
    const serving = await servingRelation(input.root, input.tagged, input.serving);
    if (serving.relation !== 'lacks' && serving.relation !== 'none')
      return { notes: directNotes };
    const unchanged = await sectionUnchangedSinceTag(
      input.root,
      input.tagged,
      input.unit.changelog,
      input.priorNotes,
      input.version,
    );
    if (!unchanged) return { notes: directNotes };
    const state = await input.inspectSuperseded({
      unitId: input.unit.id,
      version: input.version,
      sha: input.tagged,
    });
    if (state.status !== 'failed-unserved') return { notes: directNotes };
    const returned = returnVersionNotesToUnreleased(input.priorNotes, input.version);
    if (returned === null) return { notes: directNotes };
    const carried = nextVersionNotes(returned, input.next, {
      ...components,
      notesRequired: true,
    });
    if (carried !== null) return { notes: carried, carriedNotesFrom: input.version };
    return { notes: directNotes };
  }

  const serving = await servingRelation(input.root, input.tagged, input.serving);
  let deploymentState: SupersededDeploymentState | undefined;
  if (
    canInspectCarry &&
    input.inspectSuperseded &&
    (serving.relation === 'lacks' || serving.relation === 'none')
  ) {
    const state = await input.inspectSuperseded({
      unitId: input.unit.id,
      version: input.version,
      sha: input.tagged,
    });
    if (state.status === 'failed-unserved') {
      const returned = returnVersionNotesToUnreleased(input.priorNotes, input.version);
      if (returned !== null) {
        const carried = nextVersionNotes(returned, input.next, {
          ...components,
          notesRequired: true,
        });
        if (carried !== null) return { notes: carried, carriedNotesFrom: input.version };
      }
    } else {
      deploymentState = state.status;
    }
  }
  throw releaseNotesMissing({
    next: input.next,
    changelogFile: input.unit.changelog,
    changelog: input.priorNotes,
    ...components,
    superseded: {
      version: input.version,
      tag: input.tag,
      sha: input.tagged,
      serving,
      ...(deploymentState ? { deploymentState } : {}),
    },
    by: 'naming',
  });
}
