import type {
  LibraryAfterStage,
  LibraryReleaseDeclaration,
  NodeReceiptProof,
  WorkflowRunProof,
} from './contract.ts';

/**
 * The stages of a library release, in their order, derived from what the library declares.
 *
 * The candidate first; the workflow runs that prove it are started, the node's own proofs run
 * meanwhile, and the runs are waited for after them; then the commit, the tags and the push. The
 * assets the node builds come next, then the GitHub Release and npm in the declared order, and
 * the library's own stages last.
 */
export type LibraryStagePlan =
  | { readonly name: string; readonly kind: 'candidate' | 'commit' | 'tag' | 'push' }
  | {
      readonly name: string;
      readonly kind: 'workflow-start';
      readonly proof: WorkflowRunProof;
    }
  | {
      readonly name: string;
      readonly kind: 'node-receipt';
      readonly proof: NodeReceiptProof;
    }
  | {
      readonly name: string;
      readonly kind: 'workflow-settle';
      readonly proof: WorkflowRunProof;
    }
  | { readonly name: string; readonly kind: 'assets' }
  | {
      readonly name: string;
      readonly kind: 'github-release' | 'npm' | 'verify' | 'publish-release';
    }
  | { readonly name: string; readonly kind: 'after'; readonly stage: LibraryAfterStage };

export function libraryStagePlan(
  declaration: LibraryReleaseDeclaration,
): readonly LibraryStagePlan[] {
  const workflows = declaration.proofs.filter(
    (proof): proof is WorkflowRunProof => proof.kind === 'workflow-run',
  );
  const receipts = declaration.proofs.filter(
    (proof): proof is NodeReceiptProof => proof.kind === 'node-receipt',
  );
  const { assets, githubRelease } = declaration;
  return [
    { name: 'candidate', kind: 'candidate' },
    ...workflows.flatMap((proof): LibraryStagePlan[] =>
      proof.start === undefined
        ? []
        : [{ name: proof.start, kind: 'workflow-start', proof }],
    ),
    ...receipts.map(
      (proof): LibraryStagePlan => ({
        name: proof.stage,
        kind: 'node-receipt',
        proof,
      }),
    ),
    ...workflows.map(
      (proof): LibraryStagePlan => ({
        name: proof.settle,
        kind: 'workflow-settle',
        proof,
      }),
    ),
    { name: 'commit', kind: 'commit' },
    { name: 'tag', kind: 'tag' },
    { name: 'push', kind: 'push' },
    /* Assets the node builds are published as a draft first (`library-order-unsupported`). */
    ...(assets.builtOn === 'node'
      ? ([
          { name: assets.stage, kind: 'assets' },
          { name: 'github-release', kind: 'github-release' },
        ] satisfies LibraryStagePlan[])
      : []),
    { name: 'npm', kind: 'npm' },
    { name: 'verify', kind: 'verify' },
    ...(githubRelease.order === 'draft-first' && githubRelease.openedBy === 'stage'
      ? [{ name: 'publish-release', kind: 'publish-release' } satisfies LibraryStagePlan]
      : []),
    ...declaration.after.map(
      (stage): LibraryStagePlan => ({
        name: stage.name,
        kind: 'after',
        stage,
      }),
    ),
  ];
}

/** One stage of a release as the conductor runs it: the command of its own process. */
export type LibraryReleaseStage = {
  name: string;
  command: readonly [string, ...string[]];
  /** A witness: its failure is reported, and the release still stands. */
  optional?: boolean;
};

const CANDIDATE_PINNED_KINDS = new Set<LibraryStagePlan['kind']>([
  'candidate',
  'workflow-start',
  'workflow-settle',
  'commit',
  'tag',
  'push',
]);

const POST_PUSH_STAGE_KINDS = new Set<LibraryStagePlan['kind']>([
  'assets',
  'github-release',
  'npm',
  'verify',
  'publish-release',
  'after',
]);

/** Whether a planned stage executes after `push` and must verify HEAD matches the release tags. */
export function isPostPushStage(stage: LibraryStagePlan): boolean {
  return POST_PUSH_STAGE_KINDS.has(stage.kind);
}

/**
 * The stages of a release as processes: each the library's stage entry with the stage's name, so
 * a stage that stopped is repeated by hand with exactly the line the release printed; a stage of
 * the library's own that names a command is that command.
 */
export function libraryReleaseStages(
  declaration: LibraryReleaseDeclaration,
  input: { version: string; messageFile?: string; candidateSha?: string },
): LibraryReleaseStage[] {
  return libraryStagePlan(declaration).map((stage) => {
    if (stage.kind === 'after' && 'command' in stage.stage)
      return {
        name: stage.name,
        command: stage.stage.command,
        ...(stage.stage.optional === true ? { optional: true } : {}),
      };
    const command: [string, ...string[]] = [
      'bun',
      declaration.stageEntry,
      stage.name,
      input.version,
      ...(stage.kind === 'candidate' && input.messageFile !== undefined
        ? ['--message', input.messageFile]
        : []),
      ...(input.candidateSha !== undefined && CANDIDATE_PINNED_KINDS.has(stage.kind)
        ? ['--candidate', input.candidateSha]
        : []),
    ];
    return stage.kind === 'after' && stage.stage.optional === true
      ? { name: stage.name, command, optional: true }
      : { name: stage.name, command };
  });
}
