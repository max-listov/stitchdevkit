import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { unbackedImplementedRows } from '../src/backlog-contract-journal.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { inspectParticipantIdentity } from '../src/participant-identity-audit.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';
import { statedTask } from './fixtures/stated-task.ts';

const tempRoot = temporaryRoots();
const environment = await ownerEnvironment();
const SINCE = '2026-11-20 00:00 +08:00';
const AFTER = '2026-11-24 10:00 +08:00';
const BEFORE = '2026-11-19 10:00 +08:00';
const FUTURE = '2030-01-01 00:00 +08:00';
const UUID = '01a06aa7-3b1e-7d2a-9f10-3c5d2e8a1b64';

function taskDoc(input: {
  stage: string;
  title?: string;
  role?: string;
  address?: string;
  model?: string;
  at?: string;
  extra?: string;
  body?: string;
}): string {
  const modelValue = input.model === undefined ? 'runtime-model.42' : input.model;
  return `---
title: ${input.title ?? 'Example task'}
description: It is broken
status: ${input.stage}
created: ${input.at ?? AFTER}
updated: ${input.at ?? AFTER}
${input.stage === 'done' ? `completed: ${input.at ?? AFTER}\n` : ''}participants:
  - role: ${input.role ?? 'implemented'}
    harness: Example Harness
    model: ${modelValue === '' ? "''" : modelValue}
    address: ${input.address ?? 'peer:worker'}
    at: ${input.at ?? AFTER}
${input.extra ? `${input.extra}\n` : ''}category: improvement
priority: normal
---

${input.body ?? '## Plan\n\n- [ ] Open item.\n'}`;
}

async function createRepo(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('backlog-guards-');
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, statedTask(full, content));
  }
  return root;
}

