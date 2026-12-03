import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  adoptCandidate,
  checkoutGit,
} from '../packages/sdk/release/src/library/candidate.ts';
import { RELEASE_STAGE_NAMES, type ReleaseStageName } from '../scripts/release/stage.ts';
import { runRelease } from '../scripts/release.ts';
import { git } from './fixtures/git.ts';
import { releaseRepository } from './fixtures/release-stage-world.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * A release that dies is run again from the top with the same command, so the promise has two
 * halves. The run starts every stage again in order whichever stage the first run died in or after;
 * and every stage, started on a world an earlier run already changed, leaves it as it is. The
 * second half is proved stage by stage against the real stage code, and this table is what keeps
 * it whole: a stage added to the release without the test of its second run turns this red.
 */
const SECOND_RUN_PROOF: Record<ReleaseStageName, { file: string; test: string }> = {
  candidate: {
    file: 'release-candidate.test.ts',
    test: 'a release run again is proved against the same commit',
  },
  ci: {
    file: 'release-tree-stages.test.ts',
    test: 'a run of this commit that is green or going is kept, and a red one is started again',
  },
  gates: {
    file: 'release-tree-stages.test.ts',
    test: 'a receipt that still matches the tree counts; a stale one runs the full gate once',
  },
  evidence: {
    file: 'release-tree-stages.test.ts',
    test: 'the release waits for the clean runner and goes on only on green',
  },
  commit: {
    file: 'release-tree-stages.test.ts',
    test: 'the proved candidate is committed and tagged, and a second run passes over both',
  },
  tag: {
    file: 'release-tree-stages.test.ts',
    test: 'a published tag is never moved, and a tag that never left this machine is named as such',
  },
  push: {
    file: 'release-tree-stages.test.ts',
    test: 'the branch and the tag leave together, the candidate branches go, and a second push is a no-op',
  },
  assemble: {
    file: 'release-publication-stages.test.ts',
    test: 'a signed set the forge already holds for this tag is taken back, not rebuilt',
  },
  'github-release': {
    file: 'release-publication-stages.test.ts',
    test: 'a release that holds exactly these bytes is left alone, draft or public',
  },
  npm: {
    file: 'release-publication-stages.test.ts',
    test: 'a version the registry already holds is not published again',
  },
  verify: {
    file: 'release-publication-stages.test.ts',
    test: 'the downloaded assets verify under the pinned key, and npm must serve that archive with the tag’s provenance',
  },
  'publish-release': {
    file: 'release-publication-stages.test.ts',
    test: 'the verified draft is made public once, and a release that is not there is named',
  },
  'node-update': {
    file: 'release-publication-stages.test.ts',
    test: 'the node updates and must then report the released version, self-verified',
  },
};

test('every stage of the release names the test of its second run, and that test exists', async () => {
  expect(Object.keys(SECOND_RUN_PROOF).sort()).toEqual([...RELEASE_STAGE_NAMES].sort());
  const missing: string[] = [];
  for (const [stage, proof] of Object.entries(SECOND_RUN_PROOF)) {
    const source = await readFile(path.join(import.meta.dir, proof.file), 'utf8');
    if (!source.includes(`test('${proof.test}'`)) missing.push(`${stage}: ${proof.file}`);
  }
  expect(missing).toEqual([]);
});

test('a release that died in any stage is run again from the top and reaches the end', async () => {
  const { root, messageFile } = await releaseRepository(
    await tempRoot('release-killed-'),
  );
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.1"}\n');
  const release = async (dies: ReleaseStageName | null) => {
    const ran: string[] = [];
    const outcome = await runRelease({
      version: '1.0.1',
      messageFile,
      root,
      publisher: async () => ({}),
      nodeHold: async () => null,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        const stage = command[1] === 'run' ? 'status' : (command[2] ?? '');
        ran.push(stage);
        if (stage === dies) return 143;
        if (stage === 'commit') await adoptCandidate(checkoutGit(root));
        if (stage === 'tag' && (await git(root, 'tag', '-l', 'v1.0.1')) === '')
          await git(root, 'tag', '-a', 'v1.0.1', '-m', 'StitchDevKit 1.0.1', 'HEAD');
        return 0;
      },
    });
    if ('refusal' in outcome) throw new Error(outcome.refusal);
    return { ran, outcome };
  };
  for (const dies of RELEASE_STAGE_NAMES) {
    /* The node update alone is reported and does not stop a release that is already public. */
    if (dies === 'node-update') continue;
    const first = await release(dies);
    expect(first.outcome).toMatchObject({ state: 'failed', failedStage: dies });
    expect(first.ran.at(-1)).toBe(dies);
    const second = await release(null);
    expect(second.outcome).toMatchObject({ state: 'verified', failedStage: null });
    expect(second.ran).toEqual([...RELEASE_STAGE_NAMES, 'status']);
  }
});
