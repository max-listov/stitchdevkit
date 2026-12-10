import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, statfs, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { ReleaseRetentionMetadataSchema } from '../src/engine/evidence-schema.ts';
import { runPendingReleaseGc, scheduleReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import {
  ProcessActivationEvidenceSchema,
  validateSuccessfulProcessActivation,
} from '../src/process/process-activation.ts';
import { createActivationSetIdentity } from '../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { RuntimeGenerationSchema } from '../src/runtime/generation-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { readReleaseGcStatus } from './fixtures/release-gc-status.ts';
import { createReleaseFixture } from './project-fixture.ts';

const MetadataSchema = ReleaseRetentionMetadataSchema.extend({
  runtimeGenerations: z.record(z.string(), RuntimeGenerationSchema).optional(),
});

async function metadataFor(f: Awaited<ReturnType<typeof fixture>>, sha = f.active) {
  return MetadataSchema.parse(
    JSON.parse(
      await readFile(path.join(f.layout.releasesRoot, sha, '.release.json'), 'utf8'),
    ),
  );
}

const tempRoot = temporaryRoots({ lifetime: 'file' });
let binaryRoot: string;
let binary: string;
beforeAll(async () => {
  binaryRoot = await tempRoot('retained-process-gc-binary-');
  binary = path.join(binaryRoot, 'runner');
  await runStageCommand({
    command: process.execPath,
    args: [
      'build',
      '--compile',
      path.join(import.meta.dir, 'fixtures/retained-process-gc-cli.ts'),
      '--outfile',
      binary,
    ],
    cwd: path.join(import.meta.dir, '..'),
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
}, 120_000);

async function fixture(
  candidateNames = ['fixture-api', 'fixture-worker', 'fixture-sidecar'],
) {
  const f = await createReleaseFixture({ retainedReleases: 2 });
  const first = f.project.processes[0];
  if (!first) throw new Error('Fixture process is missing');
  const historical = boundReleaseProject({
    ...f.project,
    processes: ['fixture-api', 'fixture-worker'].map((name) => ({ ...first, name })),
  });
  const shas = [f.sha];
  for (let i = 1; i < 3; i++) {
    await runStageCommand({
      command: 'git',
      args: ['commit', '--allow-empty', '-m', `generation ${i}`],
      cwd: f.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    shas.push(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
  }
  await runStageCommand({
    command: 'git',
    args: ['push', 'origin', 'main'],
    cwd: f.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['fetch', 'origin', 'main'],
    cwd: f.repositoryRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const obsolete = shas[0];
  const rollback = shas[1];
  const active = shas[2];
  if (!obsolete || !rollback || !active) throw new Error('Fixture generation is missing');
  for (const [index, sha] of shas.entries()) {
    const layout = createReleaseLayout({ ...f.options, sha });
    await mkdir(layout.releasesRoot, { recursive: true });
    await runStageCommand({
      command: 'git',
      args: ['worktree', 'add', '--detach', layout.releaseRoot, sha],
      cwd: f.repositoryRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await writeFile(
      path.join(layout.releaseRoot, 'build-output'),
      new Uint8Array(512 * 1024),
    );
    const context = {
      project: historical,
      sha,
      releaseRoot: layout.releaseRoot,
      stateRoot: layout.stateRoot,
      currentLink: layout.currentLink,
    };
    const generations = Object.fromEntries(
      historical.processes.map((p) => [p.name, createRuntimeGeneration(context, p.name)]),
    );
    const outputs = await hashOutputTrees(layout.releaseRoot, ['build-output'], {
      project: historical,
    });
    const bindings = Object.fromEntries(
      Object.entries(generations).map(([name, generation]) => [
        name,
        { sha, releaseRoot: layout.releaseRoot, outputs, runtimeGeneration: generation },
      ]),
    );
    const evidence = ProcessActivationEvidenceSchema.parse({
      schemaVersion: 2,
      planDigest: 'a'.repeat(64),
      selectedProcesses: Object.keys(generations).sort(),
      actions: Object.fromEntries(
        Object.keys(generations).map((name) => [name, 'reconcile']),
      ),
      bindings,
      activationSet: createActivationSetIdentity({ logicalReleaseSha: sha, bindings }),
      before: {},
      after: Object.fromEntries(
        Object.keys(generations).map((name, i) => [
          name,
          {
            pid: 100 + i,
            restartCount: 0,
            startedAt: 1,
            startTime: {
              status: 'known',
              value: 1,
              domain: 'unix-epoch',
              unit: 'milliseconds',
            },
            status: 'online',
            cwd: layout.releaseRoot,
            executable: path.join(layout.releaseRoot, 'build-output'),
            releaseSha: sha,
            releaseRoot: layout.releaseRoot,
            definitionCanonical: true,
          },
        ]),
      ),
      operations: [],
      activatedAt: `2026-10-01T0${index}:00:00.000Z`,
    });
    await writeFile(
      layout.metadataPath,
      JSON.stringify({
        sha,
        preparedAt: evidence.activatedAt,
        activatedAt: evidence.activatedAt,
        processActivation: evidence,
        processActivationIntent: null,
        runtimeGenerations: generations,
      }),
    );
  }
  const layout = createReleaseLayout({ ...f.options, sha: active });
  await symlink(layout.releaseRoot, layout.currentLink);
  const project = boundReleaseProject({
    ...historical,
    processes: candidateNames.map((name) => ({ ...first, name })),
  });
  const options = { ...f.options, sha: active, project };
  const configuration = path.join(f.root, 'gc-config.json');
  await writeFile(
    configuration,
    JSON.stringify({
      repositoryRoot: f.repositoryRoot,
      runtimeRoot: f.runtimeRoot,
      environmentFile: f.environmentFile,
      processes: project.processes,
    }),
  );
  return { ...f, options, layout, obsolete, rollback, active, configuration, historical };
}

async function nativeGc(f: Awaited<ReturnType<typeof fixture>>) {
  const {
    exitCode: code,
    stdout,
    stderr,
  } = await runProcess([binary, f.configuration, 'gc', '--schedule'], process.cwd(), {
    exact: true,
    environmentWith: { HOME: f.root, XDG_CONFIG_HOME: path.join(f.root, 'config') },
  });
  return { code, stdout, stderr };
}

describe('GC uses the serving generation process inventory', () => {
  for (const names of [
    ['fixture-api', 'fixture-worker', 'fixture-sidecar'],
    ['fixture-api'],
    ['fixture-api', 'fixture-worker'],
  ]) {
    test(`native GC preserves serving and rollback with ${names.length} candidate processes`, async () => {
      const f = await fixture(names);
      const source = await readFile(f.layout.metadataPath, 'utf8');
      const retained = ReleaseRetentionMetadataSchema.parse(JSON.parse(source));
      if (!retained.processActivation) throw new Error('Fixture activation is missing');
      if (names.length !== 2) {
        expect(() =>
          validateSuccessfulProcessActivation({
            processOutputs: Object.fromEntries(
              f.options.project.processes.map((p) => [p.name, [...p.outputs]]),
            ),
            expectedSelectedProcesses:
              retained.processActivation?.selectedProcesses ?? [],
            evidence: ProcessActivationEvidenceSchema.parse(retained.processActivation),
          }),
        ).toThrow();
      }
      const before = await statfs(f.runtimeRoot);
      expect(await nativeGc(f)).toMatchObject({ code: 0, stderr: '' });
      const status = await readReleaseGcStatus(f.options);
      expect(status.latest[0]).toMatchObject({
        status: 'completed',
        outcome: 'completed',
      });
      expect(status.latest[0]?.removedBytes).toBeGreaterThanOrEqual(512 * 1024);
      expect(await pathExists(path.join(f.layout.releasesRoot, f.obsolete))).toBeFalse();
      expect(await pathExists(path.join(f.layout.releasesRoot, f.rollback))).toBeTrue();
      expect(await readFile(f.layout.metadataPath, 'utf8')).toBe(source);
      expect((await statfs(f.runtimeRoot)).bavail * before.bsize).toBeGreaterThan(0);
    }, 120_000);
  }

  test('source GC and the public compiled runner reclaim the same inventory', async () => {
    const f = await fixture();
    await scheduleReleaseGc(f.options);
    await runPendingReleaseGc(f.options);
    expect((await readReleaseGcStatus(f.options)).latest[0]).toMatchObject({
      status: 'completed',
      outcome: 'completed',
    });
    expect(await pathExists(path.join(f.layout.releasesRoot, f.obsolete))).toBeFalse();
    expect(await nativeGc(f)).toMatchObject({ code: 0, stderr: '' });
  }, 120_000);

  test('native GC pins skipped processes to their own historical generation', async () => {
    const f = await fixture();
    const metadata = await metadataFor(f);
    const previous = (await metadataFor(f, f.rollback)).processActivation;
    const evidence = metadata.processActivation;
    const binding = previous?.bindings['fixture-worker'];
    const snapshot = previous?.after['fixture-worker'];
    if (!evidence || !binding || !snapshot)
      throw new Error('Fixture evidence is missing');
    evidence.selectedProcesses = ['fixture-api'];
    evidence.actions['fixture-worker'] = 'skip';
    evidence.bindings['fixture-worker'] = binding;
    evidence.before['fixture-worker'] = snapshot;
    evidence.after['fixture-worker'] = snapshot;
    evidence.activationSet = createActivationSetIdentity({
      logicalReleaseSha: f.active,
      bindings: evidence.bindings,
    });
    await writeFile(f.layout.metadataPath, JSON.stringify(metadata));
    const source = await readFile(f.layout.metadataPath, 'utf8');
    expect(await nativeGc(f)).toMatchObject({ code: 0, stderr: '' });
    expect(await pathExists(path.join(f.layout.releasesRoot, f.obsolete))).toBeFalse();
    expect(await pathExists(path.join(f.layout.releasesRoot, f.rollback))).toBeTrue();
    expect(await readFile(f.layout.metadataPath, 'utf8')).toBe(source);
  }, 120_000);

  const faults = {
    action: 'Process action keys differ',
    binding: 'Process snapshot differs from binding',
    output: 'activation-set bindings differ from process activation bindings',
    'output-key': 'Process binding outputs differ',
    generation: 'Runtime generation digest differs',
    'generation-provenance': 'Runtime generation provenance differs',
    'metadata-sha': 'Retained process activation generation SHA differs',
    'unknown-generation': 'Historical runtime generation inventory is unproven',
    'logical-sha': 'Retained process activation logical SHA differs',
    'inline-declaration': 'Process binding runtime declaration differs',
  };
  for (const [fault, cause] of Object.entries(faults)) {
    test(`native GC refuses contradictory historical ${fault} without removing releases`, async () => {
      const f = await fixture();
      const metadata = await metadataFor(f);
      const evidence = metadata.processActivation;
      const after = evidence?.after['fixture-api'];
      const binding = evidence?.bindings['fixture-api'];
      const generation = metadata.runtimeGenerations?.['fixture-api'];
      if (!evidence || !after || !binding || !generation)
        throw new Error('Fixture evidence is missing');
      if (fault === 'action') evidence.actions.unrecognized = 'reconcile';
      if (fault === 'binding') after.releaseSha = 'f'.repeat(40);
      if (fault === 'output') binding.outputs['build-output'] = 'f'.repeat(64);
      if (fault === 'output-key') {
        binding.outputs = { unknown: 'f'.repeat(64) };
        evidence.activationSet = createActivationSetIdentity({
          logicalReleaseSha: f.active,
          bindings: evidence.bindings,
        });
      }
      if (fault === 'generation') generation.digest = 'f'.repeat(64);
      if (fault === 'generation-provenance') {
        generation.sha = 'f'.repeat(40);
        const { digest: ignored, ...content } = generation;
        generation.digest = canonicalDigest(content);
      }
      if (fault === 'metadata-sha') metadata.sha = 'f'.repeat(40);
      if (fault === 'unknown-generation') delete metadata.runtimeGenerations;
      if (fault === 'logical-sha')
        evidence.activationSet = createActivationSetIdentity({
          logicalReleaseSha: 'f'.repeat(40),
          bindings: evidence.bindings,
        });
      if (fault === 'inline-declaration') {
        const { digest: ignored, ...content } = generation;
        const changed = { ...content, declarationDigest: 'f'.repeat(64) };
        binding.runtimeGeneration = { ...changed, digest: canonicalDigest(changed) };
        evidence.activationSet = createActivationSetIdentity({
          logicalReleaseSha: f.active,
          bindings: evidence.bindings,
        });
      }
      await writeFile(f.layout.metadataPath, JSON.stringify(metadata));
      const result = await nativeGc(f);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(cause);
      for (const sha of [f.obsolete, f.rollback, f.active])
        expect(await pathExists(path.join(f.layout.releasesRoot, sha))).toBeTrue();
    }, 120_000);
  }
});
