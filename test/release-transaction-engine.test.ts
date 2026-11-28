import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  generateReleaseOriginIdentity,
  readReleaseOrigin,
  withFileFence,
} from 'stitchdevkit';
import { readPublicationRuns } from 'stitchdevkit/release';
import { gateBudgetLine } from '../scripts/gate-budget-line.ts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import { verifyTerminalReceipt } from '../scripts/release-transaction/receipt-verification.ts';
import {
  AFTER_GATES_SECONDS,
  RELEASE_BUDGET_SECONDS,
} from '../scripts/release-transaction/release-budget.ts';
import { verifyCandidateWorkspace } from '../scripts/release-transaction/workspace-integrity.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import { requireProcess } from './fixtures/run-process.ts';

/** The index of the first recorded command containing `text`, or -1. */
function firstIndex(commands: string[], text: string): number {
  return commands.findIndex((command) => command.includes(text));
}

describe('the release transaction, run end to end over a temporary machine', () => {
  test('a sealed candidate becomes a verified, independently re-readable release', async () => {
    const fixture = await transactionFixture();
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    if (outcome.status !== 'release-verified') throw new Error(JSON.stringify(outcome));
    expect(outcome.receipt.version).toBe('1.2.3');
    if (outcome.receipt.schemaVersion !== 2) throw new Error('a new receipt is schema 2');
    expect(outcome.receipt.gates).toEqual([
      'bun install --frozen-lockfile',
      'bun run gates',
      'bun run release:smoke',
    ]);
    expect(outcome.receipt.gateEvidence.map((entry) => entry.command)).toEqual(
      outcome.receipt.gates,
    );
    /* The receipt is verifiable against the machine as it now is: tag, origin, channel statement. */
    expect(
      await verifyTerminalReceipt({
        profile: fixture.profile,
        receipt: outcome.receipt,
        publicKeyPem: fixture.publicKeyPem,
        host: fixture.environment.host,
      }),
    ).toEqual({ verified: true });
    const origin = await readReleaseOrigin({
      originRoot: fixture.profile.originRoot,
      publicKeyPem: fixture.publicKeyPem,
    });
    expect(origin.status).toBe('ok');
    if (origin.status === 'ok') {
      expect(origin.channel?.receiptDigest).toBe(outcome.receipt.receiptDigest);
    }
    expect(
      await requireProcess(
        ['git', 'rev-parse', 'v1.2.3^{}'],
        fixture.profile.repositoryRoot,
      ),
    ).toBe(fixture.profile.candidateSha);
  });

  test('a run asked to stop after the gates ends at gates-passed, and the next run resumes without gating again', async () => {
    const fixture = await transactionFixture();
    const gated = await runCanonicalRelease(fixture.profile, fixture.environment, {
      stopAfterGates: true,
    });
    expect(gated).toEqual({
      status: 'gates-passed',
      version: '1.2.3',
      candidateSha: fixture.profile.candidateSha,
    });
    const gateRuns = () =>
      fixture.commands.filter((command) => command.includes('bun run gates')).length;
    expect(gateRuns()).toBe(1);
    expect(firstIndex(fixture.commands, 'git mktag')).toBe(-1);
    const state = JSON.parse(
      await readFile(path.join(fixture.profile.stateRoot, '1.2.3/state.json'), 'utf8'),
    );
    expect(state.state).toBe('gates-passed');
    expect(fixture.questions.filter((question) => question === 'headroom')).toHaveLength(
      1,
    );

    const released = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(released.status).toBe('release-verified');
    /* The run past its gates still returns paused stands, and measures nothing for gates it will not run. */
    expect(fixture.questions.filter((question) => question === 'headroom')).toHaveLength(
      1,
    );
    expect(fixture.questions).toContain('stands-only');
    expect(gateRuns()).toBe(1);
    expect(firstIndex(fixture.commands, 'git mktag')).toBeGreaterThan(-1);
  });

  test('the order is the contract: clone, the install, the gates with the smoke, then the tag and the pack', async () => {
    const fixture = await transactionFixture();
    await runCanonicalRelease(fixture.profile, fixture.environment);
    const at = (text: string) => firstIndex(fixture.commands, text);
    /* The gates and the smoke start together on a node that holds both: neither is before the other. */
    const order = [
      at('git clone'),
      at('bun install --frozen-lockfile'),
      Math.min(at('bun run gates'), at('bun run release:smoke')),
      Math.max(at('bun run gates'), at('bun run release:smoke')),
      at('git mktag'),
      at('fetch --no-auto-maintenance --no-tags'),
      at('scripts/pack-release.ts'),
    ];
    expect(order.every((index) => index >= 0)).toBeTrue();
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(fixture.questions).toEqual(['headroom', 'installation-policy', 'gate-scope']);
  });

  test('the smoke starts beside the gates on a node that holds both, and after them on one that does not', async () => {
    const beside = await transactionFixture();
    const seen: string[] = [];
    const gatesMayEnd = Promise.withResolvers<void>();
    beside.behaviour.gates = async () => {
      seen.push('gates started');
      await gatesMayEnd.promise;
      seen.push('gates ended');
    };
    beside.behaviour.smoke = async () => {
      seen.push('smoke started');
      /* The gates end only once the smoke has started: one after the other would never finish. */
      gatesMayEnd.resolve();
    };
    const together = await runCanonicalRelease(beside.profile, beside.environment);
    expect(together.status).toBe('release-verified');
    expect(seen).toHaveLength(3);
    expect(seen.at(-1)).toBe('gates ended');

    const short = await transactionFixture();
    const order: string[] = [];
    short.behaviour.noRoomBesideGates = '1.00 GiB available, 9.50 GiB needed for both';
    short.behaviour.gates = async () => {
      order.push('gates started');
      /* A turn of the loop in which a smoke started beside the gates would be seen. */
      await new Promise<void>((resolve) => setImmediate(resolve));
      order.push('gates ended');
    };
    short.behaviour.smoke = async () => {
      order.push('smoke started');
    };
    const inTurn = await runCanonicalRelease(short.profile, short.environment);
    expect(inTurn.status).toBe('release-verified');
    expect(order).toEqual(['gates started', 'gates ended', 'smoke started']);
  });

  test('gates that fail beside a running smoke refuse the release with their own failure, once the smoke has ended', async () => {
    const fixture = await transactionFixture();
    const smokeMayEnd = Promise.withResolvers<void>();
    let smokeEnded = false;
    fixture.behaviour.gates = async () => {
      /* The smoke is still running when the gates fail. */
      queueMicrotask(() => smokeMayEnd.resolve());
      throw new Error('a gate stage is red');
    };
    fixture.behaviour.smoke = async () => {
      await smokeMayEnd.promise;
      smokeEnded = true;
    };
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(outcome.status).not.toBe('release-verified');
    expect(JSON.stringify(outcome)).toContain('a gate stage is red');
    expect(smokeEnded).toBeTrue();
    expect(firstIndex(fixture.commands, 'git mktag')).toBe(-1);
  });

  test('a release whose gates pass too late for its budget stops with nothing published, and names what took the time', async () => {
    const allowed = (mode: 'selective' | 'full') =>
      RELEASE_BUDGET_SECONDS[mode] - AFTER_GATES_SECONDS;
    const run = async (gatesOutput: string, elapsedSeconds: number) => {
      const fixture = await transactionFixture();
      fixture.behaviour.gatesOutput = gatesOutput;
      fixture.behaviour.elapsedSeconds = elapsedSeconds;
      return {
        fixture,
        outcome: await runCanonicalRelease(fixture.profile, fixture.environment),
      };
    };
    const selective = gateBudgetLine('selective', 120, 300);
    const whole = gateBudgetLine('full', 480, 600);

    /* The last second inside the budget is released; the next is not. */
    expect((await run(selective, allowed('selective'))).outcome.status).toBe(
      'release-verified',
    );
    const late = await run(selective, allowed('selective') + 1);
    expect(late.outcome).toMatchObject({ status: 'failed', boundary: 'gates-running' });
    if (late.outcome.status === 'failed') {
      expect(late.outcome.message).toContain(
        `release-budget-exceeded: the gates passed ${allowed('selective') + 1}.0 s after the release began, against ${allowed('selective')} s (a selective run`,
      );
      for (const part of [
        's before the first gate command',
        's from the first gate command to the last',
        'bun install --frozen-lockfile',
        'bun run gates',
        'bun run release:smoke',
      ])
        expect(late.outcome.message).toContain(part);
    }
    expect(firstIndex(late.fixture.commands, 'git mktag')).toBe(-1);

    /* The same length is inside the budget of a run that was proven whole. */
    expect((await run(whole, allowed('selective') + 1)).outcome.status).toBe(
      'release-verified',
    );
    expect((await run(whole, allowed('full') + 1)).outcome.status).toBe('failed');
    /* Green gates that name no budget are not released on the longer one: the release stops. */
    const unnamed = await run('every stage passed', 1);
    expect(unnamed.outcome).toMatchObject({
      status: 'failed',
      boundary: 'gates-running',
    });
    expect(JSON.stringify(unnamed.outcome)).toContain('release-budget-unnamed');
    expect(firstIndex(unnamed.fixture.commands, 'git mktag')).toBe(-1);

    /* Stopped for its length, the release gates again and is published when it is in time. */
    late.fixture.behaviour.elapsedSeconds = allowed('selective');
    const again = await runCanonicalRelease(
      late.fixture.profile,
      late.fixture.environment,
    );
    expect(again.status).toBe('release-verified');
    expect(
      late.fixture.commands.filter((command) => command.endsWith('bun run gates')),
    ).toHaveLength(2);
  });

  test('the workspace is verified after clone, after gates and before changing tag-fetch policy', async () => {
    const fixture = await transactionFixture();
    await runCanonicalRelease(fixture.profile, fixture.environment);
    const verifications = fixture.commands
      .map((command, index) => ({ command, index }))
      .filter(({ command }) =>
        command.endsWith('git status --porcelain=v1 --untracked-files=all'),
      )
      .map(({ index }) => index);
    expect(verifications).toHaveLength(3);
    const [afterClone, afterGates, beforeFetch] = verifications;
    expect(afterClone).toBeGreaterThan(
      firstIndex(fixture.commands, 'git checkout --detach'),
    );
    expect(afterClone).toBeLessThan(firstIndex(fixture.commands, 'bun install'));
    expect(afterGates).toBeGreaterThan(
      firstIndex(fixture.commands, 'bun run release:smoke'),
    );
    expect(afterGates).toBeLessThan(firstIndex(fixture.commands, 'git mktag'));
    expect(beforeFetch).toBeGreaterThan(firstIndex(fixture.commands, 'git mktag'));
    expect(beforeFetch).toBeLessThan(
      firstIndex(fixture.commands, 'fetch --no-auto-maintenance'),
    );
  });

  test('what the verifier sees is identical before and after the tag is synced into the workspace', async () => {
    const fixture = await transactionFixture();
    await runCanonicalRelease(fixture.profile, fixture.environment);
    const workspace = path.join(fixture.transactionRoot, 'workspace');
    /* The sync has run (the release is verified), and the workspace still passes every check the verifier makes. */
    const command = async (argv: string[], cwd: string) => {
      const [executable, ...args] = argv;
      if (!executable) throw new Error('A command names an executable');
      return await requireProcess([executable, ...args], cwd);
    };
    await expect(
      verifyCandidateWorkspace({
        workspace,
        candidateSha: fixture.profile.candidateSha,
        command,
      }),
    ).resolves.toBeUndefined();
    /* The fetch carries one named ref: the tag arrived, and no replacement ref came with it. */
    const refs = await requireProcess(
      ['git', 'for-each-ref', '--format=%(refname)'],
      workspace,
    );
    expect(refs).toContain('refs/tags/v1.2.3');
    expect(refs).not.toContain('refs/replace');
  });

  test('a finished transaction is replayed from its receipt and runs no gate again', async () => {
    const fixture = await transactionFixture();
    const first = await runCanonicalRelease(fixture.profile, fixture.environment);
    const ran = fixture.commands.length;
    const second = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(second).toEqual(first);
    const replayed = fixture.commands.slice(ran);
    expect(replayed.some((command) => command.includes('bun '))).toBeFalse();
    expect(replayed.some((command) => command.includes('git clone'))).toBeFalse();
  });
});

