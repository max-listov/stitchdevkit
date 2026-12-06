import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { ReleaseTransitionSchema } from '../../src/release-transition.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import type { ReleaseUnit } from '../src/release/unit-contract.ts';
import { readReleasePublicSummary } from '../src/transports/release-public-summary.ts';
import { concludeReleaseTransition } from '../src/transports/release-transition-conclude.ts';
import { deliverReleaseTransition } from '../src/transports/release-transition-delivery.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

import {
  PRIVATE_SUMMARY_CONTROL,
  PUBLIC_SUMMARY,
  publicSummaryFixture,
  TRANSITION_DIRECTORY,
} from './fixtures/public-summary.ts';

/** This file proves the public summary of a named release; the gate admission of naming is proved where it is wired. */
const admitEverySource = async (_sources: readonly string[]) => {};

test('public selection survives config normalization and reads the exact commit, never HEAD or body', async () => {
  const fixture = await publicSummaryFixture();
  expect(fixture.config.releaseTransition?.publicSummary).toBe('commit-subject');
  const summary = await readReleasePublicSummary(fixture);
  expect(summary).toEqual({
    status: 'available',
    text: PUBLIC_SUMMARY,
    source: { kind: 'commit-subject', sha: fixture.sha },
  });
  expect(JSON.stringify(summary)).not.toContain(PRIVATE_SUMMARY_CONTROL);
});

test('unselected, deliberately absent and unreadable summaries remain three distinct facts', async () => {
  const fixture = await publicSummaryFixture();
  expect(
    await readReleasePublicSummary({
      ...fixture,
      config: {
        ...fixture.config,
        releaseTransition: { stateDirectory: TRANSITION_DIRECTORY },
      },
    }),
  ).toEqual({ status: 'unavailable', reason: 'not-declared' });
  expect(
    await readReleasePublicSummary({
      ...fixture,
      sha: 'not-a-commit',
      config: {
        ...fixture.config,
        releaseTransition: {
          stateDirectory: TRANSITION_DIRECTORY,
          publicSummary: 'none',
        },
      },
    }),
  ).toEqual({ status: 'none' });
  expect(await readReleasePublicSummary({ ...fixture, sha: 'f'.repeat(40) })).toEqual({
    status: 'unavailable',
    reason: 'source-unavailable',
  });
  expect(await readReleasePublicSummary({ ...fixture, sha: '--all' })).toEqual({
    status: 'unavailable',
    reason: 'invalid-source',
  });
  const unavailable = await readReleasePublicSummary({
    ...fixture,
    config: {
      ...fixture.config,
      projectRoot: path.join(fixture.root, PRIVATE_SUMMARY_CONTROL),
    },
  });
  expect(unavailable).toEqual({ status: 'unavailable', reason: 'source-unavailable' });
  expect(JSON.stringify(unavailable)).not.toContain(PRIVATE_SUMMARY_CONTROL);
});

test('empty or nonpublic control text is unavailable instead of a fabricated client summary', async () => {
  const fixture = await publicSummaryFixture();
  for (const subject of ['', 'x'.repeat(513), 'unsafe\u001b[31m']) {
    await git(
      fixture.projectRoot,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '--allow-empty-message',
      '--cleanup=verbatim',
      '-m',
      subject,
    );
    const sha = await git(fixture.projectRoot, 'rev-parse', 'HEAD');
    expect(await readReleasePublicSummary({ ...fixture, sha })).toEqual({
      status: 'unavailable',
      reason: 'invalid-source',
    });
  }
});

for (const kind of ['full', 'selective', 'failed', 'no-op', 'rollback']) {
  test(`${kind} producer delivers the public summary and gives the hook the identical transition`, async () => {
    const fixture = await publicSummaryFixture();
    const invocationId = randomUUID();
    await mkdir(path.join(fixture.runtimeRoot, 'releases', fixture.sha), {
      recursive: true,
    });
    await rm(path.join(fixture.runtimeRoot, 'current'), { force: true });
    await symlink(
      path.join('releases', fixture.sha),
      path.join(fixture.runtimeRoot, 'current'),
    );
    const failed = failedReleaseResult({
      command: kind === 'rollback' ? 'rollback' : 'deploy',
      sha: fixture.sha,
      transport: 'direct',
      startedAt: new Date(),
      error: new Error(PRIVATE_SUMMARY_CONTROL),
      invocationId,
    });
    const heard: unknown[] = [];
    const result = await concludeReleaseTransition({
      config: fixture.config,
      result: {
        ...failed,
        status: kind === 'failed' ? 'failed' : kind === 'no-op' ? 'no-op' : 'succeeded',
        processActions: {
          api: 'reconcile',
          web: kind === 'selective' ? 'skip' : 'reconcile',
        },
      },
      servingBefore: 'a'.repeat(40),
      executables: fixture.executables,
      terminal: (_result, transition) => {
        heard.push(transition);
      },
    });
    const file = path.join(
      fixture.runtimeRoot,
      'state',
      TRANSITION_DIRECTORY,
      `${invocationId}.json`,
    );
    const delivered = ReleaseTransitionSchema.parse(
      JSON.parse(await readFile(file, 'utf8')),
    );
    expect(delivered.schema).toBe('release-transition/v4');
    expect(delivered.summary).toEqual(
      kind === 'failed'
        ? { status: 'unavailable', reason: 'source-unavailable' }
        : {
            status: 'available',
            text: PUBLIC_SUMMARY,
            source: { kind: 'commit-subject', sha: fixture.sha },
          },
    );
    expect(JSON.stringify(delivered)).not.toContain(PRIVATE_SUMMARY_CONTROL);
    expect(heard).toEqual([delivered]);
    expect(result.transition).toEqual(delivered);
    expect(
      (
        await deliverReleaseTransition({
          config: fixture.config,
          directory: TRANSITION_DIRECTORY,
          transition: delivered,
          executables: fixture.executables,
        })
      ).status,
    ).toBe('replayed');
    await expect(
      deliverReleaseTransition({
        config: fixture.config,
        directory: TRANSITION_DIRECTORY,
        transition: { ...delivered, summary: { status: 'none' } },
        executables: fixture.executables,
      }),
    ).rejects.toThrow('release-transition-conflict');
    const { summary: _summary, ...without } = delivered;
    expect(ReleaseTransitionSchema.safeParse(without).success).toBe(false);
    expect(
      ReleaseTransitionSchema.safeParse({ ...delivered, schema: 'release-transition/v2' })
        .success,
    ).toBe(false);
  });
}

