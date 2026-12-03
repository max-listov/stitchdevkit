import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseWorkItemReference } from 'stitchdevkit/release';
import type {
  ConductedPublication,
  ConductedTransition,
} from 'stitchdevkit/release/publication';
import {
  adoptCandidate,
  checkoutGit,
} from '../packages/sdk/release/src/library/candidate.ts';
import type { NodeHoldStatus } from '../scripts/release/node-hold.ts';
import {
  type ReleasePublisherProfile,
  readReleasePublisherProfile,
  requireReleasePublisherProfile,
} from '../scripts/release/publisher.ts';
import {
  parseReleaseStageArguments,
  RELEASE_STAGE_NAMES,
} from '../scripts/release/stage.ts';
import {
  nodeHoldNotice,
  parseReleaseArguments,
  releaseIntentOf,
  releasePreflightRefusal,
  releaseStages,
  runRelease,
} from '../scripts/release.ts';
import { git } from './fixtures/git.ts';
import { releaseRepository } from './fixtures/release-stage-world.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * A release used to be a list of commands someone had to remember in order: gate, commit, tag,
 * push, build and sign the assets, publish the GitHub Release, start the npm workflow, check both.
 * It is one command now, and every stage passes over what an earlier run already did.
 */
describe('one command, in one order', () => {
  test('the stages are the public path, each a command an operator can repeat by hand', () => {
    const stages = releaseStages({ version: '1.0.1', messageFile: '/tmp/message.txt' });
    expect(stages.map((stage) => stage.name)).toEqual([
      'candidate',
      'ci',
      'gates',
      'evidence',
      'commit',
      'tag',
      'push',
      'assemble',
      'github-release',
      'npm',
      'verify',
      'publish-release',
      'node-update',
      'status',
    ]);
    expect(stages.slice(0, -1).map((stage) => stage.name)).toEqual([
      ...RELEASE_STAGE_NAMES,
    ]);
    expect(stages[0]?.command).toEqual([
      'bun',
      'scripts/release/stage.ts',
      'candidate',
      '1.0.1',
      '--message',
      '/tmp/message.txt',
    ]);
    expect(releaseStages({ version: '1.0.1' })[0]?.command).toEqual([
      'bun',
      'scripts/release/stage.ts',
      'candidate',
      '1.0.1',
    ]);
    expect(stages.at(-1)?.command).toEqual(['bun', 'run', 'status']);
    expect(stages.filter((stage) => stage.optional).map((stage) => stage.name)).toEqual([
      'node-update',
    ]);
    /* The clean runner starts before the node's gate, and the release is public only after npm. */
    const order = stages.map((stage) => stage.name);
    expect(order.indexOf('ci')).toBeLessThan(order.indexOf('gates'));
    expect(order.indexOf('npm')).toBeLessThan(order.indexOf('publish-release'));
    expect(order.indexOf('verify')).toBeLessThan(order.indexOf('publish-release'));
  });

  test('the arguments are a version and, for an uncommitted tree, the message of its commit', () => {
    expect(parseReleaseArguments(['1.0.1'])).toEqual({ version: '1.0.1' });
    expect(parseReleaseArguments(['1.0.1', '--message', '/tmp/m.txt'])).toEqual({
      version: '1.0.1',
      messageFile: '/tmp/m.txt',
    });
    expect(
      parseReleaseArguments([
        '1.0.1',
        '--work-items',
        '/tmp/w.json',
        '--message',
        '/tmp/m.txt',
      ]),
    ).toEqual({
      version: '1.0.1',
      messageFile: '/tmp/m.txt',
      workItemsFile: '/tmp/w.json',
    });
    for (const refused of [
      [],
      ['1.0.1', '--gates-only'],
      ['1.0.1', '--message'],
      ['1.0.1', '--message', 'a', 'b'],
      ['1.0.1', '--message', 'a', '--message', 'b'],
      ['1.0.1', '--work-items', '--message'],
    ])
      expect(parseReleaseArguments(refused)).toBeNull();
    const sha = 'a'.repeat(40);
    expect(parseReleaseStageArguments(['tag', '1.0.1'])).toEqual({
      stage: 'tag',
      version: '1.0.1',
    });
    expect(parseReleaseStageArguments(['candidate', '1.0.1', '--message', 'm'])).toEqual({
      stage: 'candidate',
      version: '1.0.1',
      messageFile: 'm',
    });
    expect(
      parseReleaseStageArguments([
        'candidate',
        '1.0.1',
        '--message',
        'm',
        '--candidate',
        sha,
      ]),
    ).toEqual({
      stage: 'candidate',
      version: '1.0.1',
      messageFile: 'm',
      candidateSha: sha,
    });
    expect(
      parseReleaseStageArguments([
        'candidate',
        '1.0.1',
        '--candidate',
        sha,
        '--message',
        'm',
      ]),
    ).toEqual({
      stage: 'candidate',
      version: '1.0.1',
      messageFile: 'm',
      candidateSha: sha,
    });
    const pinnedStages: readonly ('ci' | 'evidence' | 'commit' | 'tag' | 'push')[] = [
      'ci',
      'evidence',
      'commit',
      'tag',
      'push',
    ];
    for (const pinned of pinnedStages)
      expect(parseReleaseStageArguments([pinned, '1.0.1', '--candidate', sha])).toEqual({
        stage: pinned,
        version: '1.0.1',
        candidateSha: sha,
      });
    for (const refused of [
      ['seal', '1.0.1'],
      ['tag'],
      ['tag', '1.0.1', '--message', 'm'],
      ['gates', '1.0.1', '--candidate', sha],
      ['npm', '1.0.1', '--candidate', sha],
      ['tag', '1.0.1', '--candidate', 'not-a-sha'],
      ['candidate', '1.0.1', '--candidate', sha, '--candidate', sha],
      ['candidate', '1.0.1', '--candidate'],
    ])
      expect(parseReleaseStageArguments(refused)).toBeNull();
  });
});

