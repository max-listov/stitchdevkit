import { MAX_COMMAND_TIMEOUT_MS } from '../../../src/command.ts';
import {
  isValidGithubRepositorySlug,
  type TrustedNpmSourceOverride,
  TrustedNpmSourceOverrideSchema,
} from '../npm/contracts.ts';
import { NpmPackageNameSchema, type TrustedNpmPackageSubject } from '../npm/index.ts';
import type { PublicationConductorIdentity } from '../publication/conductor.ts';
import type { ReleaseContext } from './commands.ts';

/**
 * What a library declares to be released by DevKit's publication primitive.
 *
 * A library release is one candidate commit, proved by what the library names, tagged with one or
 * more tags — each tag carrying one or more npm packages with their own versions and archives —
 * pushed together, and published through GitHub and npm in the order the library declares. The
 * declaration is data and a few project stages; the stages every library shares are the
 * primitive's, and each runs as its own process through the library's stage entry.
 */

/** A package one tag publishes, named as `stitchdevkit/release/npm` names a package it publishes. */
export interface LibraryPackage {
  readonly name: TrustedNpmPackageSubject['name'];
  /**
   * The manifest whose `version` is this package's, relative to the checkout, when the package
   * has a version of its own; without one the package is at the release's version.
   */
  readonly manifest?: string;
  /** The archive's file name; npm's packed name (`<scope>-<name>-<version>.tgz`) when absent. */
  readonly archive?: (version: string) => string;
  /**
   * Optional npm provenance source override for a package whose version may be reused from an
   * earlier release tag under a shared tag. Accepts either a static `TrustedNpmSourceOverride` or
   * a resolver returning an override (or `null`/`undefined` to verify against the current tag and
   * commit).
   */
  readonly source?:
    | TrustedNpmSourceOverride
    | ((input: {
        readonly context: ReleaseContext;
        readonly repository: string;
        readonly tag: string;
        readonly sha: string;
        readonly workflow: string;
        readonly package: ResolvedLibraryPackage;
        readonly archivePath: string;
        readonly sha256: string;
      }) =>
        | Promise<TrustedNpmSourceOverride | null | undefined>
        | TrustedNpmSourceOverride
        | null
        | undefined);
}

/** One tag of a release and the packages it publishes. */
export interface LibraryTag {
  /** The tag is this prefix and the version of its first package (`v1.2.3`). */
  readonly prefix: string;
  readonly packages: readonly [LibraryPackage, ...LibraryPackage[]];
  /** Whether its public GitHub Release becomes the repository's latest. */
  readonly latest: boolean;
}

/** A node's receipt for the tree as it stands: `fresh` proves it, anything else names why not. */
export type ReceiptReading = (
  root: string,
) => Promise<{ status: string; reason?: string }>;

/**
 * A check the node runs on the exact tree and remembers in a receipt. Its stage runs `command`
 * unless the receipt already proves the tree; the commit and the tag ask the receipt again.
 */
export interface NodeReceiptProof {
  readonly kind: 'node-receipt';
  readonly stage: string;
  readonly command: readonly [string, ...string[]];
  readonly receipt: ReceiptReading;
}

/**
 * A workflow run on the exact candidate commit. `start` names the stage that dispatches it on the
 * candidate branch, before the node's own proofs; without it the push of the candidate branch is
 * what starts the run. `settle` names the stage that waits for it, after the node's proofs.
 */
export interface WorkflowRunProof {
  readonly kind: 'workflow-run';
  /** The workflow file under `.github/workflows/`. */
  readonly workflow: string;
  readonly start?: string;
  readonly settle: string;
  /**
   * Required GitHub Actions trigger event for this proof (`'push'` by default when `start` is
   * omitted because the candidate branch push triggers the run; unrestricted unless set when
   * `start` dispatches the workflow).
   */
  readonly event?: string;
  /**
   * Maximum total watch duration across attempts for this proof's run in milliseconds (defaults
   * to 90 minutes).
   */
  readonly watchTimeoutMs?: number;
  /**
   * Wait up to this duration in milliseconds after a failed attempt 1 (`failure`, `timed_out`,
   * or `startup_failure`) for an automatic rerun on the same run id (`run_attempt > 1`) before
   * refusing the proof.
   */
  readonly retryWaitMs?: number;
}

export type LibraryProof = NodeReceiptProof | WorkflowRunProof;

/** The node signs the assets with a private key only it holds. */
export interface NodeKeySigner {
  readonly kind: 'node-key';
  readonly keyId: string;
  /** The private key file, asked when the assets are built. */
  readonly privateKey: () => Promise<string>;
}

