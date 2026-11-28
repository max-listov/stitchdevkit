import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { readPublicationRuns } from 'stitchdevkit/release';
import { parseReleaseArguments, runRelease } from '../scripts/release.ts';
import {
  type ReleaseStage,
  releaseStages,
  runReleaseStages,
} from '../scripts/release-command.ts';
import { sealInstalledOwnerProfile } from '../scripts/release-seal.ts';
import { ReleaseOwnerProfileSchema } from '../scripts/release-transaction/contract.ts';
import { sealOwnerProfile } from '../scripts/release-transaction/seal.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
async function scratch(): Promise<string> {
  const root = await tempRoot('devkit-release-command-');
  return root;
}

const installed = `${JSON.stringify(
  {
    schemaVersion: 2,
    repositoryRoot: '/home/example-user/devkit',
    originRoot: '/srv/example-origin',
    stateRoot: '/var/lib/example-runtime/transactions',
    publicKeyPath: '/etc/example-runtime/origin-public.pem',
    privateKeyPath: '/etc/example-runtime/origin-private.pem',
    gateUser: 'build-user',
    channel: 'stable',
    producerId: 'example-producer',
    taggerName: 'Release Operator',
    taggerEmail: 'release@example.test',
    candidateSha: 'a'.repeat(40),
    version: '1.2.3',
    sealedAt: '2026-08-30T00:00:00.000Z',
    expiresAt: '2027-08-31T00:00:00.000Z',
    retentionUntil: '2028-09-30T00:00:00.000Z',
    mirror: { enabled: false, remote: 'origin' },
  },
  null,
  2,
)}\n`;
/** A transaction attempt as the journal writes it, stopped at its gates. */
const attemptState = {
  schemaVersion: 1,
  invocationId: '00000000-0000-4000-8000-000000000001',
  version: '1.2.4',
  candidateSha: 'c'.repeat(40),
  intentDigest: '0'.repeat(64),
  state: 'gates-running',
  plannedStages: [
    'candidate-sealed',
    'gates-running',
    'gates-passed',
    'tagged',
    'origin-staged',
    'version-published',
    'channel-promoted',
    'origin-verified',
    'release-verified',
  ],
  sealedAt: '2026-09-23T13:00:00Z',
  updatedAt: '2026-09-23T13:00:01Z',
  tagObject: null,
  suiteDigest: null,
  releaseDigest: null,
  receiptDigest: null,
  channelStatementDigest: null,
  channelRevision: null,
  verificationAt: null,
  transitionRevision: 1,
  transitionDigest: '1'.repeat(64),
  previousTransitionDigest: null,
};
const request = {
  candidateSha: 'b'.repeat(40),
  version: '1.2.4',
  packageVersion: '1.2.4',
  sealedAt: '2026-09-23T13:00:00.000Z',
};

describe('sealing the owner profile', () => {
  test('changes the candidate, the version and the seal time, and nothing else', () => {
    const decision = sealOwnerProfile(installed, request);
    if (decision.status !== 'sealed') throw new Error('expected a seal');
    const next = JSON.parse(decision.text);
    expect(next).toEqual({
      ...JSON.parse(installed),
      candidateSha: request.candidateSha,
      version: '1.2.4',
      sealedAt: request.sealedAt,
    });
    /* The installed shape is kept: the seal does not rewrite the schema version. */
    expect(next.schemaVersion).toBe(2);
    expect(ReleaseOwnerProfileSchema.parse(next).version).toBe('1.2.4');
    expect(decision).toMatchObject({
      previousVersion: '1.2.3',
      previousCandidateSha: 'a'.repeat(40),
    });
  });

  test('is a no-op for the same candidate and version, so a re-run resumes', () => {
    const decision = sealOwnerProfile(installed, request);
    if (decision.status !== 'sealed') throw new Error('expected a seal');
    expect(sealOwnerProfile(decision.text, request)).toEqual({
      status: 'already-sealed',
      version: '1.2.4',
      candidateSha: request.candidateSha,
    });
  });

  test('refuses a version the checkout does not claim; the same version for another commit is a reseal', () => {
    expect(() =>
      sealOwnerProfile(installed, { ...request, packageVersion: '1.2.5' }),
    ).toThrow('release-seal-version-mismatch');
    expect(
      sealOwnerProfile(installed, {
        ...request,
        version: '1.2.3',
        packageVersion: '1.2.3',
      }).status,
    ).toBe('resealed');
    expect(() =>
      sealOwnerProfile(installed, { ...request, candidateSha: 'HEAD' }),
    ).toThrow();
  });
});

