import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../../release/src/contract/observation.ts';
import type { EpochBaseline } from '../../release/src/epochs/baseline-contract.ts';
import { openEpoch } from '../../release/src/epochs/open.ts';
import type { EpochNodeClient } from '../../release/src/epochs/remote.ts';
import { parseEpochJournal } from '../../src/epoch-journal.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { inspectEpochJournals } from '../src/epoch-conformance.ts';
import {
  backlogSettingsFromPassport,
  repositoryContentFromPassport,
} from '../src/passport-content.ts';
import {
  conflictingPairedSources,
  repositoryMembersFromPassport,
} from '../src/passport-members.ts';
import { declaredRepositoryPolicy } from '../src/passport-policy.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import { inspectRepositoryContent } from '../src/repository-content.ts';

const tempRoot = temporaryRoots();

const DEV_PASSPORT_INPUT: z.input<typeof PassportSchema> = {
  schemaVersion: 1,
  identity: {
    repositoryId: 'example/app-dev',
    project: 'app',
  },
  layout: {
    surfaces: [{ path: 'docs', classification: 'internal' }],
  },
  rules: {
    vocabulary: 'en',
    documentTimeZone: 'UTC',
    epochParticipantSince: '2026-01-01 00:00 +00:00',
    participantIdentitySince: '2026-01-01 00:00 +00:00',
    participantProjectSince: '2026-01-01 00:00 +00:00',
  },
  source: {
    repositoryId: 'example/app',
    policy: 'public-source',
    documentationRoot: 'docs',
  },
};