describe('implemented and done checkbox consistency', () => {
  test('refuses done/ without closed boxes, validates YAML machine blockers strictly, and preserves historical boundary', async () => {
    const root = await createRepo({
      'docs/backlog/done/2026-11-24-done-empty.md': taskDoc({
        stage: 'done',
        role: 'implemented',
        body: '## Why\n\nNo checkboxes at all.\n',
      }),
      'docs/backlog/done/2026-11-24-done-substep-only.md': taskDoc({
        stage: 'done',
        role: 'implemented',
        body: '## Plan\n\n- [ ] Open parent.\n  - [x] Closed child only.\n',
      }),
      'docs/backlog/done/2026-11-24-done-valid.md': taskDoc({
        stage: 'done',
        role: 'implemented',
        body: '## Plan\n\n- [x] Done.\n  Done: verified.\n',
      }),
      'docs/backlog/done/2026-11-24-done-rejected-only.md': taskDoc({
        stage: 'done',
        role: 'authored',
        body: '## Plan\n\n- Rejected: superseded by another approach.\n',
      }),
      /* Taken into work, rolled back by the owner, closed with every item rejected: an outcome, not a lie. */
      'docs/backlog/done/2026-11-24-done-implemented-rejected-only.md': taskDoc({
        stage: 'done',
        role: 'implemented',
        body: '## Plan\n\n- Rejected: built, then rolled back on the owner’s word.\n\n## Acceptance\n\n- Rejected: nothing left to accept after the rollback.\n',
      }),
      'docs/backlog/done/2026-11-24-done-authored-empty.md': taskDoc({
        stage: 'done',
        role: 'authored',
        body: '## Why\n\nClosed without boxes or disposition.\n',
      }),
      'docs/backlog/done/2026-11-19-done-historical.md': taskDoc({
        stage: 'done',
        role: 'implemented',
        at: BEFORE,
        body: '## Why\n\nHistorical record before thresholds.\n',
      }),
      'docs/backlog/planned/2026-11-24-returned-waiting.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra:
          'waiting-on:\n  - who: session\n    address: peer:other\n    what: Wait for upstream fix',
      }),
      'docs/backlog/planned/2026-11-24-returned-depends.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'depends-on: example/other:2026-11-24-dep.md',
      }),
      'docs/backlog/planned/2026-11-24-returned-depends-list.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'depends-on:\n  - example/other:2026-11-24-dep.md',
      }),
      'docs/backlog/planned/2026-11-24-returned-release-req.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: [
          'blocked-by: example/other:2026-11-24-dep.md',
          'release-requirements:',
          '  - task: example/other:2026-11-24-dep.md',
          '    project: other',
          '    registry: npm',
          '    package: example-pkg',
          '    version: 1.0.0',
        ].join('\n'),
      }),
      'docs/backlog/planned/2026-11-24-fake-commas.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'depends-on: ", ,"',
      }),
      'docs/backlog/planned/2026-11-24-unblocked-planned.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
      }),
      'docs/backlog/planned/2026-11-24-fake-empty-brackets.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'depends-on: [ ]',
      }),
      'docs/backlog/planned/2026-11-24-fake-dash-list.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'depends-on: [—]',
      }),
      'docs/backlog/planned/2026-11-24-fake-null.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'depends-on: null',
      }),
      'docs/backlog/planned/2026-11-24-fake-waiting-empty.md': taskDoc({
        stage: 'planned',
        role: 'implemented',
        extra: 'waiting-on: []',
      }),
      'docs/backlog/inbox/2026-11-24-inbox-waiting.md': taskDoc({
        stage: 'inbox',
        role: 'implemented',
        extra:
          'waiting-on:\n  - who: owner\n    what: Inbox never permits unbacked implemented',
      }),
    });

    const report = await inspectBacklogContract({
      root,
      vocabulary: 'en',
      implementedRoleSince: SINCE,
      taskEvidenceSince: SINCE,
    });

    expect(
      report.findings
        .filter((finding) => finding.reason === 'implemented-without-work')
        .map((finding) => path.basename(finding.file))
        .sort(),
    ).toEqual([
      '2026-11-24-done-empty.md',
      '2026-11-24-done-substep-only.md',
      '2026-11-24-fake-commas.md',
      '2026-11-24-fake-dash-list.md',
      '2026-11-24-fake-empty-brackets.md',
      '2026-11-24-fake-null.md',
      '2026-11-24-fake-waiting-empty.md',
      '2026-11-24-inbox-waiting.md',
      '2026-11-24-unblocked-planned.md',
    ]);

    /* Malformed YAML frontmatter never counts as a valid machine blocker in unbackedImplementedRows. */
    expect(
      unbackedImplementedRows({
        participants: [{ role: 'implemented', at: AFTER }],
        stage: 'planned',
        since: SINCE,
        allowBlockedPlannedReturn: true,
        text: '---\ndepends-on: example/other:2026-11-24-dep.md\nbroken: [unclosed\n---\n\n## Plan\n\n- [ ] Open.\n',
        vocabulary: documentVocabulary('en'),
      }),
    ).toEqual([{ index: 0, at: AFTER }]);

    expect(
      report.findings
        .filter((finding) => finding.reason === 'done-without-closed-boxes')
        .map((finding) => path.basename(finding.file))
        .sort(),
    ).toEqual([
      '2026-11-24-done-authored-empty.md',
      '2026-11-24-done-empty.md',
      '2026-11-24-done-substep-only.md',
    ]);

    /* Historical done/ record before thresholds stays clean. */
    expect(
      report.findings.filter((finding) =>
        finding.file.endsWith('2026-11-19-done-historical.md'),
      ),
    ).toEqual([]);

    /* Appending implemented directly in planned/ (even with waiting-on) or done/ (without [x]) refuses. */
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/fixture',
          project: 'fixture',
          policy: 'own-private',
        },
        rules: { implementedRoleSince: SINCE, vocabulary: 'en' },
      }),
    );
    const plannedBlocked = path.join(
      root,
      'docs/backlog/planned/2026-11-24-stamp-refused.md',
    );
    await writeFile(
      plannedBlocked,
      taskDoc({
        stage: 'planned',
        role: 'authored',
        extra: 'waiting-on:\n  - who: owner\n    what: Decide scope',
      }),
    );
    await expect(
      appendParticipant({
        environment,
        file: plannedBlocked,
        fields: {
          role: 'implemented',
          harness: 'Example Harness',
          model: 'runtime-model.42',
          address: 'peer:worker',
        },
      }),
    ).rejects.toThrow('implemented-without-work');

    await expect(
      appendParticipant({
        environment,
        file: path.join(root, 'docs/backlog/done/2026-11-24-done-authored-empty.md'),
        fields: {
          role: 'implemented',
          harness: 'Example Harness',
          model: 'runtime-model.42',
          address: 'peer:worker',
        },
      }),
    ).rejects.toThrow('plan or acceptance box');
  });
});