/** A workflow signs the assets with a secret of the forge; the node only verifies them. */
export interface WorkflowSecretSigner {
  readonly kind: 'workflow-secret';
  readonly keyId: string;
  /** The name of the forge secret that holds the key. */
  readonly secret: string;
}

/** Nothing is signed: the npm provenance is the only proof of origin. */
export interface NoSigner {
  readonly kind: 'none';
}

export type LibrarySigner = NodeKeySigner | WorkflowSecretSigner | NoSigner;

/** A directory of downloaded assets checked under the pinned key; throws when they do not verify. */
export type VerifyAssets = (directory: string) => Promise<void>;

/** A stage of the library's own, run in its stage process. */
export type LibraryProjectRun = (
  context: ReleaseContext,
  input: { repository: string },
) => Promise<void>;

interface NodeBuilt {
  readonly builtOn: 'node';
  /** The name of the stage that builds the assets, after the push. */
  readonly stage: string;
  /** Where the assets of a tag are, relative to the checkout. */
  readonly directory: (tag: string) => string;
  /** The notes of a tag's GitHub Release. */
  readonly notes: (input: {
    root: string;
    version: string;
    tag: string;
    directory: string;
  }) => Promise<string>;
  /** The stage that builds and, with a key, signs the assets of every tag. */
  readonly build: (
    context: ReleaseContext,
    input: { repository: string; signer: NodeKeySigner | NoSigner },
  ) => Promise<void>;
}

/** The node builds the assets and signs them with its key; they are checked under the pinned key. */
export interface NodeSignedAssets extends NodeBuilt {
  readonly signer: NodeKeySigner;
  readonly verify: VerifyAssets;
}

/** The node builds the assets and signs nothing. */
export interface NodeUnsignedAssets extends NodeBuilt {
  readonly signer: NoSigner;
  readonly verify?: never;
}

/**
 * Where a package archive is found to compare with what npm serves: among the GitHub Release
 * assets of its tag, or in an artifact of a workflow run on the tagged commit — the run that
 * published it, or the run of `workflow` when another one built it.
 */
export type LibraryArchiveSource =
  | { readonly kind: 'release-asset' }
  | {
      readonly kind: 'workflow-artifact';
      readonly name: string;
      readonly workflow?: string;
      /**
       * Required GitHub Actions trigger event of the run that built the artifact (defaults to
       * `'push'` for push-triggered candidate/tag workflows and `'workflow_dispatch'` when the
       * npm workflow itself was dispatched).
       */
      readonly event?: string;
    };

interface WorkflowBuilt {
  readonly builtOn: 'workflow';
  readonly archives: LibraryArchiveSource;
}

/** A workflow builds and signs the assets with a forge secret; the node checks them. */
export interface WorkflowSignedAssets extends WorkflowBuilt {
  readonly signer: WorkflowSecretSigner;
  readonly verify: VerifyAssets;
}

/** A workflow builds the assets and signs nothing. */
export interface WorkflowUnsignedAssets extends WorkflowBuilt {
  readonly signer: NoSigner;
  readonly verify?: never;
}

export type LibraryAssets =
  | NodeSignedAssets
  | NodeUnsignedAssets
  | WorkflowSignedAssets
  | WorkflowUnsignedAssets;

/**
 * When the GitHub Release becomes public. `draft-first`: a draft holds the assets and npm
 * publishes; opened by the `publish-release` stage, it becomes public only after `verify`; opened
 * by the workflow, it is public when the run `npm` waits for ends, so `verify` checks a release
 * already public. `npm-first`: the workflow publishes npm and creates the release public, and
 * `verify` follows.
 */
export type LibraryGithubRelease =
  | { readonly order: 'draft-first'; readonly openedBy: 'stage' | 'workflow' }
  | { readonly order: 'npm-first' };

/** What starts npm's publication: a dispatch of the workflow on each tag, or the push of the tag. */
export type LibraryNpmTrigger =
  | {
      readonly kind: 'dispatch';
      readonly workflow: string;
      /** Maximum watch duration for the dispatched workflow run in milliseconds (defaults to 90 minutes). */
      readonly watchTimeoutMs?: number;
      /** The `--field` inputs of the dispatch of a tag. */
      readonly inputs: (input: {
        root: string;
        tag: string;
        directory: string | null;
      }) => Promise<Record<string, string>> | Record<string, string>;
    }
  | {
      readonly kind: 'tag-push';
      readonly workflow: string;
      /** Maximum watch duration for the tag-push workflow run in milliseconds (defaults to 90 minutes). */
      readonly watchTimeoutMs?: number;
    };

