import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { participantsOf } from '../src/backlog-contract-journal.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { participantForPolicy, participantSchema } from '../src/participant-identity.ts';
import { inspectParticipantIdentity } from '../src/participant-identity-audit.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import { DEFAULT_FIELD_ORDER } from '../src/repository-layout-schema.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const tempRoot = temporaryRoots();
const environment = await ownerEnvironment();
const CLI = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const SINCE = '2026-11-29 12:00 +08:00';
const BEFORE = '2026-11-29 11:00 +08:00';
const AFTER = '2026-11-29 12:30 +08:00';
const APP_ADDRESS = 'host-a:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64';

async function createRepo(options: {
  policy?: 'own-private' | 'public-source' | 'client-source';
  project?: string;
  rules?: Record<string, unknown>;
  taskContent?: string;
}) {
  const root = await tempRoot('participant-project-');
  const inbox = path.join(root, 'docs/backlog/inbox');
  await mkdir(inbox, { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'owner/sample-repo',
          ...(options.project === undefined ? {} : { project: options.project }),
          policy: options.policy ?? 'own-private',
        },
        rules: {
          vocabulary: 'en',
          ...(options.rules ?? {}),
        },
      },
      null,
      2,
    )}\n`,
  );
  const taskFile = path.join(inbox, '2026-11-29-sample-task.md');
  if (options.taskContent !== undefined) {
    await writeFile(taskFile, options.taskContent);
  }
  return { root, taskFile };
}

describe('participants[].project and DEFAULT_FIELD_ORDER', () => {
  test('places requested-by above participants immediately after completed in DEFAULT_FIELD_ORDER', () => {
    const completedIdx = DEFAULT_FIELD_ORDER.indexOf('completed');
    const requestedByIdx = DEFAULT_FIELD_ORDER.indexOf('requested-by');
    const participantsIdx = DEFAULT_FIELD_ORDER.indexOf('participants');
    expect(completedIdx).toBeGreaterThan(-1);
    expect(requestedByIdx).toBe(completedIdx + 1);
    expect(participantsIdx).toBeGreaterThan(requestedByIdx);
  });

  test('backlog gate flags requested-by placed below participants and repairs it with --write', async () => {
    const misordered = [
      '---',
      'title: Sample task',
      'description: Verify header order.',
      'status: inbox',
      `created: ${AFTER}`,
      `updated: ${AFTER}`,
      'participants:',
      '  - role: authored',
      '    harness: Codex CLI',
      '    model: Model 1',
      '    address: host-a:worker',
      '    project: alpha-project',
      `    at: ${AFTER}`,
      'requested-by: owner/other-repo',
      '---',
      '',
      'Body.',
      '',
    ].join('\n');
    const { root, taskFile } = await createRepo({
      project: 'sample-project',
      taskContent: misordered,
    });
    const check = await inspectBacklogContract({
      root,
      repositoryKey: 'owner/sample-repo',
    });
    expect(
      check.findings.some(
        (finding) =>
          finding.reason === 'field-order' && finding.token.includes('requested-by'),
      ),
    ).toBeTrue();

    await repairBacklogContract({
      root,
      report: check,
    });
    const repaired = await readFile(taskFile, 'utf8');
    expect(repaired.indexOf('requested-by:')).toBeGreaterThan(
      repaired.indexOf('updated:'),
    );
    expect(repaired.indexOf('requested-by:')).toBeLessThan(
      repaired.indexOf('participants:'),
    );
    const afterCheck = await inspectBacklogContract({
      root,
      repositoryKey: 'owner/sample-repo',
    });
    expect(afterCheck.findings.filter((f) => f.reason === 'field-order')).toEqual([]);
  });

  test('stamp --participant auto-populates identity.project from calling checkout and honors --project override', async () => {
    const taskDoc = [
      '---',
      'title: Cross-project task',
      'description: Check project auto-population.',
      'status: inbox',
      `created: ${AFTER}`,
      `updated: ${AFTER}`,
      '---',
      '',
      'Body.',
      '',
    ].join('\n');
    const target = await createRepo({
      project: 'target-project',
      taskContent: taskDoc,
    });
    const caller = await createRepo({ project: 'caller-project' });

    // 1. CLI called from caller checkout auto-populates caller's identity.project.
    const fromCaller = await runProcess(
      [
        process.execPath,
        CLI,
        'stamp',
        '--participant',
        JSON.stringify({
          role: 'authored',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Caller Session',
        }),
        target.taskFile,
      ],
      caller.root,
      { environmentWith: environment },
    );
    expect(fromCaller.exitCode, fromCaller.stderr).toBe(0);

    // 2. Explicit --project overrides caller checkout passport.
    const withOverride = await runProcess(
      [
        process.execPath,
        CLI,
        'stamp',
        '--project',
        'explicit-project',
        '--participant',
        JSON.stringify({
          role: 'handed-over',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: 'host-a:relay',
        }),
        target.taskFile,
      ],
      caller.root,
      { environmentWith: environment },
    );
    expect(withOverride.exitCode, withOverride.stderr).toBe(0);

    // 3. Direct appendParticipant without callerDirectory falls back to document's passport identity.project.
    await appendParticipant({
      file: target.taskFile,
      fields: {
        role: 'edited',
        harness: 'Codex CLI',
        model: 'Model 1',
        address: 'host-a:editor',
      },
      environment,
    });

    const content = await readFile(target.taskFile, 'utf8');
    const frontmatter = content.slice(4, content.indexOf('\n---', 4));
    const entries = participantsOf(frontmatter);
    expect(entries.map((entry) => entry.project)).toEqual([
      'caller-project',
      'explicit-project',
      'target-project',
    ]);

    // 4. Conflicting --project vs project inside --participant is refused.
    const conflict = await runProcess(
      [
        process.execPath,
        CLI,
        'stamp',
        '--project',
        'one-project',
        '--participant',
        JSON.stringify({
          role: 'edited',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: 'host-a:editor',
          project: 'other-project',
        }),
        target.taskFile,
      ],
      caller.root,
      { environmentWith: environment },
    );
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain('participant-project-conflict');

    // 5. --project without --participant is refused with usage exit 2.
    const strayFlag = await runProcess(
      [process.execPath, CLI, 'stamp', '--project', 'x', target.taskFile],
      caller.root,
      { environmentWith: environment },
    );
    expect(strayFlag.exitCode).toBe(2);
  });

  test('strips and refuses project in public-source and client-source policies', () => {
    const nonPrivatePolicies: readonly ('public-source' | 'client-source')[] = [
      'public-source',
      'client-source',
    ];
    for (const policy of nonPrivatePolicies) {
      const sanitized = participantForPolicy(
        {
          role: 'authored',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Private Thread',
          project: 'private-project',
        },
        policy,
        AFTER,
      );
      expect(sanitized.address).toBeUndefined();
      expect(sanitized.title).toBeUndefined();
      expect(sanitized.project).toBeUndefined();

      const leaked = participantSchema(policy).safeParse({
        role: 'authored',
        harness: 'Codex CLI',
        model: 'Model 1',
        project: 'private-project',
        at: AFTER,
      });
      expect(leaked.success).toBeFalse();
      if (!leaked.success) {
        expect(leaked.error.issues[0]?.path).toEqual(['project']);
      }
    }
  });

  test('participantProjectSince enforces project and app-address title after cutoff while preserving pre-cutoff history', async () => {
    // Passport refuses participantProjectSince without participantIdentitySince.
    const invalidPassport = PassportSchema.safeParse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/sample', policy: 'own-private' },
      rules: { participantProjectSince: SINCE },
    });
    expect(invalidPassport.success).toBeFalse();

    const doc = [
      '---',
      'title: Cutoff test task',
      'description: Verify participantProjectSince positive and negative cases.',
      'status: inbox',
      `created: ${BEFORE}`,
      `updated: ${AFTER}`,
      'participants:',
      '  - role: authored',
      '    harness: Codex CLI',
      '    model: Model 1',
      `    address: ${APP_ADDRESS}`,
      `    at: ${BEFORE}`,
      '  - role: edited',
      '    harness: Codex CLI',
      '    model: Model 1',
      `    address: ${APP_ADDRESS}`,
      '    title: Valid App Session',
      '    project: alpha-project',
      `    at: ${AFTER}`,
      '  - role: edited',
      '    harness: Codex CLI',
      '    model: Model 1',
      `    address: ${APP_ADDRESS}`,
      '    title: Missing Project Session',
      `    at: ${AFTER}`,
      '  - role: edited',
      '    harness: Codex CLI',
      '    model: Model 1',
      `    address: ${APP_ADDRESS}`,
      '    project: alpha-project',
      `    at: ${AFTER}`,
      '---',
      '',
      'Body.',
      '',
    ].join('\n');

    const audit = inspectParticipantIdentity({
      file: 'docs/backlog/inbox/2026-11-29-cutoff.md',
      text: doc,
      policy: 'own-private',
      since: SINCE,
      projectSince: SINCE,
    });
    expect(audit.projectSince).toBe(SINCE);
    const enforced = audit.issues.filter((issue) => issue.disposition === 'enforced');
    // Entry 1 (BEFORE) is pre-cutoff -> zero enforced issues!
    // Entry 2 (AFTER, project + title) -> complete!
    // Entry 3 (AFTER, missing project) -> enforced issue on field 'project'!
    // Entry 4 (AFTER, app/<uuid> missing title) -> enforced issue on field 'title'!
    expect(enforced).toEqual([
      expect.objectContaining({ entry: 3, field: 'project', disposition: 'enforced' }),
      expect.objectContaining({ entry: 4, field: 'title', disposition: 'enforced' }),
    ]);

    // End-to-end through inspectBacklogContract with passport rules.
    const { root } = await createRepo({
      project: 'alpha-project',
      rules: {
        participantIdentitySince: SINCE,
        participantProjectSince: SINCE,
      },
      taskContent: doc,
    });
    const report = await inspectBacklogContract({
      root,
      repositoryKey: 'owner/sample-repo',
    });
    const identityTokens = report.findings
      .filter((finding) => finding.reason === 'participant-identity')
      .map((finding) => finding.token);
    expect(identityTokens).toEqual(['participants[3].project', 'participants[4].title']);
    expect(describeBacklogContract(report)).toContain(`project since ${SINCE}`);
  });

  test('does not inherit target project when caller passport omits identity.project, parses JSONC, strips public CLI stamps, and blocks outbox project leaks', async () => {
    const taskDoc = [
      '---',
      'title: Cross-project guard',
      'description: Verify caller passport isolation and outbox leaks.',
      'status: inbox',
      `created: ${AFTER}`,
      `updated: ${AFTER}`,
      '---',
      '',
      'Body.',
      '',
    ].join('\n');
    const target = await createRepo({
      project: 'target-project',
      taskContent: taskDoc,
    });
    // Caller repo with JSONC passport omitting identity.project -> must NOT inherit target-project.
    const callerWithoutProject = await createRepo({});
    await writeFile(
      path.join(callerWithoutProject.root, '.passport.json'),
      `{\n  // single-repo caller without identity.project\n  "schemaVersion": 1,\n  "identity": { "repositoryId": "owner/caller-only", "policy": "own-private" }\n}\n`,
    );
    await appendParticipant({
      file: target.taskFile,
      fields: {
        role: 'edited',
        harness: 'Codex CLI',
        model: 'Model 1',
        address: 'host-a:caller',
      },
      callerDirectory: callerWithoutProject.root,
      environment,
    });
    // Caller repo with JSONC comments AND identity.project -> reads caller project cleanly.
    const callerJsonc = await createRepo({});
    await writeFile(
      path.join(callerJsonc.root, '.passport.json'),
      `{\n  /* jsonc comment */\n  "schemaVersion": 1,\n  "identity": { "repositoryId": "owner/caller-jsonc", "project": "jsonc-project", "policy": "own-private" }\n}\n`,
    );
    await appendParticipant({
      file: target.taskFile,
      fields: {
        role: 'edited',
        harness: 'Codex CLI',
        model: 'Model 1',
        address: 'host-a:caller',
      },
      callerDirectory: callerJsonc.root,
      environment,
    });
    const stampedText = await readFile(target.taskFile, 'utf8');
    const stampedEntries = participantsOf(
      stampedText.slice(4, stampedText.indexOf('\n---', 4)),
    );
    // Changing project from '' to 'jsonc-project' must NOT collapse repeatsLastEdit.
    expect(stampedEntries.map((entry) => entry.project)).toEqual(['', 'jsonc-project']);

    // Whitespace-only project produces exactly one project issue (no duplicate error).
    const blankProject = participantSchema('own-private', {
      requireProject: true,
    }).safeParse({
      role: 'edited',
      harness: 'Codex CLI',
      model: 'Model 1',
      address: APP_ADDRESS,
      title: 'Session',
      project: '   ',
      at: AFTER,
    });
    expect(blankProject.success).toBeFalse();
    if (!blankProject.success) {
      expect(blankProject.error.issues.map((issue) => issue.path)).toEqual([['project']]);
    }

    // Public-source stamp CLI with --project strips address, title and project.
    const publicRepo = await createRepo({
      policy: 'public-source',
      taskContent: taskDoc,
    });
    const publicStamp = await runProcess(
      [
        process.execPath,
        CLI,
        'stamp',
        '--project',
        'secret-project',
        '--participant',
        JSON.stringify({
          role: 'authored',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Secret Thread',
        }),
        publicRepo.taskFile,
      ],
      publicRepo.root,
      { environmentWith: environment },
    );
    expect(publicStamp.exitCode, publicStamp.stderr).toBe(0);
    const publicContent = await readFile(publicRepo.taskFile, 'utf8');
    expect(publicContent).not.toContain('secret-project');
    expect(publicContent).not.toContain(APP_ADDRESS);
    expect(publicContent).not.toContain('Secret Thread');

    // Outbox draft targeting a public-source recipient with participants[].project is refused.
    const outboxRoot = await createRepo({
      policy: 'own-private',
      project: 'private-hub',
    });
    const outboxDir = path.join(outboxRoot.root, 'docs/outbox/public-target');
    await mkdir(outboxDir, { recursive: true });
    await writeFile(
      path.join(outboxDir, '2026-11-29-public-note.md'),
      [
        '---',
        'title: Public handoff',
        'recipient-policy: public-source',
        `created: ${AFTER}`,
        'participants:',
        '  - role: authored',
        '    harness: Codex CLI',
        '    model: Model 1',
        '    project: secret-project',
        `    at: ${AFTER}`,
        '---',
        '',
        'Clean public body.',
        '',
      ].join('\n'),
    );
    const outboxReport = await inspectBacklogContract({
      root: outboxRoot.root,
      repositoryKey: 'owner/sample-repo',
    });
    expect(
      outboxReport.findings.some(
        (finding) =>
          finding.reason === 'outbox-private-reference' &&
          finding.token === 'participants.project',
      ),
    ).toBeTrue();
  });
});
