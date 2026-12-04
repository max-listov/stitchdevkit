import {
  type LibraryReleaseDeclaration,
  type LibraryStageSeams,
  type ReceiptReading,
  type ReleaseContext,
  type ReleaseGit,
  runLibraryStage,
} from 'stitchdevkit/release/library';
import { DEVKIT_ASSETS, DEVKIT_LIBRARY } from '../../scripts/release/devkit.ts';

/**
 * DevKit's release stages as a test calls them: each is the publication primitive running the
 * stage from DevKit's declaration — the same call `scripts/release/stage.ts` makes — with what the
 * test names in place of the world: the forge repository, the node's gate receipt, the tag's
 * message and refusal, the check under the pinned key, and the seams of the stage.
 */
function devkit(input: {
  repository?: string;
  freshness?: ReceiptReading;
  tag?: { message: string; refusal: (() => Promise<string | null>) | undefined };
  verify?: (directory: string) => Promise<void>;
}): LibraryReleaseDeclaration {
  const { tagRefusal, ...declared } = DEVKIT_LIBRARY;
  const { freshness, tag, verify } = input;
  const [first, ...rest] = DEVKIT_LIBRARY.proofs.map((proof) =>
    freshness !== undefined && proof.kind === 'node-receipt'
      ? { ...proof, receipt: freshness }
      : proof,
  );
  if (first === undefined) throw new Error('DevKit declares its proofs');
  const refusal = tag === undefined ? tagRefusal : tag.refusal;
  return {
    ...declared,
    forge: { repository: input.repository ?? DEVKIT_LIBRARY.forge.repository },
    proofs: [first, ...rest],
    ...(tag === undefined ? {} : { tagMessage: () => tag.message }),
    ...(refusal === undefined ? {} : { tagRefusal: refusal }),
    ...(verify === undefined ? {} : { assets: { ...DEVKIT_ASSETS, verify } }),
  };
}

type Seams = Omit<LibraryStageSeams, 'messageFile'>;
const seamsOf = <T extends Seams>(input: T): Seams => {
  const {
    candidateSha,
    git,
    watch,
    sleep,
    retryPollMs,
    verifyOrigin,
    publish,
    published,
    registryFetch,
    now,
    npmVisibilityTimeoutMs,
    npmVisibilityPollIntervalMs,
    verifyNpm,
  } = input;
  return {
    ...(candidateSha === undefined ? {} : { candidateSha }),
    ...(git === undefined ? {} : { git }),
    ...(watch === undefined ? {} : { watch }),
    ...(sleep === undefined ? {} : { sleep }),
    ...(retryPollMs === undefined ? {} : { retryPollMs }),
    ...(verifyOrigin === undefined ? {} : { verifyOrigin }),
    ...(publish === undefined ? {} : { publish }),
    ...(published === undefined ? {} : { published }),
    ...(registryFetch === undefined ? {} : { registryFetch }),
    ...(now === undefined ? {} : { now }),
    ...(npmVisibilityTimeoutMs === undefined ? {} : { npmVisibilityTimeoutMs }),
    ...(npmVisibilityPollIntervalMs === undefined ? {} : { npmVisibilityPollIntervalMs }),
    ...(verifyNpm === undefined ? {} : { verifyNpm }),
  };
};

export const candidateStage = (
  context: ReleaseContext,
  input: {
    messageFile: string | undefined;
    candidateSha?: string;
    git?: ReleaseGit;
    verifyOrigin?: LibraryStageSeams['verifyOrigin'];
  },
) =>
  runLibraryStage(DEVKIT_LIBRARY, context, 'candidate', {
    verifyOrigin: async () => {},
    ...seamsOf(input),
    ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
  });

export const ciStage = (
  context: ReleaseContext,
  input: { repository: string; candidateSha?: string; git?: ReleaseGit },
) => runLibraryStage(devkit(input), context, 'ci', seamsOf(input));

export const gatesStage = (context: ReleaseContext, freshness?: ReceiptReading) =>
  runLibraryStage(devkit(freshness === undefined ? {} : { freshness }), context, 'gates');

export const evidenceStage = (
  context: ReleaseContext,
  input: Seams & { repository: string },
) => runLibraryStage(devkit(input), context, 'evidence', seamsOf(input));

export const commitStage = (
  context: ReleaseContext,
  input: Seams & { freshness?: ReceiptReading } = {},
) => runLibraryStage(devkit(input), context, 'commit', seamsOf(input));

export const tagStage = (
  context: ReleaseContext,
  input: Seams & {
    repository: string;
    message: string;
    refusal?: () => Promise<string | null>;
    freshness?: ReceiptReading;
  },
) =>
  runLibraryStage(
    devkit({
      repository: input.repository,
      tag: { message: input.message, refusal: input.refusal },
      ...(input.freshness === undefined ? {} : { freshness: input.freshness }),
    }),
    context,
    'tag',
    seamsOf(input),
  );

export const pushStage = (context: ReleaseContext, input: Seams = {}) =>
  runLibraryStage(DEVKIT_LIBRARY, context, 'push', {
    verifyOrigin: async () => {},
    ...seamsOf(input),
  });

export const githubReleaseStage = (
  context: ReleaseContext,
  input: { repository: string },
) => runLibraryStage(devkit(input), context, 'github-release');

export const npmStage = (
  context: ReleaseContext,
  input: Seams & { repository: string },
) => runLibraryStage(devkit(input), context, 'npm', seamsOf(input));

export const verifyStage = (
  context: ReleaseContext,
  input: Seams & { repository: string; verify?: (directory: string) => Promise<void> },
) => runLibraryStage(devkit(input), context, 'verify', seamsOf(input));

export const publishReleaseStage = (
  context: ReleaseContext,
  input: { repository: string },
) => runLibraryStage(devkit(input), context, 'publish-release');