describe('the release stages', () => {
  const stages = releaseStages({
    version: '1.2.4',
    candidateSha: 'b'.repeat(40),
    branch: 'main',
  });

  test('run in the order a release needs, with the privileged ones through sudo', () => {
    expect(stages.map((stage) => stage.name)).toEqual([
      'seal',
      'publish',
      'approve',
      'replicate',
      'owner-install',
      'push-branch',
      'push-tag',
      'mirror',
      'reclaim',
      'status',
    ]);
    expect(stages[0]?.command).toEqual([
      'sudo',
      '-n',
      '--preserve-env=DEVKIT_RELEASE_CALLERS',
      'bun',
      'scripts/release-seal.ts',
      'b'.repeat(40),
      '1.2.4',
    ]);
    expect(stages.find((stage) => stage.name === 'push-tag')?.command).toEqual([
      'git',
      'push',
      'origin',
      'v1.2.4',
    ]);
  });

  test('split in two: the seal and the gates first, everything after the gates in the second run', async () => {
    const first = releaseStages({
      version: '1.2.4',
      candidateSha: 'b'.repeat(40),
      branch: 'main',
      gatesOnly: true,
    });
    expect(first.map((stage) => stage.name)).toEqual(['seal', 'gates']);
    expect(first[0]?.command).toEqual(stages[0]?.command ?? []);
    expect(first[1]?.command).toEqual([
      'sudo',
      '-n',
      '--preserve-env=DEVKIT_RELEASE_CALLERS',
      'bun',
      'run',
      'release:publish',
      'gates-only',
    ]);
    const ran: string[] = [];
    const outcome = await runReleaseStages(
      first,
      async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
      Date.now,
      'gated',
    );
    expect(outcome.status).toBe('gated');
    expect(ran.some((command) => command.includes('push'))).toBeFalse();
  });

  const exitCodes = (codes: Record<string, number>) => {
    const byCommand = new Map(
      stages.map((stage) => [stage.command.join(' '), stage.name]),
    );
    return async (command: readonly string[]) =>
      codes[byCommand.get(command.join(' ')) ?? ''] ?? 0;
  };

  test('a Git push refusal cannot hold back delivery of the already verified origin', async () => {
    const outcome = await runReleaseStages(stages, exitCodes({ 'push-branch': 1 }));
    expect(outcome.status).toBe('failed');
    expect(outcome.failedStage).toBe('push-branch');
    expect(outcome.stages.find((stage) => stage.name === 'replicate')?.status).toBe(
      'passed',
    );
    expect(outcome.stages.find((stage) => stage.name === 'approve')?.status).toBe(
      'passed',
    );
  });

  test.each(['publish', 'approve'])(
    'a failed %s never starts node delivery',
    async (failedStage) => {
      const outcome = await runReleaseStages(stages, exitCodes({ [failedStage]: 1 }));
      expect(outcome.status).toBe('failed');
      expect(outcome.failedStage).toBe(failedStage);
      expect(outcome.stages.find((stage) => stage.name === 'replicate')?.status).toBe(
        'skipped',
      );
    },
  );

  test('a failed publish pushes nothing', async () => {
    const outcome = await runReleaseStages(stages, exitCodes({ publish: 1 }));
    expect(outcome.stages.find((stage) => stage.name === 'push-tag')?.status).toBe(
      'skipped',
    );
  });

  test('stop at the first failed stage and name it; the verified tag is still pushed', async () => {
    const outcome = await runReleaseStages(stages, exitCodes({ replicate: 1 }));
    expect(outcome.status).toBe('failed');
    expect(outcome.failedStage).toBe('replicate');
    expect(outcome.stages.map((stage) => `${stage.name}:${stage.status}`)).toEqual([
      'seal:passed',
      'publish:passed',
      'approve:passed',
      'replicate:failed',
      'owner-install:skipped',
      'push-branch:passed',
      'push-tag:passed',
      'mirror:skipped',
      'reclaim:skipped',
      'status:skipped',
    ]);
  });

  test.each([1, 2])('a final status exit %i refuses completion', async (code) => {
    const outcome = await runReleaseStages(stages, exitCodes({ status: code }));
    expect(outcome.status).toBe('failed');
    expect(outcome.failedStage).toBe('status');
    expect((await runReleaseStages(stages, exitCodes({}))).status).toBe('released');
  });

  test('owner installation failure cannot become a finished release', async () => {
    const outcome = await runReleaseStages(stages, exitCodes({ 'owner-install': 1 }));
    expect(outcome.status).toBe('failed');
    expect(outcome.failedStage).toBe('owner-install');
    expect(outcome.stages.find((stage) => stage.name === 'status')?.status).toBe(
      'skipped',
    );
  });

  test('report a failed witness without failing a verified release', async () => {
    const outcome = await runReleaseStages(stages, exitCodes({ mirror: 1 }));
    expect(outcome.status).toBe('released');
    expect(outcome.failedStage).toBeNull();
    expect(outcome.stages.filter((stage) => stage.status === 'failed')).toHaveLength(1);
    /* Negative control: the same exit from a required stage fails the release. */
    const required: ReleaseStage[] = stages.map((stage) => ({
      ...stage,
      optional: false,
    }));
    expect((await runReleaseStages(required, exitCodes({ mirror: 1 }))).status).toBe(
      'failed',
    );
  });

  /* A scratch that could not be given back is a disk to tidy, not a release that did not happen. */
  test('a failed reclaim is reported and the release still reads its status', async () => {
    const outcome = await runReleaseStages(stages, exitCodes({ reclaim: 1 }));
    expect(outcome.status).toBe('released');
    expect(outcome.stages.find((stage) => stage.name === 'reclaim')?.status).toBe(
      'failed',
    );
    expect(outcome.stages.find((stage) => stage.name === 'status')?.status).toBe(
      'passed',
    );
  });
});