describe('a transaction that stops resumes where it stopped', () => {
  test('a failed gate is recorded with its cause and evidence, and the next run reuses the clone', async () => {
    const fixture = await transactionFixture();
    fixture.behaviour.gates = async () => {
      throw new Error('bun exited 1: 3 tests failed');
    };
    const failed = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(failed).toMatchObject({
      status: 'failed',
      boundary: 'gates-running',
      evidenceRoot: fixture.transactionRoot,
    });
    if (failed.status === 'failed') expect(failed.message).toContain('3 tests failed');
    /* The cause is written down where the next reader finds it, because the observation records do not carry it. */
    const records = await readdir(path.join(fixture.transactionRoot, 'failures'));
    expect(records).toHaveLength(1);
    const record = JSON.parse(
      await readFile(
        path.join(fixture.transactionRoot, 'failures', records[0] ?? ''),
        'utf8',
      ),
    );
    expect(record).toMatchObject({ status: 'failed', boundary: 'gates-running' });

    fixture.behaviour.gates = undefined;
    const clones = fixture.commands.filter((command) =>
      command.includes('git clone'),
    ).length;
    const resumed = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(resumed.status).toBe('release-verified');
    expect(
      fixture.commands.filter((command) => command.includes('git clone')),
    ).toHaveLength(clones);
  });

  test('a resumed transaction refuses a workspace whose bytes changed, and keeps it as it is', async () => {
    const fixture = await transactionFixture();
    fixture.behaviour.gates = async () => {
      throw new Error('bun exited 1: a test failed');
    };
    await runCanonicalRelease(fixture.profile, fixture.environment);
    const workspace = path.join(fixture.transactionRoot, 'workspace');
    await writeFile(path.join(workspace, 'stray.txt'), 'changed after the failure\n');
    fixture.behaviour.gates = undefined;
    const resumed = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(resumed).toMatchObject({ status: 'failed', boundary: 'gates-running' });
    if (resumed.status === 'failed') {
      expect(resumed.message).toContain(
        'Transaction workspace no longer verifies as the sealed candidate',
      );
      expect(resumed.message).toContain('bytes changed');
    }
    expect(await readFile(path.join(workspace, 'stray.txt'), 'utf8')).toContain(
      'changed after',
    );
  });

  test('a transaction that stops after publishing resumes from the published version, not from the start', async () => {
    const fixture = await transactionFixture();
    /* An empty smoke log is refused when the receipt reads it: the stop comes after the version is published. */
    fixture.behaviour.logContent = (command) =>
      command === 'run release:smoke' ? '' : `${command}\n`;
    const stopped = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(stopped).toMatchObject({ status: 'failed', boundary: 'version-published' });

    const logs = path.join(fixture.transactionRoot, 'logs');
    const smokeLog = 'smoke passed, rewritten by the operator\n';
    await writeFile(path.join(logs, '3.log'), smokeLog);
    const ran = fixture.commands.length;
    const resumed = await runCanonicalRelease(fixture.profile, fixture.environment);
    if (resumed.status !== 'release-verified') throw new Error(JSON.stringify(resumed));
    const second = fixture.commands.slice(ran);
    /* Nothing before the stop is run again; the tag is recomputed to prove it still names the same bytes. */
    expect(second.some((command) => command.includes('bun '))).toBeFalse();
    expect(second.some((command) => command.includes('git clone'))).toBeFalse();
    expect(second.some((command) => command.includes('git archive'))).toBeFalse();
    expect(second.some((command) => command.includes('git mktag'))).toBeTrue();
    if (resumed.receipt.schemaVersion !== 2) throw new Error('a new receipt is schema 2');
    expect(resumed.receipt.gateEvidence[2]?.logDigest).toBe(
      createHash('sha256').update(smokeLog).digest('hex'),
    );
  });

  test('another controller holding the fence gets the fenced outcome and nothing is run', async () => {
    const fixture = await transactionFixture();
    await requireProcess(['mkdir', '-p', fixture.transactionRoot], fixture.repository);
    const lockFile = path.join(fixture.transactionRoot, 'transaction.lock');
    const held = await withFileFence({
      lockFile,
      action: async () => await runCanonicalRelease(fixture.profile, fixture.environment),
    });
    expect(held).toEqual({
      acquired: true,
      value: { status: 'fenced', version: '1.2.3', channel: 'stable' },
    });
    expect(fixture.commands.some((command) => command.includes('bun '))).toBeFalse();
  });
});

