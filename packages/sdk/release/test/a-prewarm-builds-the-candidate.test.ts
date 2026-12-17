import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import type { PrebuiltCandidate } from '../src/engine/stages/prebuilt-candidate.ts';
import {
  PrewarmMarkerSchema,
  prewarmMarker,
} from '../src/engine/stages/prepare-resume.ts';
import { removeInterruptedCandidates } from '../src/engine/stages/sync.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const runGit = (cwd: string, args: string[]) =>
  runStageCommand({
    command: 'git',
    args,
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });

/*
 * A prewarm installed the dependencies and then left the node idle for the length of the source
 * gates; the builds started only after them. Measured on one consumer: 39 s of prewarm, eight idle
 * minutes, then 85 s of builds and 23 s of hashing on the critical path of every release.
 */

/** The fixture with a build that counts its runs, and its one gate run where `gateRuns` says. */
async function countedFixture(
  gateRuns: 'on-the-node' | 'on-the-source-bench' | 'nowhere',
) {
  const fixture = await createReleaseFixture();
  const builds = path.join(fixture.root, 'build-runs');
  await writeFile(builds, '');
  const gate = fixture.project.componentCommands?.gates['fixture-gate'];
  if (!gate) throw new Error('the fixture declares no gate');
  const project = boundReleaseProject({
    ...fixture.project,
    componentCommands: {
      gates: {
        'fixture-gate': {
          ...gate,
          ...(gateRuns === 'on-the-source-bench' ? { execution: 'source' } : {}),
        },
      },
      builds: {
        'fixture-build': {
          executable: 'bun',
          args: [
            '-e',
            `require('node:fs').appendFileSync(${JSON.stringify(builds)},'built\\n');await import('./scripts/build.ts');`,
          ],
        },
      },
    },
  });
  const plan =
    gateRuns === 'nowhere'
      ? { ...fixture.options.plan, gates: [] }
      : fixture.options.plan;
  const options = (command: 'prewarm' | 'auto') =>
    ReleaseOptionsSchema.parse({ ...fixture.options, project, plan, command });
  const layout = createReleaseLayout(options('auto'));
  return {
    fixture,
    options,
    layout,
    buildRuns: async () =>
      (await readFile(builds, 'utf8')).split('\n').filter(Boolean).length,
    marker: async () =>
      PrewarmMarkerSchema.parse(await Bun.file(prewarmMarker(layout.releaseRoot)).json()),
    attempt: async () =>
      ReleaseAttemptSchema.parse(
        JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
      ),
  };
}

test('a prewarm builds the candidate unsealed, and the release takes the outputs without building again', async () => {
  const f = await countedFixture('nowhere');
  await runRelease(f.options('prewarm'));
  expect(await f.buildRuns()).toBe(1);
  const prewarmBuildMs = (await f.marker()).prebuilt?.durationMs ?? -1;
  expect(prewarmBuildMs).toBeGreaterThanOrEqual(0);
  expect(await pathExists(path.join(f.layout.releaseRoot, 'build-output'))).toBeTrue();
  /* Unsealed: no metadata, so nothing activates it and no other release adopts it. */
  expect(await pathExists(f.layout.metadataPath)).toBeFalse();
  expect(await getActiveReleaseSha(f.layout)).toBeNull();
  const prewarm = (await f.attempt()).stages.find((stage) => stage.id === 'prepare');
  expect(prewarm?.operations.map((operation) => operation.id)).toContain('prewarm-build');

  await runRelease(f.options('auto'));
  expect(await f.buildRuns()).toBe(1);
  expect(await getActiveReleaseSha(f.layout)).toBe(f.fixture.sha);
  const attempt = await f.attempt();
  const prepare = attempt.stages.find((stage) => stage.id === 'prepare');
  const named = prepare?.operations.map((operation) => operation.id) ?? [];
  expect(named).toContain('prebuilt-check');
  expect(named).not.toContain('build-execution');
  /* The receipt's breakdown says the builds ran in the prewarm, and for how long. */
  const prebuilt = attempt.prepareOperations.find(
    (operation) => operation.id === 'prewarm-build',
  );
  expect(prebuilt?.durationMs).toBe(prewarmBuildMs);
}, 120_000);

test('a node that gates the candidate before its builds keeps the builds in the release', async () => {
  const f = await countedFixture('on-the-node');
  await runRelease(f.options('prewarm'));
  expect(await f.buildRuns()).toBe(0);
  expect((await f.marker()).prebuilt).toBeUndefined();
  await runRelease(f.options('auto'));
  expect(await f.buildRuns()).toBe(1);
  expect(await getActiveReleaseSha(f.layout)).toBe(f.fixture.sha);
}, 120_000);

