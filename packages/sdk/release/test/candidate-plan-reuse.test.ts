import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { RehearsalReceiptSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { activationIsSettled, candidateIsBound } from '../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  assertCandidateCoversPlan,
  assertCandidateIsReplaceable,
  assertRetainedCandidateBoundary,
  builtOutputsOf,
  CandidateBoundaryDrift,
  CandidatePlanMismatch,
} from '../src/engine/stages/prepare-candidate.ts';
import { foreignStatusLines } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { DEPLOY_OPTIONS, deployUsage } from '../src/transports/deploy-usage.ts';
import { parseDeployRequest } from '../src/transports/schemas.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

function plan(overrides: Record<string, unknown> = {}) {
  return ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'selective',
    reason: 'fixture',
    changedPaths: ['packages/backend/src/index.ts'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['backend'],
    gates: [],
    deferrableGates: [],
    builds: ['backend'],
    outputs: ['backend-output', 'frontend-output'],
    reusedOutputs: ['frontend-output'],
    processes: ['backend', 'frontend'],
    processOutputs: {
      backend: ['backend-output'],
      frontend: ['frontend-output'],
    },
    probes: [],
    databaseImpact: false,
    targetBindingStrategy: 'disruptive',
    ...overrides,
  });
}

/**
 * A candidate is usable for a plan only if it contains what the plan needs it
 * to have *built*.
 *
 * Reuse was keyed on the SHA alone. A candidate sealed for a selective plan
 * holds the previous release's bytes for every role that plan skipped, and a
 * `--force-full` retry of the same commit requires those roles to come up from
 * their own build — so the retry was handed bytes carrying the previous
 * release's identity. Measured: with Next's `deploymentId` baked into the
 * artifact, `BUILD_ID` matched the previous release byte for byte, the
 * generation check waited for a target that could never appear, and the handoff
 * restored the previous generation. Every retry repeated it, and the only way
 * out was deleting the candidate directory on the production host by hand.
 */
describe('a candidate is judged against the plan it is being reused for', () => {
  test('a reused output is not something the candidate built', () => {
    expect(builtOutputsOf(plan())).toEqual(['backend-output']);
  });

  test('a full plan requires every output from the candidate itself', () => {
    expect(
      builtOutputsOf(
        plan({ kind: 'full', reusedOutputs: [], builds: ['backend', 'frontend'] }),
      ),
    ).toEqual(['backend-output', 'frontend-output']);
  });

  /* The exact shape that cost a production release. */
  test('a candidate sealed for a selective plan is refused for the full retry', () => {
    const sealed = builtOutputsOf(plan());

    expect(() =>
      assertCandidateCoversPlan(
        sealed,
        plan({ kind: 'full', reusedOutputs: [], builds: ['backend', 'frontend'] }),
      ),
    ).toThrow('candidate-sealed-for-a-narrower-plan: frontend-output');
  });

  test('the same plan reuses its own candidate', () => {
    expect(() => assertCandidateCoversPlan(builtOutputsOf(plan()), plan())).not.toThrow();
  });

  /* Only one direction: more than enough is enough. */
  test('a candidate that built more than the plan needs is usable', () => {
    expect(() =>
      assertCandidateCoversPlan(['backend-output', 'frontend-output'], plan()),
    ).not.toThrow();
  });

  /**
   * A candidate prepared by an older engine records nothing, and empty must
   * read as "covers nothing" rather than as "covers everything" — otherwise the
   * first release after the upgrade trusts bytes whose provenance the record
   * cannot state.
   */
  test('a candidate that recorded nothing covers nothing', () => {
    expect(() => assertCandidateCoversPlan([], plan())).toThrow(
      'candidate-sealed-for-a-narrower-plan: backend-output',
    );
    /* Except where the plan needs nothing built, which is honestly satisfied. */
    expect(() =>
      assertCandidateCoversPlan([], plan({ outputs: ['frontend-output'], builds: [] })),
    ).not.toThrow();
  });

  test('a release with no plan builds everything and asks nothing of a candidate', () => {
    expect(builtOutputsOf(null)).toEqual([]);
    expect(() => assertCandidateCoversPlan([], null)).not.toThrow();
  });
});

/**
 * A candidate that cannot serve this plan is replaced by the engine, not by an
 * operator with `rm -rf` on a production host.
 *
 * That was the only way out of the state, and it had a second trap: removing
 * the release directory leaves the worktree registration behind, so the next
 * attempt failed at `git worktree add` with exit 128 until somebody ran
 * `git worktree prune`.
 */