describe('declaredRepositoryPolicy', () => {
  test('returns explicit identity.policy, infers own-private for paired workspaces, and returns undefined otherwise', () => {
    expect(
      declaredRepositoryPolicy({
        identity: { policy: 'public-source' },
      }),
    ).toBe('public-source');
    expect(
      declaredRepositoryPolicy({
        identity: { policy: 'own-private' },
        source: { repositoryId: 'example/app', policy: 'public-source' },
      }),
    ).toBe('own-private');
    expect(
      declaredRepositoryPolicy({
        identity: {},
        source: { repositoryId: 'example/app', policy: 'public-source' },
      }),
    ).toBe('own-private');
    expect(declaredRepositoryPolicy({ identity: {} })).toBeUndefined();
  });

  test('private workspace passport omitting identity.policy resolves own-private in passport-content, repository-content, and passport-members', async () => {
    const passport = PassportSchema.parse(DEV_PASSPORT_INPUT);

    const backlogSettings = backlogSettingsFromPassport(passport);
    expect(backlogSettings.participantPolicy).toBe('own-private');

    const contentDeclaration = repositoryContentFromPassport(passport);
    expect(contentDeclaration.policy).toBe('own-private');

    const members = repositoryMembersFromPassport(passport);
    expect(members[0]).toEqual({
      repositoryId: 'example/app-dev',
      role: 'private-workspace',
      policy: 'own-private',
    });

    const conflictingCarrier = PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'example/other-dev', policy: 'own-private' },
      source: {
        repositoryId: 'example/app-dev',
        policy: 'public-source',
        documentationRoot: 'docs',
      },
    });
    expect(conflictingPairedSources([passport, conflictingCarrier])).toEqual([
      'source example/app-dev declares policy own-private while example/other-dev pairs it as public-source; one repository has one policy',
    ]);

    const repoRoot = await tempRoot('passport-policy-content-');
    await mkdir(path.join(repoRoot, 'docs/backlog/inbox'), { recursive: true });
    await writeFile(path.join(repoRoot, 'docs/note.md'), '# Internal\n');
    const receipt = await inspectRepositoryContent({
      root: repoRoot,
      declaration: passport,
    });
    expect(receipt.complete).toBe(true);
    expect(receipt.findings).toEqual([]);
  });

  test('document-stamp resolves own-private for private workspace tasks while preserving external outbox overrides', async () => {
    const repoRoot = await tempRoot('passport-policy-stamp-');
    await mkdir(path.join(repoRoot, 'docs/backlog/inbox'), { recursive: true });
    await mkdir(path.join(repoRoot, 'docs/outbox/app'), { recursive: true });
    await writeFile(
      path.join(repoRoot, '.passport.json'),
      JSON.stringify(DEV_PASSPORT_INPUT, null, 2),
    );

    const taskFile = path.join(repoRoot, 'docs/backlog/inbox/2026-12-04-private-task.md');
    await writeFile(
      taskFile,
      [
        '---',
        'title: Private task',
        'status: inbox',
        'created: 2026-12-04 10:00 +00:00',
        'updated: 2026-12-04 10:00 +00:00',
        '---',
        '',
        'Body.',
        '',
      ].join('\n'),
    );

    await appendParticipant({
      file: taskFile,
      fields: {
        role: 'authored',
        harness: 'codex',
        model: 'gpt-5',
        address: 'node-a:worker',
      },
      now: new Date('2026-12-04T12:00:00Z'),
      environment: null,
    });
    const stampedTask = await readFile(taskFile, 'utf8');
    expect(stampedTask).toContain('address: node-a:worker');
    expect(stampedTask).toContain('project: app');

    const outboxFile = path.join(repoRoot, 'docs/outbox/app/2026-12-04-handoff.md');
    await writeFile(
      outboxFile,
      [
        '---',
        'title: Public handoff',
        'status: inbox',
        'created: 2026-12-04 10:00 +00:00',
        'updated: 2026-12-04 10:00 +00:00',
        '---',
        '',
        'Draft for paired public source.',
        '',
      ].join('\n'),
    );

    await appendParticipant({
      file: outboxFile,
      fields: {
        role: 'authored',
        harness: 'codex',
        model: 'gpt-5',
        address: 'node-a:worker',
      },
      now: new Date('2026-12-04T12:00:00Z'),
      environment: null,
    });
    const stampedOutbox = await readFile(outboxFile, 'utf8');
    expect(stampedOutbox).toContain('harness: codex');
    expect(stampedOutbox).not.toContain('address:');
    expect(stampedOutbox).not.toContain('project:');
  });

  test('epoch-conformance and epochs/open resolve own-private for private workspace passports without identity.policy', async () => {
    const repoRoot = await tempRoot('passport-policy-epochs-');
    const epochsDir = path.join(repoRoot, 'docs/epochs');
    await mkdir(epochsDir, { recursive: true });
    await writeFile(
      path.join(repoRoot, '.passport.json'),
      JSON.stringify(DEV_PASSPORT_INPUT, null, 2),
    );
    await writeFile(
      path.join(epochsDir, '_template-journal.md'),
      [
        '---',
        'title: Epoch {{epochId}}',
        'description: Test journal',
        'status: active',
        'epochId: {{epochId}}',
        'startedAt: {{startedAt}}',
        'releaseSha: {{releaseSha}}',
        'auditNotBefore: {{auditNotBefore}}',
        'cadence: {{cadence}}',
        'scope: {{scope}}',
        '---',
        '',
        '# Epoch `{{epochId}}`',
        '',
        '## Releases',
        '',
        '| SHA | activated | summary |',
        '|---|---|---|',
        '| `{{releaseSha}}` | `{{releaseActivatedAt}}` | active release |',
        '',
        '## Slices',
        '',
      ].join('\n'),
    );

    const servingSha = 'a'.repeat(40);
    const hostTime = '2026-12-04T12:00:00.000Z';
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'app',
      deploymentId: 'production',
      environment: 'production',
    };
    const recorded: { baseline: EpochBaseline | null } = { baseline: null };
    const client: EpochNodeClient = {
      async subject() {
        return {
          schema: 'node-epoch-subject/v1',
          identity,
          releaseSha: servingSha,
          activatedAt: '2026-12-04T10:00:00.000Z',
          hostTime,
        };
      },
      async baseline() {
        return recorded.baseline;
      },
      async writeBaseline(request) {
        const baseline: EpochBaseline = {
          schema: 'epoch-baseline/v1',
          ...request,
          startedAt: hostTime,
          auditNotBefore: '2026-12-06T12:00:00.000Z',
        };
        recorded.baseline = baseline;
        return { schema: 'epoch-open-result/v1', baseline, outcome: 'opened' };
      },
      async previewReset() {
        throw new Error('unused');
      },
      async executeReset() {
        throw new Error('unused');
      },
      async window() {
        throw new Error('unused');
      },
    };

    const output: string[] = [];
    const exitCode = await openEpoch({
      client,
      projectRoot: repoRoot,
      identity,
      journals: [],
      subject: 'production',
      cadence: 'P5D',
      reset: false,
      confirm: undefined,
      probe: undefined,
      participant: 'harness=codex,model=gpt-5,address=node-a:worker',
      environment: null,
      write: (line) => output.push(line),
    });

    expect(exitCode).toBe(0);
    expect(recorded.baseline?.openedBy).toMatchObject({
      role: 'authored',
      event: 'open',
      harness: 'codex',
      model: 'gpt-5',
      address: 'node-a:worker',
      project: 'app',
    });

    const conformance = await inspectEpochJournals({ root: repoRoot });
    expect(conformance.journals).toBe(1);
    expect(conformance.findings).toEqual([]);

    const journalPath = path.join(epochsDir, '2026-12-04-production.md');
    const journalText = await readFile(journalPath, 'utf8');
    await writeFile(journalPath, journalText.replace('    address: node-a:worker\n', ''));
    const missingAddress = await inspectEpochJournals({ root: repoRoot });
    expect(missingAddress.findings.length).toBeGreaterThan(0);
  });

  test('epochs/open validates previous closed epoch journals under inferred own-private policy when identity.policy is omitted', async () => {
    const repoRoot = await tempRoot('passport-policy-previous-epoch-');
    const epochsDir = path.join(repoRoot, 'docs/epochs');
    await mkdir(epochsDir, { recursive: true });
    await writeFile(
      path.join(repoRoot, '.passport.json'),
      JSON.stringify(DEV_PASSPORT_INPUT, null, 2),
    );
    await writeFile(
      path.join(epochsDir, '_template-journal.md'),
      [
        '---',
        'title: Epoch {{epochId}}',
        'description: Test journal',
        'status: active',
        'epochId: {{epochId}}',
        'startedAt: {{startedAt}}',
        'releaseSha: {{releaseSha}}',
        'auditNotBefore: {{auditNotBefore}}',
        'cadence: {{cadence}}',
        'scope: {{scope}}',
        '---',
        '',
        '# Epoch `{{epochId}}`',
        '',
        '## Releases',
        '',
        '| SHA | activated | summary |',
        '|---|---|---|',
        '| `{{releaseSha}}` | `{{releaseActivatedAt}}` | active release |',
        '',
        '## Slices',
        '',
      ].join('\n'),
    );

    const servingSha = 'a'.repeat(40);
    const hostTime = '2026-12-04T12:00:00.000Z';
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'app',
      deploymentId: 'production',
      environment: 'production',
    };
    const recorded: { baseline: EpochBaseline | null } = { baseline: null };
    const client: EpochNodeClient = {
      async subject() {
        return {
          schema: 'node-epoch-subject/v1',
          identity,
          releaseSha: servingSha,
          activatedAt: '2026-12-04T10:00:00.000Z',
          hostTime,
        };
      },
      async baseline() {
        return recorded.baseline;
      },
      async writeBaseline(request) {
        const baseline: EpochBaseline = {
          schema: 'epoch-baseline/v1',
          ...request,
          startedAt: hostTime,
          auditNotBefore: '2026-12-06T12:00:00.000Z',
        };
        recorded.baseline = baseline;
        return { schema: 'epoch-open-result/v1', baseline, outcome: 'opened' };
      },
      async previewReset() {
        throw new Error('unused');
      },
      async executeReset() {
        throw new Error('unused');
      },
      async window() {
        throw new Error('unused');
      },
    };

    const previousCompleteText = [
      '---',
      'title: Epoch production/2026-11-29',
      'description: Previous closed journal',
      'status: closed',
      'epochId: production/2026-11-29',
      'startedAt: 2026-11-29T12:00:00Z',
      `releaseSha: ${servingSha}`,
      'auditNotBefore: 2026-12-01T12:00:00Z',
      'cadence: P5D',
      'scope: logical-boundary',
      'participants:',
      '  - role: authored',
      '    event: open',
      '    harness: codex',
      '    model: gpt-5',
      '    address: node-a:worker',
      '    project: app',
      '    at: 2026-11-29 12:00 +00:00',
      '  - role: authored',
      '    event: close',
      '    harness: codex',
      '    model: gpt-5',
      '    address: node-a:worker',
      '    project: app',
      '    at: 2026-12-03 12:00 +00:00',
      '---',
      '',
      '# Epoch `production/2026-11-29`',
      '',
      '## Epoch summary',
      '',
      'Closed cleanly.',
      '',
    ].join('\n');

    const vocabulary = documentVocabulary('en');
    const previousMissingAddress = parseEpochJournal(
      previousCompleteText.replaceAll('    address: node-a:worker\n', ''),
      '2026-11-29-production.md',
      vocabulary,
    );
    expect(previousMissingAddress.problems).toEqual([]);
    expect(previousMissingAddress.finalRecord).toBe(true);

    // Negative control: own-private policy inferred from paired workspace rejects closed journal missing address.
    await expect(
      openEpoch({
        client,
        projectRoot: repoRoot,
        identity,
        journals: [previousMissingAddress],
        subject: 'production',
        cadence: 'P5D',
        reset: false,
        confirm: undefined,
        probe: undefined,
        participant: 'harness=codex,model=gpt-5,address=node-a:worker',
        environment: null,
        write: () => undefined,
      }),
    ).rejects.toThrow(/invalid or incomplete participant attribution[\s\S]*address/i);

    // Positive control: complete own-private closed journal passes previous-epoch validation and opens next epoch.
    const previousComplete = parseEpochJournal(
      previousCompleteText,
      '2026-11-29-production.md',
      vocabulary,
    );
    expect(previousComplete.problems).toEqual([]);
    expect(previousComplete.finalRecord).toBe(true);

    const exitCode = await openEpoch({
      client,
      projectRoot: repoRoot,
      identity,
      journals: [previousComplete],
      subject: 'production',
      cadence: 'P5D',
      reset: false,
      confirm: undefined,
      probe: undefined,
      participant: 'harness=codex,model=gpt-5,address=node-a:worker',
      environment: null,
      write: () => undefined,
    });
    expect(exitCode).toBe(0);
    expect(recorded.baseline?.epochId).toBe('production/2026-12-04');
  });
});