describe('what is checked before anything is built', () => {
  test('a candidate whose commits the discipline refuses fails at the sealed boundary, before a workspace exists', async () => {
    const fixture = await transactionFixture({ commitSubject: 'tweak things' });
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(outcome).toMatchObject({ status: 'failed', boundary: 'candidate-sealed' });
    if (outcome.status === 'failed') {
      expect(outcome.message).toContain('release-commit-discipline');
    }
    expect(fixture.commands.some((command) => command.includes('git clone'))).toBeFalse();
    expect(fixture.commands.some((command) => command.includes('bun '))).toBeFalse();
  });

  test('a missing signing key ends the transaction as identity-incomplete without a clone', async () => {
    const fixture = await transactionFixture();
    await rm(fixture.profile.privateKeyPath);
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(outcome).toMatchObject({
      status: 'identity-incomplete',
      privateKeyPath: fixture.profile.privateKeyPath,
    });
    expect(fixture.commands.some((command) => command.includes('git clone'))).toBeFalse();
  });

  test('a refused headroom stops the transaction before the installation policy is asked', async () => {
    const fixture = await transactionFixture();
    fixture.environment.headroom = async () => {
      fixture.questions.push('headroom');
      throw new Error('release-headroom-insufficient: 2 GiB free, 6 GiB required');
    };
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(outcome).toMatchObject({
      status: 'failed',
      boundary: 'candidate-sealed',
      message: expect.stringContaining('release-headroom-insufficient'),
    });
    expect(fixture.questions).toEqual(['headroom']);
  });

  test('a refusal repeated while the node waits is published once, with its cause', async () => {
    const fixture = await transactionFixture({ publicationIdentity: true });
    fixture.environment.headroom = async () => {
      throw new Error(
        'release-headroom-insufficient: 5.46 GiB available, 6.00 GiB required',
      );
    };
    // Each retry seals the same candidate again, under a new seal time.
    for (const second of [0, 1, 2]) {
      const sealedAt = new Date(
        Date.parse(fixture.profile.sealedAt) + second * 1000,
      ).toISOString();
      const outcome = await runCanonicalRelease(
        { ...fixture.profile, sealedAt },
        fixture.environment,
      );
      expect(outcome).toMatchObject({ status: 'failed', boundary: 'candidate-sealed' });
    }
    const page = await readPublicationRuns({ root: fixture.environment.publicationRoot });
    if (page.status !== 'ok') throw new Error('Expected a readable publication page');
    const failed = page.runs.filter((run) => run.state === 'failed');
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed[0]?.stages)).toContain('release-headroom-insufficient');
  });
});