/** A release of the fixture repository with every stage answered by `exit`. */
async function released(exit: (stage: string) => number) {
  const { root, messageFile } = await releaseRepository(
    await tempRoot('release-command-'),
  );
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.1"}\n');
  const ran: string[] = [];
  const commands: (readonly string[])[] = [];
  const journal: {
    publication: ConductedPublication;
    transition: ConductedTransition;
  }[] = [];
  const outcome = await runRelease({
    version: '1.0.1',
    messageFile,
    root,
    publisher: async () => ({}),
    nodeHold: async () => null,
    journal: async (publication, transition) => {
      journal.push({ publication, transition });
      return null;
    },
    report: () => {},
    run: async (command) => {
      const stage = command[1] === 'run' ? 'status' : (command[2] ?? '');
      ran.push(stage);
      commands.push(command);
      const code = exit(stage);
      if (code === 0 && stage === 'commit') await adoptCandidate(checkoutGit(root));
      if (code === 0 && stage === 'tag')
        await git(root, 'tag', '-a', 'v1.0.1', '-m', 'StitchDevKit 1.0.1', 'HEAD');
      return code;
    },
  });
  if ('refusal' in outcome) throw new Error(outcome.refusal);
  return { root, ran, commands, journal, outcome };
}

describe('the run of a release', () => {
  test('every stage runs once in order, and the run is written to the publication journal', async () => {
    const { root, ran, commands, journal, outcome } = await released(() => 0);
    expect(outcome).toMatchObject({ state: 'verified', failedStage: null });
    expect(ran).toEqual([...RELEASE_STAGE_NAMES, 'status']);
    const candidate = await git(root, 'rev-parse', 'HEAD');
    const pinnedStages = new Set([
      'candidate',
      'ci',
      'evidence',
      'commit',
      'tag',
      'push',
    ]);
    for (const command of commands) {
      const stage = command[1] === 'run' ? 'status' : (command[2] ?? '');
      if (pinnedStages.has(stage)) {
        expect(command.slice(-2)).toEqual(['--candidate', candidate]);
      } else {
        expect(command).not.toContain('--candidate');
      }
    }
    const first = journal[0]?.publication;
    expect(first).toMatchObject({
      identity: {
        projectId: 'stitchdevkit',
        registry: 'npm',
        packageName: 'stitchdevkit',
      },
      version: '1.0.1',
      tag: 'v1.0.1',
      sha: candidate,
    });
    /* `verified` belongs once, on the last stage: written earlier it shows a release finished half way. */
    expect(
      journal
        .filter((entry) => entry.transition.state === 'verified')
        .map((entry) => entry.transition.stage),
    ).toEqual(['status']);
  });

  test('the first stage that fails stops the release and names itself', async () => {
    const { ran, journal, outcome } = await released((stage) =>
      stage === 'push' ? 1 : 0,
    );
    expect(outcome).toMatchObject({ state: 'failed', failedStage: 'push' });
    expect(ran.at(-1)).toBe('push');
    expect(ran).not.toContain('assemble');
    expect(journal.at(-1)?.transition).toMatchObject({ stage: 'push', state: 'failed' });
  });

  test('a node that cannot take the published version is reported, and the release stands', async () => {
    const { ran, outcome } = await released((stage) => (stage === 'node-update' ? 1 : 0));
    expect(outcome).toMatchObject({ state: 'verified', failedStage: null });
    expect(ran.at(-1)).toBe('status');
  });
});