describe('the installed profile', () => {
  const version = '1.2.4';
  async function installedProfile() {
    const root = await scratch();
    const profile = path.join(root, 'release-owner.json');
    const stateRoot = path.join(root, 'transactions');
    const publicationRoot = path.join(root, 'publications');
    await writeFileExactMode(profile, installed, { mode: 0o600 });
    const seal = (candidateSha: string) =>
      sealInstalledOwnerProfile({
        profile,
        candidateSha,
        version,
        ownerUid: process.getuid?.() ?? 0,
        now: new Date('2026-09-23T13:00:00.000Z'),
        packageVersionOf: async () => version,
        stateRoot,
        publicationRoot,
      });
    const attempt = async (state: Record<string, unknown>, of = version) => {
      await mkdir(path.join(stateRoot, of), { recursive: true });
      await writeFileExactMode(
        path.join(stateRoot, of, 'state.json'),
        `${JSON.stringify({ ...attemptState, candidateSha: 'c'.repeat(40), ...state })}\n`,
        { mode: 0o600 },
      );
    };
    return { profile, stateRoot, publicationRoot, seal, attempt };
  }

  test('is sealed in place with its mode, and the previous one is kept beside it', async () => {
    const { profile, seal } = await installedProfile();
    const before = installed;

    expect(await seal('c'.repeat(40))).toMatchObject({
      status: 'sealed',
      previousVersion: '1.2.3',
    });
    expect(JSON.parse(await readFile(profile, 'utf8'))).toMatchObject({
      candidateSha: 'c'.repeat(40),
      version,
      sealedAt: '2026-09-23T13:00:00.000Z',
    });
    expect((await stat(profile)).mode & 0o777).toBe(0o600);
    expect(await readFile(`${profile}.bak`, 'utf8')).toBe(before);
    expect((await stat(`${profile}.bak`)).mode & 0o777).toBe(0o600);
    /* A repeat is a no-op. */
    expect((await seal('c'.repeat(40))).status).toBe('already-sealed');
  });

  test('one backup beside the profile, however many times it is sealed', async () => {
    const { profile, seal } = await installedProfile();
    await seal('c'.repeat(40));
    const afterFirst = await readFile(profile, 'utf8');
    await seal('d'.repeat(40));
    /* The backup is the profile as it stood before the latest seal, and no second file appears. */
    expect(await readFile(`${profile}.bak`, 'utf8')).toBe(afterFirst);
    expect(
      (await readdir(path.dirname(profile))).filter((name) => name.includes('.bak')),
    ).toEqual([path.basename(`${profile}.bak`)]);
  });

  test('a corrected candidate sets aside an attempt that stopped at its gates', async () => {
    const { profile, stateRoot, seal, attempt } = await installedProfile();
    await seal('c'.repeat(40));
    await attempt({ state: 'gates-running' });

    const resealed = await seal('d'.repeat(40));

    expect(resealed).toMatchObject({
      status: 'resealed',
      previousCandidateSha: 'c'.repeat(40),
    });
    expect(JSON.parse(await readFile(profile, 'utf8')).candidateSha).toBe('d'.repeat(40));
    expect(await Bun.file(path.join(stateRoot, version, 'state.json')).exists()).toBe(
      false,
    );
  });

  test('an attempt set aside closes its publication run, for a corrected candidate and for a new version', async () => {
    const { stateRoot, publicationRoot, seal, attempt } = await installedProfile();
    // An attempt of the version the profile held before, stopped at its gates.
    await attempt(
      {
        state: 'gates-running',
        version: '1.2.3',
        invocationId: '70000000-0000-4000-8000-000000000001',
      },
      '1.2.3',
    );
    await seal('c'.repeat(40));
    expect(await Bun.file(path.join(stateRoot, '1.2.3', 'state.json')).exists()).toBe(
      false,
    );
    await attempt({ state: 'gates-passed' });
    await seal('d'.repeat(40));
    const page = await readPublicationRuns({ root: publicationRoot });
    if (page.status !== 'ok') throw new Error('publication page unavailable');
    expect(page.runs.map((run) => run.state)).toEqual(['superseded', 'superseded']);
    expect(JSON.stringify(page.runs)).toContain('was left for');
    expect(JSON.stringify(page.runs)).toContain('resealed as dddddddd');
  });

  test('a published version is never sealed for another commit, and the profile is left as it was', async () => {
    const { profile, seal, attempt } = await installedProfile();
    await seal('c'.repeat(40));
    await attempt({ state: 'tagged', tagObject: 'f'.repeat(40) });
    const sealed = await readFile(profile, 'utf8');

    await expect(seal('d'.repeat(40))).rejects.toThrow('release-attempt-published');
    expect(await readFile(profile, 'utf8')).toBe(sealed);
  });

  test('an attempt record that cannot be read stops the reseal, while an absent one lets it proceed', async () => {
    const { profile, stateRoot, seal } = await installedProfile();
    await seal('c'.repeat(40));
    /* Negative control: no attempt at all is an answer, and the corrected candidate is sealed. */
    expect((await seal('d'.repeat(40))).status).toBe('resealed');
    /* The attempt's directory is a file: the question "is there an attempt" is not answered. */
    await mkdir(stateRoot, { recursive: true });
    await writeFile(path.join(stateRoot, version), 'not a directory');
    const sealed = await readFile(profile, 'utf8');

    await expect(seal('e'.repeat(40))).rejects.toThrow('ENOTDIR');
    expect(await readFile(profile, 'utf8')).toBe(sealed);
  });
});