describe('the post-gate check comes before the signing key is read', () => {
  /*
   * The two failures name different causes, so which one a run reports is the order of
   * the two steps. A gate that leaves a stray file in the workspace and a key that does
   * not match the trust root together would report the key if the key were read first.
   */
  async function mismatchedKey(fixture: Awaited<ReturnType<typeof transactionFixture>>) {
    await rm(fixture.profile.privateKeyPath);
    await generateReleaseOriginIdentity({
      privateKeyPath: fixture.profile.privateKeyPath,
      publicKeyPath: path.join(
        path.dirname(fixture.profile.privateKeyPath),
        'other-public.pem',
      ),
    });
  }

  test('bytes changed by the gates are refused first, whatever the key', async () => {
    const fixture = await transactionFixture();
    await mismatchedKey(fixture);
    fixture.behaviour.gates = async (workspace) => {
      await writeFile(path.join(workspace, 'stray.txt'), 'left by a gate\n');
    };
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(outcome).toMatchObject({ status: 'failed', boundary: 'gates-passed' });
    if (outcome.status === 'failed') {
      expect(outcome.message).toContain('tracked or untracked bytes changed');
      expect(outcome.message).not.toContain('trust root');
    }
  });

  test('with the bytes intact the same key is what is refused', async () => {
    const fixture = await transactionFixture();
    await mismatchedKey(fixture);
    const outcome = await runCanonicalRelease(fixture.profile, fixture.environment);
    expect(outcome).toMatchObject({ status: 'failed', boundary: 'gates-passed' });
    if (outcome.status === 'failed') {
      expect(outcome.message).toContain('does not match the configured trust root');
    }
    expect(fixture.commands.some((command) => command.includes('git mktag'))).toBeFalse();
  });
});