describe('the way out of a bad candidate is inside the engine', () => {
  const mismatch = new CandidatePlanMismatch(['frontend-output']);

  test('an unbound candidate is replaced rather than refused', () => {
    expect(() => assertCandidateIsReplaceable(mismatch, { bound: false })).not.toThrow();
  });

  /* Nothing may rebuild under a release that is active or process-bound. */
  test('a bound candidate is refused, and the refusal names the plan mismatch', () => {
    expect(() => assertCandidateIsReplaceable(mismatch, { bound: true })).toThrow(
      'Candidate was sealed for a narrower plan',
    );
  });

  /**
   * The other cause reaching the same branch keeps its own sentence: reporting
   * a changed build input for a plan mismatch sent a reader looking for an
   * input that had not changed.
   */
  test('a changed build input is reported as a changed build input', () => {
    expect(() =>
      assertCandidateIsReplaceable(new Error('fingerprint moved'), { bound: true }),
    ).toThrow('External build inputs changed');
  });

  test('the refusal carries the cause it was built from', () => {
    const refusal = ((): unknown => {
      try {
        assertCandidateIsReplaceable(mismatch, { bound: true });
        return null;
      } catch (error) {
        return error;
      }
    })();

    expect(refusal).toBeInstanceOf(Error);
    expect(refusal instanceof Error ? refusal.cause : null).toBe(mismatch);
  });
});

/*
 * A failed activation stamps `activatedAt` on a generation the rollback has
 * already left behind. Reading that stamp as a live binding deadlocked a
 * production host: the candidate could not be replaced because it looked bound,
 * and it could not stop looking bound without a release that would have had to
 * replace it. Four gigabytes sat through three attempts and the only way out
 * was `rm -rf` on the release root, which no message names.
 */
describe('what is standing on a candidate now', () => {
  const stamped = { activatedAt: '2026-09-01T10:00:00Z', processActivation: null };
  /* Presence is the whole question, so presence is all the fixtures carry. */
  const settled = { processActivation: {}, processActivationIntent: null };
  const intent = {};

  test('a candidate the fleet has moved off is replaceable', () => {
    expect(
      candidateIsBound({
        sha: 'a'.repeat(40),
        activeSha: 'b'.repeat(40),
        metadata: stamped,
        activeActivationSettled: true,
      }),
    ).toBe(false);
  });

  test('the generation that is serving is never replaceable', () => {
    expect(
      candidateIsBound({
        sha: 'a'.repeat(40),
        activeSha: 'a'.repeat(40),
        metadata: stamped,
        activeActivationSettled: true,
      }),
    ).toBe(true);
  });

  /*
   * The conservative answer is kept for every state that cannot be read,
   * because the failure this guards against is removing a release that is
   * still serving. Proof of supersession is positive or it is absent.
   */
  test('an unreadable current link leaves the candidate bound', () => {
    expect(
      candidateIsBound({
        sha: 'a'.repeat(40),
        activeSha: null,
        metadata: stamped,
        activeActivationSettled: false,
      }),
    ).toBe(true);
  });

  test('a serving generation still mid-activation leaves the candidate bound', () => {
    expect(
      candidateIsBound({
        sha: 'a'.repeat(40),
        activeSha: 'b'.repeat(40),
        metadata: stamped,
        activeActivationSettled: false,
      }),
    ).toBe(true);
  });

  test('a candidate that never activated was never bound', () => {
    expect(
      candidateIsBound({
        sha: 'a'.repeat(40),
        activeSha: 'b'.repeat(40),
        metadata: { activatedAt: null, processActivation: null },
        activeActivationSettled: false,
      }),
    ).toBe(false);
  });

  test('settled means activated with nothing outstanding', () => {
    expect(activationIsSettled(settled)).toBe(true);
    expect(activationIsSettled({ ...settled, processActivationIntent: intent })).toBe(
      false,
    );
    expect(activationIsSettled({ ...settled, processActivation: null })).toBe(false);
    expect(activationIsSettled(null)).toBe(false);
  });
});

/*
 * The option list lived in a chain of `else if`, so an operator asking what
 * exists had to read the chain branch by branch — `--help` threw
 * `Unknown deploy option`, and only after a prepare had reinstalled
 * dependencies. One declaration is the list and the help text; this holds it to
 * the branches so the two cannot drift apart.
 */
