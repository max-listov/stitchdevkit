import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { defineReleaseProject, repositoryHalf } from '../src/contract/project.ts';
import { runLocalReleaseCheck } from '../src/runner/local-check.ts';
import { runRepositoryGate } from '../src/runner/runner-gate.ts';
import {
  carrySourceGateProof,
  describeSourceGateProofLookup,
  findSourceGateProof,
  recordSourceGateProof,
} from '../src/transports/source-gate-proof.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

/** Run a release with its operator lines kept, so a test can read what it said about its gates. */
async function released<T>(
  action: () => Promise<T>,
): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  const error = spyOn(console, 'error').mockImplementation(() => {});
  try {
    return { value: await action(), lines };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

describe('a direct release counts the green source-gate run of its tree', () => {
  test('the second release of the same tree runs no source gate, and its evidence names the run it counted', async () => {
    const fixture = await createLoopbackDeployFixture({ sourceGate: true });
    const runs = path.join(fixture.runtimeRoot, 'operator-source-gate-runs');
    const release = (invocationId: string, sha: string, activeSha: string | null) =>
      released(() =>
        executeDeployTransport({
          config: fixture.config,
          sha,
          invocationId,
          activeSha,
          plan: loopbackReleasePlan,
          mode: 'direct',
          startedAt: new Date(),
          orchestration: [],
          executables: fixture.executables,
        }),
      );
    const firstInvocation = randomUUID();
    const first = await release(firstInvocation, fixture.sha, null);
    expect(first.value.status).toBe('succeeded');
    expect(await readFile(runs, 'utf8')).toBe('ran\n');

    /* A commit with the same tree: a reworded or rebased commit, released again. */
    await git(
      fixture.projectRoot,
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'user.name=fixture',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'same tree, another commit',
    );
    const second = await release(
      randomUUID(),
      await git(fixture.projectRoot, 'rev-parse', 'HEAD'),
      fixture.sha,
    );
    expect(second.value.status).toBe('succeeded');
    /* The gate wrote one line per run: the second release ran none, on either machine. */
    expect(await readFile(runs, 'utf8')).toBe('ran\n');
    expect(second.lines.find((line) => line.startsWith('→ source gates:'))).toStartWith(
      `→ source gates: counted the green run direct-${firstInvocation}`,
    );
    expect(first.lines.some((line) => line.startsWith('→ source gates: run ('))).toBe(
      true,
    );
    const evidence = JSON.parse(
      await readFile(path.join(fixture.artifactRoot, 'gate-evidence.json'), 'utf8'),
    );
    expect(evidence.provenance.reusedFrom.runId).toBe(`direct-${firstInvocation}`);
    expect(evidence.gates).toEqual(['service-gate']);
  }, 300_000);
});

/** A repository with one commit and a project whose one source gate is declared as given. */
async function bench(gate: { args?: string[]; reads?: ['network' | 'version'] } = {}) {
  const root = await tempRoot('source-gate-proof-');
  const repository = path.join(root, 'repository');
  await git(root, 'init', '--quiet', '-b', 'main', repository);
  await writeFile(path.join(repository, 'a.txt'), 'a\n');
  await git(repository, 'add', 'a.txt');
  await commit(repository, 'a');
  const sha = await git(repository, 'rev-parse', 'HEAD');
  const fixture = await createLoopbackDeployFixture({ sourceGate: true });
  /* The repository half: what a declaration states and the source gates read. */
  const project = defineReleaseProject({
    ...repositoryHalf(fixture.config.project),
    componentCommands: {
      builds: fixture.config.project.componentCommands?.builds ?? {},
      gates: {
        'service-gate': {
          executable: 'bun',
          args: gate.args ?? ['-e', ''],
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
          ...(gate.reads ? { reads: gate.reads } : {}),
        },
      },
    },
  });
  return { root, repository, sha, project, stateRoot: path.join(root, 'state') };
}

const ambient = { HOME: '/home/operator', NODE_ENV: 'production' };

describe('a recorded green run stands for a release only when its whole key matches', () => {
  test('a matching record is counted, and a variable that names the invocation is not part of the key', async () => {
    const b = await bench();
    await recordSourceGateProof({
      ...b,
      repositoryRoot: b.repository,
      gates: ['service-gate'],
      fromScratch: true,
      runId: 'release-check-1',
      ambient: {
        ...ambient,
        npm_lifecycle_event: 'release:check',
        npm_command: 'run-script',
        STITCHKIT_STEPS: '/tmp/steps.ndjson',
        DEVKIT_NODE_RUN: '1',
      },
    });
    const found = await findSourceGateProof({
      ...b,
      repositoryRoot: b.repository,
      plan: loopbackReleasePlan,
      ambient: { ...ambient, npm_lifecycle_event: 'deploy' },
    });
    expect(found.status).toBe('reused');
  });

  test('each part of the key that differs is a miss that names it', async () => {
    const b = await bench();
    const record = (input: { fromScratch?: boolean; gates?: string[] } = {}) =>
      recordSourceGateProof({
        ...b,
        repositoryRoot: b.repository,
        gates: input.gates ?? ['service-gate'],
        fromScratch: input.fromScratch ?? true,
        runId: 'release-check-1',
        ambient,
      });
    const find = (
      input: {
        project?: typeof b.project;
        env?: Record<string, string>;
        sha?: string;
      } = {},
      plan = loopbackReleasePlan,
    ) =>
      findSourceGateProof({
        stateRoot: b.stateRoot,
        project: input.project ?? b.project,
        repositoryRoot: b.repository,
        sha: input.sha ?? b.sha,
        plan,
        ambient: input.env ?? ambient,
      });
    const reason = async (lookup: ReturnType<typeof find>) => {
      const found = await lookup;
      return found.status === 'miss' ? found.reason : 'reused';
    };

    await record();
    const file = path.join(
      b.stateRoot,
      'source-gate-proofs',
      `${await git(b.repository, 'rev-parse', `${b.sha}^{tree}`)}.json`,
    );
    const rewrite = async (change: (proof: Record<string, unknown>) => void) => {
      const proof = JSON.parse(await readFile(file, 'utf8'));
      change(proof);
      const { proofDigest: _old, ...content } = proof;
      await writeFile(
        file,
        JSON.stringify({ ...content, proofDigest: canonicalDigest(content) }),
      );
    };
    expect(await reason(find())).toBe('reused');

    /* The same tree under another commit is the same proof; a changed file is another tree. */
    await git(
      b.repository,
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'user.name=fixture',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'same tree',
    );
    expect(
      await reason(find({ sha: await git(b.repository, 'rev-parse', 'HEAD') })),
    ).toBe('reused');
    await writeFile(path.join(b.repository, 'a.txt'), 'b\n');
    await git(b.repository, 'add', 'a.txt');
    await commit(b.repository, 'b');
    expect(
      await reason(find({ sha: await git(b.repository, 'rev-parse', 'HEAD') })),
    ).toStartWith('no green run of the source gates is recorded for tree');

    const changedGate = defineReleaseProject({
      ...b.project,
      componentCommands: {
        builds: b.project.componentCommands?.builds ?? {},
        gates: {
          'service-gate': {
            executable: 'bun',
            args: ['-e', "console.log('changed')"],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
      },
    });
    expect(await reason(find({ project: changedGate }))).toBe(
      'the gate declaration changed since the recorded run',
    );

    expect(
      await reason(find({ env: { ...ambient, NODE_ENV: 'test', EXTRA: '1' } })),
    ).toBe("the environment differs from the recorded run's in EXTRA, NODE_ENV");

    await rewrite((proof) => {
      proof.suite = 'suite-0.0.1';
    });
    expect(await reason(find())).toMatch(
      /^the recorded run used DevKit suite-0\.0\.1, this release suite-/,
    );
    await record();
    await rewrite((proof) => {
      proof.toolIdentity = { runtime: 'bun', version: '0.0.1', runtimeProbe: null };
    });
    expect(await reason(find())).toMatch(
      /^the recorded run used bun 0\.0\.1, this release bun /,
    );

    await record({ fromScratch: false });
    expect(await reason(find())).toBe(
      'a full plan is proven from scratch, and the recorded run restored gate caches',
    );
    expect(await reason(find({}, { ...loopbackReleasePlan, kind: 'selective' }))).toBe(
      'reused',
    );

    await record({ gates: ['other-gate'] });
    expect(await reason(find())).toBe('the recorded run did not run service-gate');

    await record();
    const tampered = JSON.parse(await readFile(file, 'utf8'));
    tampered.gates = ['service-gate', 'unrun-gate'];
    await writeFile(file, JSON.stringify(tampered));
    expect(await reason(find())).toMatch(
      /cannot be read: its digest is not the digest of what it says$/,
    );
    await writeFile(file, '{ not json');
    expect(await reason(find())).toMatch(
      /^the record of tree [0-9a-f]{12} cannot be read: /,
    );
  });

  test('a gate that reads the network is never recorded and never counted', async () => {
    const b = await bench({ reads: ['network'] });
    expect(
      await recordSourceGateProof({
        ...b,
        repositoryRoot: b.repository,
        gates: ['service-gate'],
        fromScratch: true,
        runId: 'release-check-1',
        ambient,
      }),
    ).toBe('network');
    const found = await findSourceGateProof({
      ...b,
      repositoryRoot: b.repository,
      plan: loopbackReleasePlan,
      ambient,
    });
    expect(found).toEqual({
      status: 'miss',
      reason: 'service-gate reads the network, so no earlier run stands for it',
    });
  });
});

describe('a green run stands for the commit that only writes the version into its tree', () => {
  /** A repository whose second commit is the first with a version, and what a release finds for it. */
  async function named(gate: { reads?: ['version'] } = {}) {
    const b = await bench(gate);
    const next = async (text: string) => {
      await writeFile(path.join(b.repository, 'a.txt'), text);
      await git(b.repository, 'add', 'a.txt');
      await commit(b.repository, text);
      return await git(b.repository, 'rev-parse', 'HEAD');
    };
    const version = await next('version 2\n');
    const common = { stateRoot: b.stateRoot, repositoryRoot: b.repository };
    return {
      next,
      version,
      record: () =>
        recordSourceGateProof({
          ...common,
          project: b.project,
          sha: b.sha,
          gates: ['service-gate'],
          fromScratch: true,
          runId: 'release-check-1',
          ambient,
        }),
      carry: () =>
        carrySourceGateProof({
          ...common,
          source: b.sha,
          named: version,
          version: '2026.12.26.1',
        }),
      find: async (sha: string) =>
        describeSourceGateProofLookup(
          await findSourceGateProof({
            ...common,
            project: b.project,
            sha,
            plan: loopbackReleasePlan,
            ambient,
          }),
        ),
    };
  }

  test('it is counted and the line says so; one more commit is another tree', async () => {
    const { record, carry, find, version, next } = await named();
    await record();
    expect(await find(version)).toStartWith(
      '→ source gates: run (no green run of the source gates is recorded for tree',
    );
    await carry();
    expect(await find(version)).toMatch(
      /^→ source gates: counted the green run release-check-1 recorded \S+ on this tree before version 2026\.12\.26\.1 was written; not run again$/,
    );
    expect(await find(await next('version 2 and more\n'))).toContain(
      'no green run of the source gates is recorded',
    );
  });

  test('without a green run of the source nothing is carried', async () => {
    const { carry, find, version } = await named();
    await carry();
    expect(await find(version)).toContain('no green run of the source gates is recorded');
  });

  test('a gate that reads the version runs on the commit that has it', async () => {
    const { record, carry, find, version } = await named({ reads: ['version'] });
    await record();
    await carry();
    expect(await find(version)).toBe(
      '→ source gates: run (service-gate reads the version, and the recorded run is from before 2026.12.26.1 was written)',
    );
  });
});

describe('`release:check` proves the source gates where a release counts them', () => {
  test('a check of a clean tree records its source-gate run and the release of that tree counts it; a dirty tree records nothing', async () => {
    const fixture = await createLoopbackDeployFixture({ sourceGate: true });
    const runs = path.join(fixture.runtimeRoot, 'operator-source-gate-runs');
    const proofs = path.join(fixture.operatorStateRoot, 'source-gate-proofs');
    const check = () =>
      released(() =>
        runLocalReleaseCheck({
          project: repositoryHalf(fixture.config.project),
          projectRoot: fixture.projectRoot,
          localStateRoot: fixture.operatorStateRoot,
        }),
      );

    await writeFile(path.join(fixture.projectRoot, 'untracked.txt'), 'dirty\n');
    const dirty = await check();
    expect(dirty.lines).toContain(
      "→ source gates: run in the check's candidate; nothing is recorded for a release, because the tree is dirty (tracked=0 untracked=1)",
    );
    expect(
      await Array.fromAsync(new Bun.Glob('*.json').scan({ cwd: proofs })).catch(() => []),
    ).toEqual([]);
    await rm(path.join(fixture.projectRoot, 'untracked.txt'));

    await check();
    expect(await readFile(runs, 'utf8')).toBe('ran\nran\n');
    const release = await released(() =>
      executeDeployTransport({
        config: fixture.config,
        sha: fixture.sha,
        invocationId: randomUUID(),
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'direct',
        startedAt: new Date(),
        orchestration: [],
        executables: fixture.executables,
      }),
    );
    expect(release.value.status).toBe('succeeded');
    expect(await readFile(runs, 'utf8')).toBe('ran\nran\n');
    expect(release.lines.find((line) => line.startsWith('→ source gates:'))).toStartWith(
      '→ source gates: counted the green run release-check-',
    );
  }, 300_000);

  test('`devkit release gate` on a clean tree records its source-gate run and deploy counts it; a dirty tree records nothing', async () => {
    const fixture = await createLoopbackDeployFixture({ sourceGate: true });
    const runs = path.join(fixture.runtimeRoot, 'operator-source-gate-runs');
    const proofs = path.join(fixture.operatorStateRoot, 'source-gate-proofs');
    const gate = () =>
      released(() =>
        runRepositoryGate({
          project: repositoryHalf(fixture.config.project),
          projectRoot: fixture.projectRoot,
          args: ['gate', '--local'],
          capabilities: {
            operatorStateRoot: fixture.operatorStateRoot,
          },
        }),
      );

    await writeFile(path.join(fixture.projectRoot, 'untracked.txt'), 'dirty\n');
    const dirty = await gate();
    expect(dirty.lines).toContain(
      '→ source gates: run in the working tree; nothing is recorded for a release, because the tree is dirty (tracked=0 untracked=1)',
    );
    expect(
      await Array.fromAsync(new Bun.Glob('*.json').scan({ cwd: proofs })).catch(() => []),
    ).toEqual([]);
    await rm(path.join(fixture.projectRoot, 'untracked.txt'));

    const clean = await gate();
    expect(clean.lines).toContain(
      '→ source gates: run on the release bench, so a release of this tree counts them',
    );
    expect(await readFile(runs, 'utf8')).toBe('ran\nran\n');

    const release = await released(() =>
      executeDeployTransport({
        config: fixture.config,
        sha: fixture.sha,
        invocationId: randomUUID(),
        activeSha: null,
        plan: loopbackReleasePlan,
        mode: 'direct',
        startedAt: new Date(),
        orchestration: [],
        executables: fixture.executables,
      }),
    );
    expect(release.value.status).toBe('succeeded');
    expect(await readFile(runs, 'utf8')).toBe('ran\nran\n');
    expect(release.lines.find((line) => line.startsWith('→ source gates:'))).toStartWith(
      '→ source gates: counted the green run release-gate-',
    );
  }, 300_000);
});