test('a prebuilt candidate whose source gates brought no evidence is discarded and prepared again', async () => {
  const f = await countedFixture('on-the-source-bench');
  await runRelease(f.options('prewarm'));
  expect(await f.buildRuns()).toBe(1);
  /* No transport evidence: every gate of the plan runs on this node, before a build of its own. */
  await runRelease(f.options('auto'));
  expect(await f.buildRuns()).toBe(2);
  expect(await getActiveReleaseSha(f.layout)).toBe(f.fixture.sha);
  const prepare = (await f.attempt()).stages.find((stage) => stage.id === 'prepare');
  const named = prepare?.operations.map((operation) => operation.id) ?? [];
  expect(named).toContain('discard-prebuilt');
  expect(named).toContain('build-execution');
}, 120_000);

const drifts = {
  'a build input': (prebuilt: PrebuiltCandidate): PrebuiltCandidate => ({
    ...prebuilt,
    buildInputFingerprints: { ...prebuilt.buildInputFingerprints, drifted: 'x' },
  }),
  'the build environment': (prebuilt: PrebuiltCandidate): PrebuiltCandidate => ({
    ...prebuilt,
    buildEnvironmentDigest: 'e'.repeat(64),
  }),
  'the serving release': (prebuilt: PrebuiltCandidate): PrebuiltCandidate => ({
    ...prebuilt,
    previousSha: 'c'.repeat(40),
  }),
};

for (const [what, drift] of Object.entries(drifts))
  test(`a prebuilt candidate is discarded and built again when ${what} changed after the prewarm`, async () => {
    const f = await countedFixture('nowhere');
    await runRelease(f.options('prewarm'));
    const marker = await f.marker();
    if (!marker.prebuilt) throw new Error('the prewarm built nothing');
    await writeFile(
      prewarmMarker(f.layout.releaseRoot),
      JSON.stringify({ ...marker, prebuilt: drift(marker.prebuilt) }),
    );
    await runRelease(f.options('auto'));
    expect(await f.buildRuns()).toBe(2);
    expect(await getActiveReleaseSha(f.layout)).toBe(f.fixture.sha);
  }, 120_000);

/*
 * A build in place reads the deployment's environment file through the link in the candidate, and
 * a build such as `next build` writes what it read into its bytes. A prewarm built before an
 * operator changed the file holds the old values, so the release builds again, and says that the
 * file is why.
 */
test('a prebuilt candidate is built again when the environment file changed after the prewarm, and the release names the file', async () => {
  const f = await countedFixture('nowhere');
  await runRelease(f.options('prewarm'));
  const prebuilt = (await f.marker()).prebuilt;
  expect(prebuilt?.environmentFile).toBe(
    createHash('sha256').update('FIXTURE=true\n').digest('hex'),
  );
  await writeFile(f.fixture.environmentFile, 'FIXTURE=changed\n');
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
    lines.push(items.map(String).join(' '));
  });
  try {
    await runRelease(f.options('auto'));
  } finally {
    log.mockRestore();
  }
  expect(await f.buildRuns()).toBe(2);
  expect(await getActiveReleaseSha(f.layout)).toBe(f.fixture.sha);
  expect(lines).toContain(
    `→ re-preparing prewarmed candidate (prebuilt-candidate-unusable: the build environment changed since the prewarm built the candidate: the environment file ${f.fixture.environmentFile} changed; prepare a fresh candidate): ${f.fixture.sha}`,
  );
  expect(lines.join('\n')).not.toContain('FIXTURE=changed');
  expect(
    (await readReleaseMetadata(f.layout)).outputEnvironmentFiles?.['build-output'],
  ).toBe(createHash('sha256').update('FIXTURE=changed\n').digest('hex'));
}, 120_000);

/*
 * A red source gate leaves the candidate its prewarm built. The next release, of any commit,
 * clears interrupted candidates first; a build's untracked files beside the marker refused that
 * clearing, so one red gate would have stopped every release until the directory was removed by
 * hand.
 */
test('a candidate a prewarm built is cleared with the untracked files of its build, and a changed tracked file still refuses', async () => {
  const f = await countedFixture('nowhere');
  await runRelease(f.options('prewarm'));
  const stray = path.join(f.layout.releaseRoot, 'written-by-the-build.json');
  await writeFile(stray, '{}');
  const marker = await f.marker();
  /* Negative control: the same tree without the record of a build is somebody else's doing. */
  await writeFile(
    prewarmMarker(f.layout.releaseRoot),
    JSON.stringify({ ...marker, prebuilt: undefined }),
  );
  await expect(removeInterruptedCandidates(f.options('auto'), f.layout)).rejects.toThrow(
    'Interrupted candidate is not clean',
  );
  await writeFile(prewarmMarker(f.layout.releaseRoot), JSON.stringify(marker));
  await writeFile(path.join(f.layout.releaseRoot, 'package.json'), '{"edited":true}');
  await expect(removeInterruptedCandidates(f.options('auto'), f.layout)).rejects.toThrow(
    'Interrupted candidate is not clean',
  );
  await runGit(f.layout.releaseRoot, ['checkout', '--', 'package.json']);
  expect(await removeInterruptedCandidates(f.options('auto'), f.layout)).toBe(1);
  expect(await pathExists(f.layout.releaseRoot)).toBeFalse();
}, 120_000);