for (const kind of ['full', 'selective', 'calendar'])
  test(`a real packed ${kind} release delivers a summary selected from its committed source`, async () => {
    const fixture = await createLoopbackDeployFixture();
    let releaseSha = fixture.sha;
    if (kind === 'calendar') {
      const unit: ReleaseUnit = {
        id: 'fixture',
        kind: 'application',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['scripts'],
        targets: ['production'],
        members: [],
        versionStrategy: { kind: 'calendar', timeZone: 'Asia/Novosibirsk' },
      };
      const existingManifest: unknown = JSON.parse(
        await readFile(path.join(fixture.projectRoot, 'package.json'), 'utf8'),
      );
      if (typeof existingManifest !== 'object' || existingManifest === null) {
        throw new Error('fixture package.json must be a JSON object');
      }
      await Bun.write(
        path.join(fixture.projectRoot, 'package.json'),
        JSON.stringify({
          ...existingManifest,
          version: '2026.10.23.1',
          release: { kind: 'patch', audience: [], migration: '' },
        }),
      );
      await Bun.write(
        path.join(fixture.projectRoot, 'CHANGELOG.md'),
        '# Changelog\n\n## 2026.10.23.1\n\nFirst delivery of the fixture.\n\n- First delivery.\n',
      );
      await git(fixture.projectRoot, 'add', 'package.json', 'CHANGELOG.md');
      await git(
        fixture.projectRoot,
        'commit',
        '-m',
        'chore(release): version fixture 2026.10.23.1',
      );
      await prepareProductReleaseVersion({
        repositoryRoot: fixture.projectRoot,
        branch: 'main',
        admitNaming: admitEverySource,
        unit,
      });
      await Bun.write(
        path.join(fixture.projectRoot, 'CHANGELOG.md'),
        '# Changelog\n\n## Unreleased\n\nBooking dates are easier to find.\n\n- Booking dates are easier to find.\n',
      );
      await Bun.write(
        path.join(fixture.projectRoot, 'scripts/public-work.ts'),
        'export const publicWork = true;\n',
      );
      await git(fixture.projectRoot, 'add', 'CHANGELOG.md', 'scripts/public-work.ts');
      await git(
        fixture.projectRoot,
        'commit',
        '-m',
        PUBLIC_SUMMARY,
        '-m',
        PRIVATE_SUMMARY_CONTROL,
      );
      releaseSha = (
        await prepareProductReleaseVersion({
          repositoryRoot: fixture.projectRoot,
          branch: 'main',
          admitNaming: admitEverySource,
          unit,
        })
      ).sha;
    }
    const invocationId = randomUUID();
    const subject = await git(
      fixture.projectRoot,
      'show',
      '-s',
      '--format=%s',
      releaseSha,
    );
    const config = defineReleaseDeployConfig({
      ...fixture.config,
      releaseTransition: {
        stateDirectory: TRANSITION_DIRECTORY,
        publicSummary: 'commit-subject',
      },
    });
    const result = await executeDeployTransport({
      config,
      sha: releaseSha,
      invocationId,
      activeSha: null,
      plan: { ...loopbackReleasePlan, kind: kind === 'full' ? 'full' : 'selective' },
      mode: 'direct',
      startedAt: new Date(),
      orchestration: [],
      executables: fixture.executables,
    });
    expect(result.status).toBe('succeeded');
    const concluded = await concludeReleaseTransition({
      config,
      result,
      servingBefore: null,
      executables: fixture.executables,
    });
    expect(concluded.observers?.transition.status).toBe('delivered');
    const file = path.join(
      fixture.runtimeRoot,
      'state',
      TRANSITION_DIRECTORY,
      `${invocationId}.json`,
    );
    expect(
      ReleaseTransitionSchema.parse(JSON.parse(await readFile(file, 'utf8'))).summary,
    ).toEqual({
      status: 'available',
      text: subject,
      source: { kind: 'commit-subject', sha: releaseSha },
    });
  }, 120_000);
