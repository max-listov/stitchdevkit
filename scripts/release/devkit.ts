import type {
  LibraryReleaseDeclaration,
  NodeReceiptProof,
  NodeSignedAssets,
  ReceiptReading,
  WorkflowRunProof,
} from 'stitchdevkit/release/library';
import { inspectGateFreshness } from '../../packages/sdk/src/gate-freshness.ts';
import { RELEASE_KEY_ID } from '../../packages/sdk/src/product-entry.ts';
import { GATE_SELECTION_ENVIRONMENT, releaseComparison } from '../gate-selection.ts';
import { PUBLIC_RELEASE_REPOSITORY } from '../publication-guard.ts';
import { releaseDisciplineRefusal } from '../release-discipline.ts';
import {
  assembleStage,
  NPM_WORKFLOW,
  nodeUpdateStage,
  PACKAGE_NAME,
  RELEASE_ASSETS_DIRECTORY,
  releaseNotes,
  verifyUnderPinnedKey,
} from './publication-stages.ts';
import { requireReleasePublisherProfile } from './publisher.ts';

/**
 * DevKit released by its own publication primitive (`stitchdevkit/release/library`).
 *
 * A candidate is proved twice and both halves are required: the node's full gate proves the exact
 * tree with the checks that cannot leave this machine, and a workflow run on a clean runner proves
 * the exact commit where the node cannot — a checkout with nothing else on the disk, the archive
 * as a consumer gets it. The run starts before the gate and is waited for after it, so asking for
 * both costs a release no time over the gate. The signed assets are built and signed here, a draft
 * GitHub Release holds them, npm publishes the signed archive from the tag, and the release is
 * made public last; then this node takes the version it published.
 */
const CI_WORKFLOW = 'ci.yml';

/**
 * A patch owes a selective gate and a minor version a whole one. A working run selects from the last
 * whole green run whatever the version, so the release asks the receipt for what the version owes:
 * a selective receipt proves a patch, and only a whole one proves a new minor version (or a tree
 * with no release to compare with).
 */
export async function receiptOwedByRelease(
  root: string,
  environment: Readonly<Record<string, string | undefined>>,
) {
  const release = await releaseComparison(root);
  const requireFull = 'refusal' in release || release.newMinor;
  return await inspectGateFreshness({ root, requireFull, environment });
}

const receiptOfTree: ReceiptReading = (root) => receiptOwedByRelease(root, Bun.env);

const CLEAN_RUNNER: WorkflowRunProof = {
  kind: 'workflow-run',
  workflow: CI_WORKFLOW,
  start: 'ci',
  settle: 'evidence',
};

const NODE_GATE: NodeReceiptProof = {
  kind: 'node-receipt',
  stage: 'gates',
  /* The release's own gate counts from its tag, so a new minor version runs every test. */
  command: ['env', `${GATE_SELECTION_ENVIRONMENT}=release`, 'bun', 'run', 'gates'],
  receipt: receiptOfTree,
};

/** The node builds and signs the assets under DevKit's key; they are checked under the pinned one. */
export const DEVKIT_ASSETS: NodeSignedAssets = {
  builtOn: 'node',
  stage: 'assemble',
  signer: {
    kind: 'node-key',
    keyId: RELEASE_KEY_ID,
    privateKey: async () => (await requireReleasePublisherProfile()).signingKey,
  },
  build: async (context, { repository, signer }) => {
    if (signer.kind !== 'node-key')
      throw new Error(
        'release-signer-missing: DevKit signs its assets with the node key',
      );
    await assembleStage(context, {
      repository,
      profile: async () => ({ signingKey: await signer.privateKey() }),
    });
  },
  directory: () => RELEASE_ASSETS_DIRECTORY,
  notes: ({ root, version, tag, directory }) =>
    releaseNotes({
      root,
      version,
      tag,
      repository: PUBLIC_RELEASE_REPOSITORY,
      assetsDirectory: directory,
    }),
  verify: verifyUnderPinnedKey,
};

export const DEVKIT_LIBRARY: LibraryReleaseDeclaration = {
  journal: { projectId: 'stitchdevkit', registry: 'npm', packageName: PACKAGE_NAME },
  forge: { repository: PUBLIC_RELEASE_REPOSITORY },
  stageEntry: 'scripts/release/stage.ts',
  tags: [{ prefix: 'v', packages: [{ name: PACKAGE_NAME }], latest: true }],
  tagMessage: (tag) => `StitchDevKit ${tag.version}`,
  releaseTitle: ({ version }) => `StitchDevKit v${version}`,
  tagRefusal: ({ root, version }) => releaseDisciplineRefusal(root, version),
  proofs: [CLEAN_RUNNER, NODE_GATE],
  assets: DEVKIT_ASSETS,
  githubRelease: { order: 'draft-first', openedBy: 'stage' },
  npm: { kind: 'dispatch', workflow: NPM_WORKFLOW, inputs: ({ tag }) => ({ tag }) },
  after: [
    /* The version is published and public by now; a node that cannot take it is reported. */
    { name: 'node-update', optional: true, run: (context) => nodeUpdateStage(context) },
    { name: 'status', command: ['bun', 'run', 'status'] },
  ],
};