describe('the options deploy accepts', () => {
  /*
   * One value per kind of argument an option takes. The parser's own validation decides
   * whether the value is legal, so an option that takes a kind this table does not know
   * fails here by name instead of passing unexercised.
   */
  const SAMPLE_VALUE: Record<string, string> = {
    '<uuid>': '10000000-0000-4000-8000-000000000001',
    '<file>': '/evidence/input.json',
    '<sha>': 'a'.repeat(40),
    '<old-sha>:<new-sha>': `${'a'.repeat(40)}:${'b'.repeat(40)}`,
    '<name>': 'backend',
    '<scope>': 'catalog',
    '<address>': '/retired/',
    '<spec>': 'human:operator',
  };

  /*
   * Some options are legal only beside another (gate evidence accompanies only a dispatched
   * deploy), so a refusal is acceptable here; what is not is the parser not knowing the flag.
   */
  const refusalOf = (argv: string[]): string => {
    try {
      parseDeployRequest(argv);
      return '';
    } catch (error) {
      return String(error);
    }
  };

  test('every declared option is one the parser knows', () => {
    for (const option of DEPLOY_OPTIONS) {
      const value = option.takes === undefined ? undefined : SAMPLE_VALUE[option.takes];
      if (option.takes !== undefined && value === undefined)
        throw new Error(`${option.flag} takes ${option.takes}, which has no sample here`);
      expect(
        refusalOf([option.flag, ...(value === undefined ? [] : [value])]),
        option.flag,
      ).not.toContain('Unknown deploy option');
    }
    /* The control: a flag nobody declared is the one refused as unknown. */
    expect(refusalOf(['--not-declared'])).toContain('Unknown deploy option');
    /* The denominator: the declaration must actually be the long list. */
    expect(DEPLOY_OPTIONS.length).toBeGreaterThan(10);
  });

  /*
   * The other direction cannot be run: an option the parser knows and the declaration lacks
   * is exactly the one no input names. So the branches are read, which is a scan of the
   * parser's source and is held to its own positive and negative controls.
   */
  const recognisedFlags = (parser: string): string[] =>
    [...parser.matchAll(/argument === '(--[a-z-]+)'/g)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    );

  test('the parser recognises no option the declaration lacks', async () => {
    const source = await Bun.file(
      path.join(import.meta.dir, '../src/transports/schemas.ts'),
    ).text();
    const recognised = recognisedFlags(
      source.slice(source.indexOf('export function parseDeployRequest(')),
    );
    expect([...new Set(recognised)].sort()).toEqual(
      DEPLOY_OPTIONS.map((option) => option.flag).sort(),
    );
  });

  test('the scan reads branches, and a flag that is only mentioned is not one', () => {
    expect(
      recognisedFlags("if (argument === '--json') {} else if (argument === '--x-y') {}"),
    ).toEqual(['--json', '--x-y']);
    expect(recognisedFlags("throw new Error('--json requires a file');")).toEqual([]);
  });

  test('the usage text names every option and what it does', () => {
    const usage = deployUsage();
    for (const option of DEPLOY_OPTIONS) {
      expect(usage).toContain(option.flag);
      expect(usage).toContain(option.does);
    }
  });

  test('an unknown option is refused with the list, not only with the rejection', () => {
    expect(() => parseDeployRequest(['--nonesuch'])).toThrow('Unknown deploy option');
    expect(() => parseDeployRequest(['--nonesuch'])).toThrow('--force-full');
  });
});

/*
 * The drift was compared in a stage whose only remaining move was to stop: a
 * re-run read the same candidate, recomputed the same preflight and halted on
 * the same line, which is why the refusal had to name a filesystem operation to
 * be true. None of the three facts needs the candidate — host requirements come
 * from the project's environment file, the transition plan from the database —
 * so they are compared where the candidate can still be discarded and rebuilt.
 */