describe('bun run release', () => {
  /* A repository on `main` whose HEAD claims `version`. */
  async function tree(version: string) {
    const root = await scratch();
    await git(root, 'init', '-b', 'main');
    await git(root, 'config', 'user.email', 'release@example.invalid');
    await git(root, 'config', 'user.name', 'Release');
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ version }));
    await git(root, 'add', 'package.json');
    await git(root, 'commit', '-m', 'chore(release): bump the suite');
    return root;
  }

  test('refuses a version the tree does not claim and a dirty tree, before any stage', async () => {
    const ran: string[] = [];
    const run = async (command: readonly string[]) => {
      ran.push(command.join(' '));
      return 0;
    };
    expect(
      await runRelease({ version: '1.2.5', root: await tree('1.2.4'), run }),
    ).toEqual({
      refusal: 'release-version-mismatch: asked for 1.2.5, the tree claims 1.2.4',
    });
    const dirty = await tree('1.2.4');
    await writeFile(path.join(dirty, 'notes.md'), 'unreleased\n');
    expect(await runRelease({ version: '1.2.4', root: dirty, run })).toEqual({
      refusal:
        'release-tree-dirty: commit the release, or gate the tree first with --gates-only --message <file> --work-items <file>',
    });
    expect(ran).toEqual([]);
  });

  test('seals the commit it is on and pushes the branch it is on', async () => {
    const ran: string[] = [];
    const root = await tree('1.2.4');
    const head = await git(root, 'rev-parse', 'HEAD');
    const outcome = await runRelease({
      version: '1.2.4',
      root,
      run: async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
    });
    expect(outcome).toMatchObject({ status: 'released', failedStage: null });
    expect(ran[0]).toBe(
      `sudo -n --preserve-env=DEVKIT_RELEASE_CALLERS bun scripts/release-seal.ts ${head} 1.2.4`,
    );
    expect(ran).toContain('git push origin main');
  });

  test('takes only the forms of its arguments it documents', () => {
    expect(parseReleaseArguments(['1.2.4'])).toEqual({
      version: '1.2.4',
      gatesOnly: false,
    });
    expect(parseReleaseArguments(['1.2.4', '--gates-only'])).toEqual({
      version: '1.2.4',
      gatesOnly: true,
    });
    expect(
      parseReleaseArguments([
        '1.2.4',
        '--gates-only',
        '--message',
        'm.txt',
        '--work-items',
        'w.json',
      ]),
    ).toEqual({
      version: '1.2.4',
      gatesOnly: true,
      messageFile: 'm.txt',
      workItemsFile: 'w.json',
    });
    /* A message without its work items would publish a version whose tasks nobody declared. */
    expect(
      parseReleaseArguments(['1.2.4', '--gates-only', '--message', 'm.txt']),
    ).toBeNull();
    expect(parseReleaseArguments([])).toBeNull();
    expect(parseReleaseArguments(['1.2.4', '--message', 'm.txt'])).toBeNull();
    expect(parseReleaseArguments(['1.2.4', '--gates-only', '--message'])).toBeNull();
  });
});