/** A stage of the library's own after the release: run in its stage process, or a command. */
export type LibraryAfterStage =
  | {
      readonly name: string;
      readonly optional?: boolean;
      readonly run: LibraryProjectRun;
    }
  | {
      readonly name: string;
      readonly optional?: boolean;
      readonly command: readonly [string, ...string[]];
    };

export interface LibraryReleaseDeclaration {
  /** The publication journal's identity of the run. */
  readonly journal: PublicationConductorIdentity;
  readonly forge: { readonly repository: string };
  /** The script that runs one stage: `bun <stageEntry> <stage> <version> [--message <file>]`. */
  readonly stageEntry: string;
  /** The branch a candidate is pushed to is `<branchPrefix><version>-<sha12>`. */
  readonly candidate?: { readonly branchPrefix: string };
  /** Maximum duration for `git push` commands in `candidate` and `push` stages in milliseconds (defaults to 300 s). */
  readonly pushTimeoutMs?: number;
  readonly tags: readonly [LibraryTag, ...LibraryTag[]];
  readonly tagMessage: (tag: ResolvedLibraryTag) => string;
  /**
   * Optional human-readable GitHub Release title for each tag (for example `StitchDevKit v1.2.3`).
   * Defaults to `tag.name` when omitted. Must be non-empty, single-line and without a duplicated
   * package prefix.
   */
  readonly releaseTitle?: (tag: ResolvedLibraryTag) => string;
  /** What the repository refuses to tag, asked once before new tags are made. */
  readonly tagRefusal?: (input: {
    root: string;
    version: string;
  }) => Promise<string | null>;
  /** Every one of them proves the candidate before it is committed and tagged. */
  readonly proofs: readonly [LibraryProof, ...LibraryProof[]];
  readonly assets: LibraryAssets;
  readonly githubRelease: LibraryGithubRelease;
  readonly npm: LibraryNpmTrigger;
  readonly after: readonly LibraryAfterStage[];
}

/** A package at its version: the subject `stitchdevkit/release/npm` publishes and verifies, before its archive is read. */
export interface ResolvedLibraryPackage
  extends Readonly<Pick<TrustedNpmPackageSubject, 'name' | 'version'>> {
  /** The archive's file name among the tag's assets. */
  readonly archive: string;
  /** Optional per-package npm provenance source override carried from `LibraryPackage.source`. */
  readonly source?: LibraryPackage['source'];
}

export interface ResolvedLibraryTag {
  readonly name: string;
  /** The version of its first package, which the tag is named by. */
  readonly version: string;
  readonly packages: readonly ResolvedLibraryPackage[];
  readonly latest: boolean;
}