describe('WIP limit in in-progress/', () => {
  test('enforces sequential WIP, distinguishes part-of and pipeline+order:0 umbrellas, flags excess sequential work ahead of umbrella, ignores foreign part-of and human handoff', async () => {
    const baseFiles: Record<string, string> = {};
    /* Overloaded sequential address: 4 tasks > limit 3 -> flags 4th. */
    for (let index = 1; index <= 4; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-seq-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: 'peer:overloaded',
      });
    }
    /* Exactly 3 tasks -> ok. */
    for (let index = 1; index <= 3; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-ok-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: 'peer:ok',
      });
    }
    /* Coordinator A (part-of umbrella ONLY): 1 umbrella + 4 own -> effective limit 4 -> flags own-4, NOT umbrella! */
    baseFiles['docs/backlog/in-progress/2026-11-24-umbrella-a.md'] = taskDoc({
      stage: 'in-progress',
      title: 'Coordinator A',
      role: 'led',
      address: `host-a:app/${UUID}`,
    });
    for (let index = 1; index <= 4; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-coord-a-own-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: `host-a:app/${UUID}`,
      });
    }
    for (let index = 1; index <= 4; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-worker-a-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: `host-a:app/${UUID}/worker-${index}`,
        extra: 'related:\n  - ref: 2026-11-24-umbrella-a.md\n    relation: part-of',
      });
    }
    /* Coordinator B (pipeline + order:0 umbrella ONLY, no part-of): 1 umbrella + 3 own -> ok (4 <= 4). */
    baseFiles['docs/backlog/in-progress/2026-11-24-umbrella-b.md'] = taskDoc({
      stage: 'in-progress',
      title: 'Coordinator B',
      role: 'led',
      address: 'peer:coord-b',
      extra: 'pipeline: release-wave\norder: 0',
    });
    for (let index = 1; index <= 3; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-coord-b-own-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: 'peer:coord-b',
      });
    }
    baseFiles['docs/backlog/in-progress/2026-11-24-worker-b.md'] = taskDoc({
      stage: 'in-progress',
      address: 'peer:coord-b/worker-1',
      extra: 'pipeline: release-wave\norder: 1',
    });
    /* Foreign-repo part-of with same basename must NOT turn local task into an umbrella. */
    baseFiles['docs/backlog/in-progress/2026-11-24-local-target.md'] = taskDoc({
      stage: 'in-progress',
      address: 'peer:foreign-try',
    });
    for (let index = 1; index <= 3; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-foreign-own-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: 'peer:foreign-try',
      });
    }
    baseFiles['docs/backlog/in-progress/2026-11-24-foreign-child.md'] = taskDoc({
      stage: 'in-progress',
      address: 'peer:other-worker',
      extra:
        'related:\n  - ref: other/repo:2026-11-24-local-target.md\n    relation: part-of',
    });
    /* Human takeover after AI implemented does NOT attribute WIP back to the AI address;
       authored-only tasks do NOT consume WIP slots. */
    for (let index = 1; index <= 3; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-handover-own-${index}.md`] = taskDoc(
        {
          stage: 'in-progress',
          address: 'peer:handed',
        },
      );
    }
    baseFiles['docs/backlog/in-progress/2026-11-24-human-taken.md'] = `---
title: Human took over
description: It is broken
status: in-progress
created: ${AFTER}
updated: ${AFTER}
participants:
  - role: implemented
    harness: Example Harness
    model: runtime-model.42
    address: peer:handed
    at: ${AFTER}
  - role: implemented
    name: Human Owner
    at: ${AFTER}
category: improvement
priority: normal
---

## Plan

- [ ] Active work.
`;
    baseFiles['docs/backlog/in-progress/2026-11-24-authored-only.md'] = taskDoc({
      stage: 'in-progress',
      role: 'authored',
      address: 'peer:handed',
    });

    /* One session signing subagent markers it never declared as delegated is still one executor: 2 own + 2 marked = 4 > 3. */
    for (const [index, address] of [
      'peer:solo',
      'peer:solo',
      'peer:solo/w1',
      'peer:solo/w2',
    ].entries()) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-solo-${index + 1}.md`] = taskDoc({
        stage: 'in-progress',
        address,
      });
    }
    /* A board far over the limit is one finding for its executor, not one per excess task. */
    for (let index = 1; index <= 6; index += 1) {
      baseFiles[`docs/backlog/in-progress/2026-11-24-board-${index}.md`] = taskDoc({
        stage: 'in-progress',
        address: 'peer:board',
      });
    }

    const root = await createRepo(baseFiles);
    /* Undeclared limit: the rule is off, whatever the board holds. */
    const undeclared = await inspectBacklogContract({
      root,
      repositoryKey: 'example/fixture',
    });
    expect(
      undeclared.findings.filter((finding) => finding.reason === 'wip-limit-exceeded'),
    ).toEqual([]);
    const report = await inspectBacklogContract({
      root,
      repositoryKey: 'example/fixture',
      maxInProgressPerAddress: 3,
    });
    expect(
      report.findings.filter((finding) => finding.reason === 'duplicate-frontmatter-key'),
    ).toEqual([]);
    const wip = report.findings.filter(
      (finding) => finding.reason === 'wip-limit-exceeded',
    );
    expect(wip.map((finding) => [finding.token, path.basename(finding.file)])).toEqual([
      [`host-a:app/${UUID}`, '2026-11-24-coord-a-own-4.md'],
      ['peer:board', '2026-11-24-board-4.md'],
      ['peer:foreign-try', '2026-11-24-local-target.md'],
      ['peer:overloaded', '2026-11-24-seq-4.md'],
      ['peer:solo', '2026-11-24-solo-4.md'],
    ]);
    expect(wip.find((finding) => finding.token === 'peer:board')?.hint).toContain(
      'Over the limit: 2026-11-24-board-4.md, 2026-11-24-board-5.md, 2026-11-24-board-6.md',
    );

    /* Custom maxInProgressPerAddress: 2 refuses peer:ok's 3rd task. */
    const stricter = await inspectBacklogContract({
      root,
      repositoryKey: 'example/fixture',
      maxInProgressPerAddress: 2,
    });
    expect(
      stricter.findings
        .filter(
          (finding) =>
            finding.reason === 'wip-limit-exceeded' && finding.token === 'peer:ok',
        )
        .map((finding) => path.basename(finding.file)),
    ).toEqual(['2026-11-24-ok-3.md']);
  });
});