async function checkout(version: string): Promise<string> {
  const root = await tempRoot('devkit-release-preflight-');
  await writeFile(path.join(root, 'package.json'), `${JSON.stringify({ version })}\n`);
  return root;
}

describe('what stops a release before any stage runs', () => {
  test('a version that is not one, or that the tree does not claim', async () => {
    const root = await checkout('1.2.3');
    const publisher = async () => ({});
    expect(await releasePreflightRefusal({ version: 'next', root, publisher })).toContain(
      'Usage: bun run release <version>',
    );
    expect(await releasePreflightRefusal({ version: '1.2.4', root, publisher })).toBe(
      'release-version-mismatch: asked for 1.2.4, the tree claims 1.2.3',
    );
    expect(
      await releasePreflightRefusal({ version: '1.2.3', root, publisher }),
    ).toBeNull();
  });

  /*
   * The canonical command once died on its first stage with a stack trace about a file under
   * /etc that this machine never had. A machine that does not publish says so by name.
   */
  test('a machine without a publisher profile is refused by name, with the file to write', async () => {
    const root = await checkout('1.2.3');
    const profileFile = path.join(root, 'release-publisher.json');
    expect(await readReleasePublisherProfile(profileFile)).toBeNull();
    const ran: string[] = [];
    const outcome = await runRelease({
      version: '1.2.3',
      root,
      publisher: () => requireReleasePublisherProfile(profileFile),
      run: async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
    });
    expect(ran).toEqual([]);
    if (!('refusal' in outcome)) throw new Error('expected a refusal');
    expect(outcome.refusal).toStartWith(
      `release-publisher-profile-missing: ${profileFile} is absent`,
    );
    expect(outcome.refusal).toContain('"schema":"release-publisher/v1"');
    expect(outcome.refusal).not.toContain('\n');
  });

  test('a profile that is not the declared shape is refused with the field it got wrong', async () => {
    const root = await checkout('1.2.3');
    const profileFile = path.join(root, 'release-publisher.json');
    const valid: ReleasePublisherProfile = {
      schema: 'release-publisher/v1',
      gateUser: 'gate',
      signingKey: '/etc/example/release-private.pem',
    };
    await writeFile(profileFile, JSON.stringify(valid));
    expect(await requireReleasePublisherProfile(profileFile)).toEqual(valid);
    const refused: readonly (readonly [Record<string, unknown>, string])[] = [
      [{ ...valid, gateUser: 'root' }, 'gateUser the gate account is never root'],
      [{ ...valid, signingKey: 'relative.pem' }, 'signingKey an absolute path'],
      [{ ...valid, originRoot: '/srv/origin' }, 'Unrecognized key'],
    ];
    for (const [broken, said] of refused) {
      await writeFile(profileFile, JSON.stringify(broken));
      await expect(readReleasePublisherProfile(profileFile)).rejects.toThrow(said);
    }
    await writeFile(profileFile, '{');
    await expect(readReleasePublisherProfile(profileFile)).rejects.toThrow(
      `release-publisher-profile-invalid: ${profileFile} is not JSON`,
    );
  });

  test('a message file that is not there, or an uncommitted tree without one', async () => {
    const root = await checkout('1.2.3');
    const messageFile = path.join(root, 'no-such-message.txt');
    expect(
      await releasePreflightRefusal({
        version: '1.2.3',
        root,
        messageFile,
        publisher: async () => ({}),
      }),
    ).toBe(`release-message-missing: ${messageFile} does not exist`);
    const world = await releaseRepository(await tempRoot('release-command-dirty-'));
    await writeFile(path.join(world.root, 'package.json'), '{"version":"1.0.1"}\n');
    const outcome = await runRelease({
      version: '1.0.1',
      root: world.root,
      publisher: async () => ({}),
      nodeHold: async () => null,
      run: async () => 0,
    });
    if (!('refusal' in outcome)) throw new Error('expected a refusal');
    expect(outcome.refusal).toStartWith('release-tree-dirty');
  });
});