describe('a runtime boundary that moved under a retained candidate', () => {
  test('drift is a replaceable cause, not a terminal one', () => {
    const drift = new CandidateBoundaryDrift('migrationFingerprint');
    expect(() => assertCandidateIsReplaceable(drift, { bound: false })).not.toThrow();
    expect(() => assertCandidateIsReplaceable(drift, { bound: true })).toThrow(
      'runtime boundary drifted',
    );
  });

  const tempRoot = temporaryRoots();

  /* Built through the receipt's own schema, so the fixture cannot drift. */
  const receiptFile = async (fields: Record<string, unknown>) => {
    const dir = await tempRoot('devkit-boundary-');
    const file = path.join(dir, 'rehearsal.json');
    await Bun.write(
      file,
      JSON.stringify(
        RehearsalReceiptSchema.parse({
          schemaVersion: 3,
          targetSha: 'a'.repeat(40),
          expectedCurrentSha: 'd'.repeat(40),
          candidateDigest: 'b'.repeat(64),
          runnerSha256: 'c'.repeat(64),
          devkitReleaseVersion: '0.0.0',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          preparedAt: new Date().toISOString(),
          rehearsedAt: new Date().toISOString(),
          transportRunId: 'local',
          plan: plan(),
          gateEvidence: {
            mode: 'executed',
            reason: 'fixture',
            gates: ['bun test'],
            databaseGates: [],
          },
          identityFiles: {},
          reusedOutputBindings: {},
          outputTrees: {},
          artifactOperations: [],
          preactivationProbes: {},
          probeAttempts: {},
          probeAttemptEvidence: {},
          requirements: {},
          migrationFingerprint: null,
          databaseTransition: null,
          ...fields,
        }),
      ),
    );
    return file;
  };

  test('a boundary that matches the receipt passes, one that moved does not', async () => {
    const file = await receiptFile({ migrationFingerprint: '1'.repeat(64) });
    const same = {
      migrationFingerprint: '1'.repeat(64),
      databaseTransition: null,
      requirements: {},
    };
    await expect(
      assertRetainedCandidateBoundary({ rehearsalReceiptPath: file }, same),
    ).resolves.toBeUndefined();
    await expect(
      assertRetainedCandidateBoundary(
        { rehearsalReceiptPath: file },
        {
          ...same,
          migrationFingerprint: '2'.repeat(64),
        },
      ),
    ).rejects.toThrow('candidate-runtime-boundary-drifted: migrationFingerprint');
    /* No boundary supplied means nothing is compared, as before. */
    await expect(
      assertRetainedCandidateBoundary({ rehearsalReceiptPath: file }, undefined),
    ).resolves.toBeUndefined();
  });

  /** The same release project with one more host requirement, which is what moves the boundary. */
  const withExtraRequirement = (project: ReleaseProject) =>
    boundReleaseProject({
      ...project,
      hostRequirements: [
        {
          id: 'extra-requirement',
          requirement: 'required',
          remediation: 'install it',
          async check() {},
        },
      ],
    });

  const preparedAt = async (options: ReleaseOptions): Promise<string> => {
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(options).rehearsalReceiptPath, 'utf8'),
      ),
    );
    return receipt.preparedAt;
  };

  /*
   * A rehearsal compares the retained candidate with the boundary before it accepts the
   * candidate, so a candidate nothing stands on is replaced rather than refused. Judging
   * that boundary after the stage that can replace it left only the refusal.
   */
  test('a rehearsal replaces an unbound candidate whose boundary moved, and keeps one whose boundary did not', async () => {
    const fixture = await createReleaseFixture();
    const rehearse = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
    });
    await runRelease(rehearse);
    const sealed = await preparedAt(rehearse);

    await runRelease(rehearse);
    expect(await preparedAt(rehearse)).toBe(sealed);

    const moved = ReleaseOptionsSchema.parse({
      ...rehearse,
      project: withExtraRequirement(fixture.project),
    });
    await runRelease(moved);
    expect((await preparedAt(moved)) > sealed).toBeTrue();
    const receipt = RehearsalReceiptSchema.parse(
      JSON.parse(await readFile(createReleaseLayout(moved).rehearsalReceiptPath, 'utf8')),
    );
    expect(Object.keys(receipt.requirements)).toEqual(['extra-requirement']);
  }, 180_000);

  /* The late refusal exists for a run that never asked early, and it names the command, not a path. */
  test('a deploy under a candidate whose boundary moved is refused with the command that clears it', async () => {
    const fixture = await createReleaseFixture();
    const rehearse = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
    });
    await runRelease(rehearse);
    const deploy = ReleaseOptionsSchema.parse({
      ...rehearse,
      command: 'auto',
      project: withExtraRequirement(fixture.project),
    });
    const refusal = await runRelease(deploy).then(
      () => '',
      (error: unknown) => String(error),
    );
    expect(refusal).toContain('Retained candidate runtime boundary drifted');
    expect(refusal).toContain('discard-candidate --sha');
    expect(refusal).not.toContain('removed from the release root');
  }, 180_000);
});

/*
 * The refusal exists to catch a human edit in a release root, and it refused
 * anything at all — including the marker the engine writes there itself. A
 * consumer's releases stopped on one line naming a file nobody but the engine
 * had touched, and the way out was removing the directory by hand.
 */
describe('what makes an interrupted candidate unclean', () => {
  test("the engine's own marker is not somebody's hand in the release root", () => {
    expect(foreignStatusLines('?? .devkit-prewarm.json\n')).toEqual([]);
  });

  test('anything else still refuses, and the refusal can name it', () => {
    expect(foreignStatusLines(' M packages/backend/src/index.ts\n')).toEqual([
      'M packages/backend/src/index.ts',
    ]);
    expect(
      foreignStatusLines('?? .devkit-prewarm.json\n?? somebody-elses-file\n'),
    ).toEqual(['?? somebody-elses-file']);
  });

  test('an empty answer is clean, which is the ordinary case', () => {
    expect(foreignStatusLines('')).toEqual([]);
    expect(foreignStatusLines('\n\n')).toEqual([]);
  });
});