describe('participantModelRequiredSince', () => {
  test('enforces non-empty AI model end-to-end across active, archived, public-source, future threshold and repeatsLastEdit', async () => {
    const text = `---
title: Model test
status: inbox
created: ${BEFORE}
updated: ${AFTER}
participants:
  - role: authored
    harness: Example Harness
    model: ''
    address: peer:one
    at: ${BEFORE}
  - role: edited
    harness: Example Harness
    model: ''
    address: peer:one
    at: ${AFTER}
  - role: validated
    name: Human Reviewer
    at: ${AFTER}
  - role: led
    harness: Example Harness
    model: runtime-model.42
    address: peer:one
    at: ${AFTER}
---
`;
    const audit = inspectParticipantIdentity({
      file: 'docs/backlog/inbox/2026-11-24-model.md',
      text,
      policy: 'own-private',
      since: '2026-10-01 00:00 +08:00',
      modelRequiredSince: SINCE,
    });
    expect(audit.modelRequiredSince).toBe(SINCE);
    expect(
      audit.issues.map((issue) => [issue.entry, issue.field, issue.disposition]),
    ).toEqual([[2, 'model', 'enforced']]);

    /* Public-source policy also enforces non-empty model after threshold. */
    expect(
      inspectParticipantIdentity({
        file: 'docs/backlog/inbox/2026-11-24-public-model.md',
        text: `---\ntitle: Public\nstatus: inbox\nparticipants:\n  - role: edited\n    harness: Example Harness\n    model: ''\n    at: ${AFTER}\n---\n`,
        policy: 'public-source',
        since: '2026-10-01 00:00 +08:00',
        modelRequiredSince: SINCE,
      }).issues.map((issue) => [issue.field, issue.disposition]),
    ).toEqual([['model', 'enforced']]);

    /* Refused without participantIdentitySince in PassportSchema as well as backlog inspection. */
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture' },
        rules: { participantModelRequiredSince: SINCE },
      }).success,
    ).toBe(false);

    /* End-to-end inspectBacklogContract: active inbox -> findings; done/ -> unsettleable; text report names threshold. */
    const repo = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/fixture',
          project: 'fixture',
          policy: 'own-private',
        },
        rules: {
          participantIdentitySince: '2026-10-01 00:00 +08:00',
          participantModelRequiredSince: SINCE,
        },
      }),
      'docs/backlog/inbox/2026-11-24-active-empty.md': taskDoc({
        stage: 'inbox',
        role: 'authored',
        model: '',
      }),
      'docs/backlog/done/2026-11-24-done-empty-model.md': taskDoc({
        stage: 'done',
        role: 'authored',
        model: '',
        body: '## Plan\n\n- [x] Done.\n  Done: ok.\n',
      }),
      'docs/backlog/inbox/2026-11-19-crossing.md': taskDoc({
        stage: 'inbox',
        role: 'edited',
        model: 'runtime-model.42',
        at: BEFORE,
      }),
    });

    const report = await inspectBacklogContract({ root: repo });
    expect(
      report.findings
        .filter((finding) => finding.reason === 'participant-identity')
        .map((finding) => path.basename(finding.file)),
    ).toEqual(['2026-11-24-active-empty.md']);
    expect(
      report.unsettleable
        .filter((finding) => finding.reason === 'participant-identity')
        .map((finding) => path.basename(finding.file)),
    ).toEqual(['2026-11-24-done-empty-model.md']);
    expect(describeBacklogContract(report)).toContain(`non-empty model since ${SINCE}`);

    /* repeatsLastEdit does not collapse across participantModelRequiredSince. */
    const crossingFile = path.join(repo, 'docs/backlog/inbox/2026-11-19-crossing.md');
    const crossingResult = await appendParticipant({
      environment,
      file: crossingFile,
      fields: {
        role: 'edited',
        harness: 'Example Harness',
        model: 'runtime-model.42',
        address: 'peer:worker',
      },
    });
    expect(crossingResult.collapsed).toBeUndefined();

    /* Writer refuses empty model after declared hour and accepts empty model before a future threshold. */
    await expect(
      appendParticipant({
        environment,
        file: crossingFile,
        fields: {
          role: 'edited',
          harness: 'Example Harness',
          model: '',
          address: 'peer:worker',
        },
      }),
    ).rejects.toThrow('participantModelRequiredSince');

    const futureRepo = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/fixture',
          project: 'fixture',
          policy: 'own-private',
        },
        rules: {
          participantIdentitySince: '2026-10-01 00:00 +08:00',
          participantModelRequiredSince: FUTURE,
        },
      }),
      'docs/backlog/inbox/2026-11-24-future.md': taskDoc({
        stage: 'inbox',
        role: 'authored',
      }),
    });
    await appendParticipant({
      environment,
      file: path.join(futureRepo, 'docs/backlog/inbox/2026-11-24-future.md'),
      fields: {
        role: 'edited',
        harness: 'Example Harness',
        model: '',
        address: 'peer:one',
      },
    });
    expect(
      await readFile(
        path.join(futureRepo, 'docs/backlog/inbox/2026-11-24-future.md'),
        'utf8',
      ),
    ).toContain('model: ""');
  });
});