/*
 * A consumer that waits for a DevKit task declares `requires: work-item`, and the resolver reads the
 * publication's release intent. Without it the public release lifted that wait only by a letter.
 */
describe('the work items a release resolves', () => {
  const item: ReleaseWorkItemReference = {
    projectId: 'stitchdevkit',
    repositoryId: 'example/devkit-backlog',
    workItemId: '0b6f7d6e-3a4c-4f7e-9d2a-5c1e8b9a7f10',
    snapshot: {
      revision: 'blob:0123456789abcdef0123456789abcdef01234567',
      sha256: 'a'.repeat(64),
      lifecycle: 'resolved',
      capturedAt: '2026-12-02T08:00:00.000Z',
    },
    locator: 'docs/backlog/done/2026-12-02-example.md',
    components: [],
    processes: [],
  };

  test('are carried by the publication as its release intent, with the message as its purpose', async () => {
    const root = await tempRoot('release-work-items-');
    const workItemsFile = path.join(root, 'work-items.json');
    await writeFile(workItemsFile, JSON.stringify([item]));
    const world = await releaseRepository(await tempRoot('release-command-intent-'));
    await writeFile(path.join(world.root, 'package.json'), '{"version":"1.0.1"}\n');
    const published: ConductedPublication[] = [];
    const outcome = await runRelease({
      version: '1.0.1',
      messageFile: world.messageFile,
      workItemsFile,
      root: world.root,
      publisher: async () => ({}),
      nodeHold: async () => null,
      journal: async (publication) => {
        published.push(publication);
        return null;
      },
      report: () => {},
      run: async (command) => {
        const stage = command[1] === 'run' ? 'status' : (command[2] ?? '');
        if (stage === 'commit') await adoptCandidate(checkoutGit(world.root));
        if (stage === 'tag')
          await git(
            world.root,
            'tag',
            '-a',
            'v1.0.1',
            '-m',
            'StitchDevKit 1.0.1',
            'HEAD',
          );
        return 0;
      },
    });
    if ('refusal' in outcome) throw new Error(outcome.refusal);
    const intent = published[0]?.releaseIntent;
    expect(intent?.workItems).toEqual({
      status: 'declared',
      items: [item],
    });
    expect(intent?.purpose.status).toBe('declared');
  });

  test('a list that is not there or not a list of work items is refused before anything runs', async () => {
    const root = await tempRoot('release-work-items-refused-');
    const missing = path.join(root, 'none.json');
    await expect(releaseIntentOf({ workItemsFile: missing })).rejects.toThrow(
      `release-work-items-missing: ${missing} does not exist`,
    );
    const invalid = path.join(root, 'invalid.json');
    await writeFile(invalid, JSON.stringify([{ ...item, workItemId: '' }]));
    await expect(releaseIntentOf({ workItemsFile: invalid })).rejects.toThrow(
      'release-work-items-invalid',
    );
  });
});