/** npm's file name for a packed archive: the scope joins the name with a hyphen. */
export function npmArchiveName(name: string, version: string): string {
  return `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
}

/** The stages the primitive itself runs; a library's own stages take other names. */
export const LIBRARY_STAGE_NAMES: readonly string[] = [
  'candidate',
  'commit',
  'tag',
  'push',
  'github-release',
  'npm',
  'verify',
  'publish-release',
];

/**
 * Why a declaration cannot be released, or `null`. The types already refuse most of it; this is
 * the same answer for a declaration that reaches the primitive without them.
 */
export function libraryDeclarationRefusal(
  declaration: LibraryReleaseDeclaration,
): string | null {
  if (!isValidGithubRepositorySlug(declaration.forge.repository))
    return `library-repository-invalid: forge.repository must be a GitHub owner/repo slug (got ${JSON.stringify(declaration.forge.repository)})`;
  if (declaration.proofs.length === 0)
    return 'library-proof-missing: a library release declares at least one proof of its candidate';
  if (declaration.tags.length === 0)
    return 'library-tag-missing: a library release declares at least one tag';
  if (
    declaration.releaseTitle !== undefined &&
    typeof declaration.releaseTitle !== 'function'
  )
    return 'library-release-title-invalid: releaseTitle must be a function';
  const prefixes = new Set<string>();
  for (const tag of declaration.tags) {
    if (tag.packages.length === 0)
      return `library-package-missing: the tag ${tag.prefix}<version> publishes no package`;
    if (prefixes.has(tag.prefix))
      return `library-tag-repeated: two tags are named ${tag.prefix}<version>`;
    prefixes.add(tag.prefix);
    for (const item of tag.packages) {
      if (!NpmPackageNameSchema.safeParse(item.name).success)
        return `library-package-name-invalid: ${JSON.stringify(item.name)} is not an npm package name`;
      if (item.source !== undefined && typeof item.source !== 'function') {
        const parsedSource = TrustedNpmSourceOverrideSchema.safeParse(item.source);
        if (!parsedSource.success)
          return `library-package-source-invalid: ${item.name} has an invalid provenance source override: ${parsedSource.error.message}`;
        if (
          (parsedSource.data.tag !== undefined && parsedSource.data.sha === undefined) ||
          (parsedSource.data.sha !== undefined &&
            parsedSource.data.tag === undefined &&
            parsedSource.data.workflowRef === undefined)
        )
          return `library-package-source-invalid: ${item.name} provenance source override must pair tag or workflowRef with sha`;
      }
    }
  }
  const latest = declaration.tags.filter((tag) => tag.latest);
  if (latest.length > 1)
    return `library-latest-repeated: ${latest.map((tag) => `${tag.prefix}<version>`).join(', ')} would each become the repository's latest release`;
  const { assets } = declaration;
  /* Read as any signer: a declaration that skipped the types may pair any of them with any build. */
  const signer: LibrarySigner['kind'] = assets.signer.kind;
  if ((signer !== 'none') !== (typeof assets.verify === 'function'))
    return `library-signer-unverified: assets signed by ${signer} are verified under the pinned key, and unsigned assets have nothing to verify`;
  if (assets.builtOn === 'node' && declaration.githubRelease.order === 'npm-first')
    return 'library-order-unsupported: assets the node builds are published as a draft first; a release created public after npm is built by its workflow';
  if (
    (assets.builtOn === 'node' && signer === 'workflow-secret') ||
    (assets.builtOn === 'workflow' && signer === 'node-key')
  )
    return `library-signer-misplaced: assets built by the ${assets.builtOn} are not signed by ${signer}`;
  const invalidTimeout = (field: string, value: number | undefined): string | null =>
    value !== undefined &&
    (!Number.isSafeInteger(value) || value <= 0 || value > MAX_COMMAND_TIMEOUT_MS)
      ? `library-timeout-invalid: ${field} must be an integer between 1 and ${MAX_COMMAND_TIMEOUT_MS} ms (got ${String(value)})`
      : null;
  const pushTimeoutRefusal = invalidTimeout('pushTimeoutMs', declaration.pushTimeoutMs);
  if (pushTimeoutRefusal) return pushTimeoutRefusal;
  const npmTimeoutRefusal = invalidTimeout(
    'npm.watchTimeoutMs',
    declaration.npm.watchTimeoutMs,
  );
  if (npmTimeoutRefusal) return npmTimeoutRefusal;
  for (const proof of declaration.proofs) {
    if (proof.kind !== 'workflow-run') continue;
    const watchRefusal = invalidTimeout(
      `proofs[${proof.settle}].watchTimeoutMs`,
      proof.watchTimeoutMs,
    );
    if (watchRefusal) return watchRefusal;
    const retryRefusal = invalidTimeout(
      `proofs[${proof.settle}].retryWaitMs`,
      proof.retryWaitMs,
    );
    if (retryRefusal) return retryRefusal;
    if (
      proof.event !== undefined &&
      (proof.event.length === 0 || proof.event.trim() !== proof.event)
    )
      return `library-event-invalid: proofs[${proof.settle}].event must be a trimmed non-empty event name`;
  }
  if (
    assets.builtOn === 'workflow' &&
    assets.archives.kind === 'workflow-artifact' &&
    assets.archives.event !== undefined &&
    (assets.archives.event.length === 0 ||
      assets.archives.event.trim() !== assets.archives.event)
  )
    return 'library-event-invalid: assets.archives.event must be a trimmed non-empty event name';
  const own = [
    ...declaration.proofs.flatMap((proof) =>
      proof.kind === 'node-receipt'
        ? [proof.stage]
        : [...(proof.start === undefined ? [] : [proof.start]), proof.settle],
    ),
    ...(assets.builtOn === 'node' ? [assets.stage] : []),
    ...declaration.after.map((stage) => stage.name),
  ];
  const reserved = new Set<string>(LIBRARY_STAGE_NAMES);
  const seen = new Set<string>();
  for (const name of own) {
    if (reserved.has(name))
      return `library-stage-reserved: ${name} is a stage of the primitive; name the library's own stage otherwise`;
    if (seen.has(name)) return `library-stage-repeated: ${name} names two stages`;
    seen.add(name);
  }
  return null;
}