describe('outbox-canonical-path and outbox-private-reference', () => {
  test('solves participant-identity catch-22, exercises every leak pattern, honors recipient policies and shields invalid outbox from --write', async () => {
    /* Schema rejects unmatchable recipient keys with '/' or leading '.'. */
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture' },
        rules: { outboxRecipientPolicies: { 'example/project': 'public-source' } },
      }).success,
    ).toBe(false);
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture' },
        rules: { outboxRecipientPolicies: { '.hidden': 'public-source' } },
      }).success,
    ).toBe(false);

    const syntheticNodeProd = ['ACME', 'PROD'].join('-');
    const syntheticNodeDev = ['ACME', 'DEV'].join('-');
    const syntheticNodeHost = ['ACME', 'NODE'].join('-');
    const syntheticUrlCred = ['https://', 'alice', ':', 's3cr3t', '@'].join('');
    const syntheticRoutingHeader = ['target', '-repo: private-queue'].join('');
    const wrongOutboxContent = '---\ntitle: "Quoted wrong place"\n---\n';
    const root = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/project-dev',
          project: 'project',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'example/project',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
        rules: {
          participantIdentitySince: '2026-10-01 00:00 +08:00',
          outboxRecipientPolicies: {
            'public-consumer': 'public-source',
            'private-peer': 'own-private',
            project: 'own-private',
          },
        },
      }),
      'docs/backlog/planned/2026-11-24-task.md': taskDoc({
        stage: 'planned',
        role: 'authored',
      }),
      'docs/backlog/outbox/consumer/2026-11-24-wrong.md': wrongOutboxContent,
      'docs/outbox/public-consumer/2026-11-24-leaking.md': `---
title: Public draft with every leak on its own line
participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    address: host-a:session-a
    title: Private Session Title
    at: ${AFTER}
---

Linux home: /home/example-user/secret
Root home: /root/private-key
Tilde home: ~/private-config/rules.md
Fleet node: ${syntheticNodeProd}
URL cred: ${syntheticUrlCred}internal.example.invalid/api
Native route: host-a:app/${UUID}
${syntheticRoutingHeader}
Other dev repo: other/service-dev:2026-11-24-x.md
Own private repo: example/project-dev
`,
      'docs/outbox/public-consumer/2026-11-24-clean.md': `---
title: Clean public draft under own-private repo with participantIdentitySince
participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    at: ${AFTER}
---

Safe paths: packages/foo-dev/index.ts, packages/sdk/foo-dev/index.ts, refs/heads/feature-dev, origin/feature-dev, https://github.com/org/my-dev/pull/1, https://example.invalid/Users/guide/intro.
`,
      'docs/outbox/public-consumer/README.md':
        'Leaked note in README: /home/example-user/readme-secret\n',
      'docs/outbox/client-recipient/2026-11-24-client.md': `---
title: Client draft via frontmatter recipient-policy
recipient-policy: client-source
participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    at: ${AFTER}
---

Client leak: ${syntheticNodeDev}
`,
      'docs/outbox/typo-recipient/2026-11-24-bad-policy.md': `---
title: Misspelled recipient-policy
recipient-policy: public
---

Body.
`,
      'docs/outbox/project/2026-11-24-override-private.md': `---
title: Explicit own-private overrides paired source shortName
participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    address: host-a:session-a
    at: ${AFTER}
---

Allowed internal ref: example/project-dev:2026-11-24-task.md
`,
      'docs/outbox/private-peer/2026-11-24-private.md': `---
title: Private draft
participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    address: host-a:session-a
    at: ${AFTER}
---

Internal note referencing example/project-dev:2026-11-24-task.md.
`,
    });

    const report = await inspectBacklogContract({ root });
    expect(
      report.findings
        .filter((finding) => finding.reason === 'outbox-canonical-path')
        .map((finding) => finding.file),
    ).toEqual(['docs/backlog/outbox/consumer/2026-11-24-wrong.md']);

    /* Catch-22 solved: clean public draft has 0 findings even with participantIdentitySince on own-private repo. */
    expect(
      report.findings.filter((finding) => finding.file.endsWith('2026-11-24-clean.md')),
    ).toEqual([]);
    expect(
      report.findings.filter((finding) =>
        finding.file.endsWith('2026-11-24-override-private.md'),
      ),
    ).toEqual([]);
    expect(
      report.findings.filter((finding) => finding.file.endsWith('2026-11-24-private.md')),
    ).toEqual([]);

    /* Every leak detector independently fires on its own line. */
    const leakingTokens = report.findings
      .filter(
        (finding) =>
          finding.reason === 'outbox-private-reference' &&
          finding.file.endsWith('2026-11-24-leaking.md'),
      )
      .map((finding) => finding.token);
    expect(leakingTokens).toEqual([
      'participants.address',
      'participants.title',
      '/home/example-user/secret',
      '/root/private-key',
      '~/private-config/rules.md',
      syntheticNodeProd,
      syntheticUrlCred,
      `host-a:app/${UUID}`,
      'target-repo:',
      'other/service-dev:2026-11-24-x.md',
      'example/project-dev',
    ]);

    /* README.md under public outbox and client-source recipient-policy are both scanned; invalid policy refused. */
    expect(
      report.findings
        .filter((finding) => finding.file === 'docs/outbox/public-consumer/README.md')
        .map((finding) => [finding.reason, finding.token]),
    ).toEqual([['outbox-private-reference', '/home/example-user/readme-secret']]);
    expect(
      report.findings
        .filter((finding) => finding.file.endsWith('2026-11-24-client.md'))
        .map((finding) => [finding.reason, finding.token]),
    ).toEqual([['outbox-private-reference', syntheticNodeDev]]);
    expect(
      report.findings
        .filter((finding) => finding.file.endsWith('2026-11-24-bad-policy.md'))
        .map((finding) => [finding.reason, finding.token]),
    ).toEqual([['invalid-outbox-recipient-policy', 'public']]);

    /* appendParticipant strips private address/title on a public outbox draft inside own-private repo. */
    const cleanDraft = path.join(root, 'docs/outbox/public-consumer/2026-11-24-clean.md');
    await appendParticipant({
      environment,
      file: cleanDraft,
      fields: {
        role: 'edited',
        harness: 'Example Harness',
        model: 'runtime-model.42',
        address: 'host-a:session-a',
        title: 'Must Be Stripped',
      },
    });
    const stampedDraft = await readFile(cleanDraft, 'utf8');
    expect(stampedDraft).toContain('role: edited');
    expect(stampedDraft).not.toContain('host-a:session-a');
    expect(stampedDraft).not.toContain('Must Be Stripped');

    /* repairBacklogContract (--write) never mutates files inside docs/backlog/outbox/. */
    const repaired = await repairBacklogContract({ root, report });
    expect(repaired.written).not.toContain(
      'docs/backlog/outbox/consumer/2026-11-24-wrong.md',
    );
    expect(
      await readFile(
        path.join(root, 'docs/backlog/outbox/consumer/2026-11-24-wrong.md'),
        'utf8',
      ),
    ).toBe(wrongOutboxContent);

    /* Paired public source fallback (shortName and implementation-repository) catches leaks without explicit outboxRecipientPolicies. */
    const pairedRoot = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/project-dev',
          project: 'project',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'example/project',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
      }),
      'docs/outbox/project/2026-11-24-by-short-name.md': `---\ntitle: Matched by paired source short name\n---\n\nLeak: ${syntheticNodeHost}\n`,
      'docs/outbox/upstream/2026-11-24-by-impl-repo.md':
        '---\ntitle: Matched by implementation-repository\nimplementation-repository: example/project\n---\n\nLeak: /root/key\n',
    });
    const pairedReport = await inspectBacklogContract({ root: pairedRoot });
    expect(
      pairedReport.findings
        .filter((finding) => finding.reason === 'outbox-private-reference')
        .map((finding) => [path.basename(finding.file), finding.token])
        .sort(),
    ).toEqual([
      ['2026-11-24-by-impl-repo.md', '/root/key'],
      ['2026-11-24-by-short-name.md', syntheticNodeHost],
    ]);
  });

  test('passes over an empty docs/backlog/outbox/ (Git keeps no empty folder), reports docs/backlog/outbox/README.md once, with consistent unknownStageFolders', async () => {
    const emptyRepo = await createRepo({
      'docs/backlog/planned/2026-11-24-task.md': taskDoc({
        stage: 'planned',
        role: 'authored',
      }),
    });
    /* An empty retired outbox, even with empty recipient folders, is what a clean clone of the same commit never has. */
    await mkdir(path.join(emptyRepo, 'docs/backlog/outbox/recipient'), {
      recursive: true,
    });
    const emptyReport = await inspectBacklogContract({ root: emptyRepo });
    expect(emptyReport.findings).toEqual([]);
    expect(emptyReport.unknownStageFolders).toBe(0);

    const readmeRepo = await createRepo({
      'docs/backlog/planned/2026-11-24-task.md': taskDoc({
        stage: 'planned',
        role: 'authored',
      }),
      'docs/backlog/outbox/README.md': '# Retired outbox\n',
    });
    const readmeReport = await inspectBacklogContract({ root: readmeRepo });
    expect(
      readmeReport.findings
        .filter((finding) => finding.reason === 'outbox-canonical-path')
        .map((finding) => finding.file),
    ).toEqual(['docs/backlog/outbox/README.md']);
    expect(readmeReport.unknownStageFolders).toBe(0);
  });

  test('catches private forge URLs in public outbox drafts while leaving non-URL prefixes and third-party URLs clean', async () => {
    const root = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/project-dev',
          project: 'project',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'example/project',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
        pairedRepos: [
          {
            repositoryId: 'example/internal-hub',
            relation: 'product-companion',
            policy: 'own-private',
          },
        ],
        rules: {
          outboxRecipientPolicies: {
            'public-consumer': 'public-source',
          },
        },
      }),
      'docs/outbox/public-consumer/2026-11-24-forge-leaks.md': [
        '---',
        'title: Forge URL private references',
        '---',
        '',
        'Repo: https://github.com/example/project-dev',
        'Clone: https://github.com/example/project-dev.git',
        'Issue: https://github.com/example/project-dev/issues/42',
        'Blob: https://github.com/example/project-dev/blob/main/docs/plan.md',
        'SSH: ssh://git@github.com/example/project-dev.git',
        'Paired: https://github.com/example/internal-hub/pull/7',
        '',
      ].join('\n'),
      'docs/outbox/public-consumer/2026-11-24-forge-safe.md': [
        '---',
        'title: Safe URL and path controls',
        '---',
        '',
        'Relative prefix: foo/example/project-dev and foo/example/internal-hub',
        'Other owner for paired key: other-example/internal-hub',
        'Other URL owner: https://github.com/other-example/project-dev',
        'Extra segment: https://github.com/foo/example/project-dev',
        'Longer repo name: https://github.com/example/project-dev-fork',
        'Third-party public PR: https://github.com/org/my-dev/pull/1',
        '',
      ].join('\n'),
    });

    const report = await inspectBacklogContract({ root });
    const leakFindings = report.findings
      .filter(
        (finding) =>
          finding.reason === 'outbox-private-reference' &&
          finding.file.endsWith('2026-11-24-forge-leaks.md'),
      )
      .map((finding) => [finding.line, finding.token]);
    expect(leakFindings).toEqual([
      [7, 'example/project-dev'],
      [8, 'example/project-dev'],
      [9, 'example/project-dev'],
      [10, 'example/project-dev'],
      [11, 'example/project-dev'],
      [12, 'example/internal-hub'],
    ]);

    expect(
      report.findings.filter((finding) =>
        finding.file.endsWith('2026-11-24-forge-safe.md'),
      ),
    ).toEqual([]);
  });
});

describe('rawArtifactRegistry roots vs files boundary', () => {
  test('surfaces ignored directory roots explicitly (including trailing slashes) while sealing exact sha256 files only', async () => {
    const raw = 'Captured: docs/backlog/in-progress/2026-11-24-target.md\n';
    const digest = createHash('sha256').update(raw).digest('hex');
    const root = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture' },
        rules: { rawArtifactRegistry: 'data/artifacts.json' },
      }),
      'data/artifacts.json': JSON.stringify({
        schemaVersion: 1,
        roots: ['docs/sources/'],
        files: [{ path: 'docs/sources/batch/sealed.md', sha256: digest }],
      }),
      'docs/sources/batch/sealed.md': raw,
      'docs/backlog/in-progress/2026-11-24-target.md': taskDoc({ stage: 'in-progress' }),
    });

    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
    expect(report.rawArtifactRegistryRootsIgnored).toBe(1);
    expect(describeBacklogContract(report)).toContain(
      '1 declared root(s) are owned by content validation and grant no backlog exemptions',
    );
  });
});