/*
 * A node that runs a working-tree build is held against `devkit update`. A release met that hold
 * only in `node-update`, after GitHub and npm had published, though it was on disk from the first
 * second; the release now says it before its first stage, and says nothing on a node without one.
 */
describe('a hold on this node is said before the first stage', () => {
  const devBuild = (baseVersion: string) => ({
    hold: {
      reason: 'dev-build active',
      heldAt: '2026-01-02T07:23:54Z',
      version: baseVersion,
    },
    devBuild: {
      buildHash: 'b'.repeat(64),
      baseVersion,
      installedAt: '2026-01-02T07:23:54Z',
      holdCreatedByDevDelivery: true,
    },
  });

  const released = async (nodeHold: () => Promise<NodeHoldStatus | null>) => {
    const world = await releaseRepository(await tempRoot('release-command-hold-'));
    await writeFile(path.join(world.root, 'package.json'), '{"version":"1.0.1"}\n');
    const said: string[] = [];
    const outcome = await runRelease({
      version: '1.0.1',
      messageFile: world.messageFile,
      root: world.root,
      publisher: async () => ({}),
      nodeHold,
      journal: async () => null,
      report: (line) => said.push(`report ${line}`),
      run: async (command) => {
        const stage = command[1] === 'run' ? 'status' : (command[2] ?? '');
        said.push(`stage ${stage}`);
        if (stage === 'commit') await adoptCandidate(checkoutGit(world.root));
        if (stage === 'tag')
          await git(
            world.root,
            'tag',
            '-a',
            'v1.0.1',
            '-m',
            'StitchDevKit 1.0.1',
            'HEAD',
          );
        return 0;
      },
    });
    if ('refusal' in outcome) throw new Error(outcome.refusal);
    return said;
  };

  test('a working-tree build is named before candidate; a node without one is silent', async () => {
    const held = await released(async () => devBuild('1.0.1'));
    expect(held[0]).toStartWith(
      `report node-dev-build-superseded: this node runs dev build ${'b'.repeat(12)} of 1.0.1`,
    );
    expect(held).toContain('stage candidate');
    expect(
      held.filter((line) => /^report node-(dev-build|updates-held|hold)/.test(line)),
    ).toHaveLength(1);
    const clean = await released(async () => ({ hold: null, devBuild: null }));
    expect(clean).toContain('stage candidate');
    expect(
      clean.filter((line) => /^report node-(dev-build|updates-held|hold)/.test(line)),
    ).toEqual([]);
  });

  test('what node-update will stop on is said too, and an unreadable node is said, not hidden', async () => {
    expect(
      await nodeHoldNotice({ version: '1.0.1', read: async () => devBuild('1.0.2') }),
    ).toStartWith('node-dev-build-held:');
    expect(await nodeHoldNotice({ version: '1.0.1', read: async () => null })).toBeNull();
    expect(
      await nodeHoldNotice({
        version: '1.0.1',
        read: async () => {
          throw new Error(
            'node-hold-unreadable: devkit status --json exited 1: no state',
          );
        },
      }),
    ).toBe('node-hold-unreadable: devkit status --json exited 1: no state');
  });
});
