import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { resolveActorAsync } from '../src/actor/resolve.ts';

const tempRoot = temporaryRoots();

function createThreadsDb(
  dbPath: string,
  options: {
    wal?: boolean;
    columns?: string;
    rows?: Array<{
      id: string;
      name?: string | null;
      title?: string | null;
      first_user_message?: string | null;
      preview?: string | null;
      model?: string | null;
      rollout_path?: string | null;
    }>;
    keepUncheckpointedWal?: boolean;
  } = {},
): Database | null {
  const db = new Database(dbPath);
  if (options.wal) {
    db.run('PRAGMA journal_mode = WAL');
    if (options.keepUncheckpointedWal) {
      db.run('PRAGMA wal_autocheckpoint = 0');
    }
  }
  const cols =
    options.columns ??
    'id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT, preview TEXT, model TEXT, rollout_path TEXT';
  db.run(`CREATE TABLE threads (${cols})`);
  for (const row of options.rows ?? []) {
    const keys = Object.keys(row);
    const placeholders = keys.map(() => '?').join(', ');
    const values = keys.map((key) => Reflect.get(row, key) ?? null);
    db.query(`INSERT INTO threads (${keys.join(', ')}) VALUES (${placeholders})`).run(
      ...values,
    );
  }
  if (options.keepUncheckpointedWal) {
    return db;
  }
  db.close();
  return null;
}

describe('Codex local state actor enrichment', () => {
  test('reads title and model from highest-numbered state_<N>.sqlite including active uncheckpointed WAL and works in both external and StitchMux branches', async () => {
    const root = await tempRoot('actor-codex-sqlite-');
    const codexHome = path.join(root, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    const threadId = '01900000-0000-7000-8000-000000000001';

    // state_5.sqlite has stale values; state_10.sqlite must win by numeric order (10 > 5),
    // and non-matching files like state_99.sqlite.bak must be ignored.
    createThreadsDb(path.join(codexHome, 'state_5.sqlite'), {
      rows: [{ id: threadId, name: 'Stale Thread', model: 'model-old' }],
    });
    await writeFile(path.join(codexHome, 'state_99.sqlite.bak'), 'not a db');

    const walDb = createThreadsDb(path.join(codexHome, 'state_10.sqlite'), {
      wal: true,
      keepUncheckpointedWal: true,
      rows: [
        {
          id: threadId,
          name: 'Workspace Alpha',
          title: 'SECRET PROMPT TITLE',
          first_user_message: 'SECRET USER MESSAGE',
          preview: 'SECRET PREVIEW',
          model: 'synthetic-codex-v2',
        },
      ],
    });
    try {
      expect(await Bun.file(path.join(codexHome, 'state_10.sqlite-wal')).exists()).toBe(
        true,
      );

      // External branch (Codex Desktop outside StitchMux)
      const externalActor = await resolveActorAsync({
        env: { CODEX_HOME: codexHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      });
      expect(externalActor).toEqual({
        kind: 'agent',
        harness: 'Codex',
        model: 'synthetic-codex-v2',
        address: threadId,
        title: 'Workspace Alpha',
      });

      // HOME/.codex fallback when CODEX_HOME is omitted
      const fakeHome = path.join(root, 'user-home');
      await mkdir(path.join(fakeHome, '.codex'), { recursive: true });
      createThreadsDb(path.join(fakeHome, '.codex', 'state_1.sqlite'), {
        rows: [{ id: threadId, name: 'From Home', model: 'home-model' }],
      });
      expect(
        await resolveActorAsync({
          env: { HOME: fakeHome, CODEX_THREAD_ID: threadId },
          isInteractiveTty: false,
        }),
      ).toEqual({
        kind: 'agent',
        harness: 'Codex',
        model: 'home-model',
        address: threadId,
        title: 'From Home',
      });

      // StitchMux branch with partial whois (missing title & model) enriches Codex locally
      const muxActor = await resolveActorAsync({
        env: {
          CODEX_HOME: codexHome,
          CODEX_THREAD_ID: threadId,
          STITCHMUX_SESSION: 'codex-mux-1',
        },
        queryMuxWhois: async () => ({
          harness: 'Codex',
          model: null,
          address: 'node-a:codex-mux-1',
          title: null,
        }),
        isInteractiveTty: false,
      });
      expect(muxActor).toEqual({
        kind: 'agent',
        harness: 'Codex',
        model: 'synthetic-codex-v2',
        address: 'node-a:codex-mux-1',
        title: 'Workspace Alpha',
      });

      // Non-Codex harness under StitchMux never inherits Codex metadata
      const nonCodexMux = await resolveActorAsync({
        env: {
          CODEX_HOME: codexHome,
          CODEX_THREAD_ID: threadId,
          STITCHMUX_SESSION: 'other-session',
        },
        queryMuxWhois: async () => ({
          harness: 'Claude Code',
          model: null,
          address: 'node-a:other-session',
          title: null,
        }),
        isInteractiveTty: false,
      });
      expect(nonCodexMux).toEqual({
        kind: 'agent',
        harness: 'Claude Code',
        model: null,
        address: 'node-a:other-session',
        title: null,
      });
    } finally {
      walDb?.close();
    }
  });

  test('falls back to bounded tail of session_index.jsonl and rollout_path, and handles partial threads schemas', async () => {
    const root = await tempRoot('actor-codex-fallbacks-');
    const codexHome = path.join(root, 'codex-home');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '15');
    await mkdir(sessionsDir, { recursive: true });
    const threadId = '01900000-0000-7000-8000-000000000002';
    const rolloutPath = path.join(sessionsDir, `rollout-${threadId}.jsonl`);

    // SQLite lacks the `model` column and has NULL `name` — must still read `rollout_path` cleanly.
    createThreadsDb(path.join(codexHome, 'state_5.sqlite'), {
      columns:
        'id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT, preview TEXT, rollout_path TEXT',
      rows: [
        {
          id: threadId,
          name: null,
          title: 'NEVER READ PROMPT TITLE',
          first_user_message: 'NEVER READ PROMPT BODY',
          preview: 'NEVER READ PREVIEW',
          rollout_path: rolloutPath,
        },
      ],
    });

    // session_index.jsonl with > 512 KiB leading padding + rename history: last matching record wins.
    const fillerLine = `${JSON.stringify({ id: '01900000-0000-7000-8000-999999999999', thread_name: 'x'.repeat(2048) })}\n`;
    await writeFile(
      path.join(codexHome, 'session_index.jsonl'),
      `${JSON.stringify({ id: threadId, thread_name: 'Too Old Outside Tail' })}\n` +
        fillerLine.repeat(280) +
        `${JSON.stringify({ id: threadId, thread_name: 'First Name' })}\n` +
        'not-json-line\n' +
        `${JSON.stringify({ id: threadId, thread_name: 'Renamed Thread' })}\n`,
    );

    // rollout JSONL with > 512 KiB leading padding and multiple turn_context entries: latest wins.
    const rolloutFiller = `${JSON.stringify({ type: 'event', payload: { pad: 'y'.repeat(2048) } })}\n`;
    await writeFile(
      rolloutPath,
      `${JSON.stringify({ type: 'turn_context', payload: { model: 'model-old' } })}\n` +
        rolloutFiller.repeat(280) +
        `${JSON.stringify({ type: 'turn_context', payload: { model: 'model-tail-rollout' } })}\n`,
    );

    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: codexHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: 'model-tail-rollout',
      address: threadId,
      title: 'Renamed Thread',
    });
  });

  test('enforces privacy allowlist, control-char rejection, symlink/FIFO/traversal refusal, test isolation, and zero-I/O precedence', async () => {
    const root = await tempRoot('actor-codex-security-');
    const threadId = '01900000-0000-7000-8000-000000000003';

    // 1. Privacy negative control: prompt columns never leak when name is empty and session_index is absent.
    const privacyHome = path.join(root, 'privacy-home');
    await mkdir(privacyHome, { recursive: true });
    createThreadsDb(path.join(privacyHome, 'state_5.sqlite'), {
      rows: [
        {
          id: threadId,
          name: '',
          title: 'Private User Prompt',
          first_user_message: 'Secret Credentials Prompt',
          preview: 'Secret Preview',
          model: 'clean-model',
        },
      ],
    });
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: privacyHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: 'clean-model',
      address: threadId,
      title: null,
    });

    // 2. Control chars (\n, \r, \x1b) in name, thread_name, and model are rejected.
    const ctrlHome = path.join(root, 'ctrl-home');
    await mkdir(ctrlHome, { recursive: true });
    createThreadsDb(path.join(ctrlHome, 'state_5.sqlite'), {
      rows: [
        {
          id: threadId,
          name: 'Bad\nTitle',
          model: 'bad\x1b[31mmodel',
        },
      ],
    });
    await writeFile(
      path.join(ctrlHome, 'session_index.jsonl'),
      `${JSON.stringify({ id: threadId, thread_name: 'Also\rBad' })}\n`,
    );
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: ctrlHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: threadId,
      title: null,
    });

    // 3. Rollout path traversal (sessions-evil/, archived_sessions/, symlinked rollout) is refused.
    const travHome = path.join(root, 'traversal-home');
    await mkdir(path.join(travHome, 'sessions'), { recursive: true });
    await mkdir(path.join(travHome, 'sessions-evil'), { recursive: true });
    await mkdir(path.join(travHome, 'archived_sessions'), { recursive: true });
    const evilRollout = path.join(travHome, 'sessions-evil', 'r.jsonl');
    const archivedRollout = path.join(travHome, 'archived_sessions', 'r.jsonl');
    const realInsideRollout = path.join(travHome, 'sessions', 'real.jsonl');
    const symlinkRollout = path.join(travHome, 'sessions', 'link.jsonl');
    const turnLine = `${JSON.stringify({ type: 'turn_context', payload: { model: 'should-not-read' } })}\n`;
    await writeFile(evilRollout, turnLine);
    await writeFile(archivedRollout, turnLine);
    await writeFile(realInsideRollout, turnLine);
    await symlink(realInsideRollout, symlinkRollout);

    for (const [index, badPath] of [
      evilRollout,
      archivedRollout,
      symlinkRollout,
    ].entries()) {
      const subHome = path.join(root, `trav-case-${index}`);
      await mkdir(path.join(subHome, 'sessions'), { recursive: true });
      if (badPath === symlinkRollout) {
        const innerTarget = path.join(subHome, 'sessions', 'target.jsonl');
        const innerLink = path.join(subHome, 'sessions', 'link.jsonl');
        await writeFile(innerTarget, turnLine);
        await symlink(innerTarget, innerLink);
        createThreadsDb(path.join(subHome, 'state_5.sqlite'), {
          rows: [{ id: threadId, name: 'Safe', model: null, rollout_path: innerLink }],
        });
      } else {
        createThreadsDb(path.join(subHome, 'state_5.sqlite'), {
          rows: [{ id: threadId, name: 'Safe', model: null, rollout_path: badPath }],
        });
      }
      expect(
        await resolveActorAsync({
          env: { CODEX_HOME: subHome, CODEX_THREAD_ID: threadId },
          isInteractiveTty: false,
        }),
      ).toEqual({
        kind: 'agent',
        harness: 'Codex',
        model: null,
        address: threadId,
        title: 'Safe',
      });
    }

    // 4. Symlinked state_<N>.sqlite, -wal, -shm and session_index.jsonl are refused fail-open.
    const realDb = path.join(root, 'outside.sqlite');
    createThreadsDb(realDb, {
      rows: [{ id: threadId, name: 'Outside', model: 'outside-model' }],
    });
    const symDbHome = path.join(root, 'sym-db-home');
    await mkdir(symDbHome, { recursive: true });
    await symlink(realDb, path.join(symDbHome, 'state_5.sqlite'));
    const realIndex = path.join(root, 'outside-index.jsonl');
    await writeFile(
      realIndex,
      `${JSON.stringify({ id: threadId, thread_name: 'Outside Index' })}\n`,
    );
    await symlink(realIndex, path.join(symDbHome, 'session_index.jsonl'));
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: symDbHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: threadId,
      title: null,
    });

    // Symlinked -wal companion refuses SQLite open fail-open.
    const symWalHome = path.join(root, 'sym-wal-home');
    await mkdir(symWalHome, { recursive: true });
    const walTargetDb = path.join(symWalHome, 'state_5.sqlite');
    createThreadsDb(walTargetDb, {
      rows: [{ id: threadId, name: 'Has Sym Wal', model: 'sym-wal-model' }],
    });
    const fakeWal = path.join(root, 'outside-wal');
    await writeFile(fakeWal, '');
    await symlink(fakeWal, `${walTargetDb}-wal`);
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: symWalHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: threadId,
      title: null,
    });

    // 5. FIFO at state_5.sqlite and session_index.jsonl fails open without blocking.
    const fifoHome = path.join(root, 'fifo-home');
    await mkdir(fifoHome, { recursive: true });
    await runProcess(['mkfifo', path.join(fifoHome, 'state_5.sqlite')], root);
    await runProcess(['mkfifo', path.join(fifoHome, 'session_index.jsonl')], root);
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: fifoHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: threadId,
      title: null,
    });

    // 6. Corrupt SQLite and SQLITE_BUSY fail open cleanly without throwing.
    const corruptHome = path.join(root, 'corrupt-home');
    await mkdir(corruptHome, { recursive: true });
    await writeFile(path.join(corruptHome, 'state_5.sqlite'), 'not-a-valid-sqlite-file');
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: corruptHome, CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: threadId,
      title: null,
    });

    const busyHome = path.join(root, 'busy-home');
    await mkdir(busyHome, { recursive: true });
    const busyDbPath = path.join(busyHome, 'state_5.sqlite');
    createThreadsDb(busyDbPath, {
      rows: [{ id: threadId, name: 'Busy Name', model: 'busy-model' }],
    });
    const locker = new Database(busyDbPath);
    try {
      locker.run('BEGIN EXCLUSIVE');
      expect(
        await resolveActorAsync({
          env: { CODEX_HOME: busyHome, CODEX_THREAD_ID: threadId },
          isInteractiveTty: false,
        }),
      ).toEqual({
        kind: 'agent',
        harness: 'Codex',
        model: null,
        address: threadId,
        title: null,
      });
    } finally {
      locker.run('ROLLBACK');
      locker.close();
    }

    // 7. Synthetic env without HOME/CODEX_HOME never reads os.homedir()/.codex,
    // and invalid thread IDs with path separators are ignored.
    expect(
      await resolveActorAsync({
        env: { CODEX_THREAD_ID: threadId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: threadId,
      title: null,
    });
    expect(
      await resolveActorAsync({
        env: { CODEX_HOME: privacyHome, CODEX_THREAD_ID: '../escape' },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: '../escape',
      title: null,
    });

    // 8. Precedence & zero I/O short-circuit: explicit DEVKIT_ACTOR_* and STITCHMUX_* win without touching CODEX_HOME.
    expect(
      await resolveActorAsync({
        env: {
          CODEX_HOME: fifoHome,
          CODEX_THREAD_ID: threadId,
          DEVKIT_ACTOR_TITLE: 'Explicit Title',
          DEVKIT_ACTOR_MODEL: 'explicit-model',
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: 'explicit-model',
      address: threadId,
      title: 'Explicit Title',
    });
    expect(
      await resolveActorAsync({
        env: {
          CODEX_HOME: fifoHome,
          CODEX_THREAD_ID: threadId,
          STITCHMUX_TITLE: 'Mux Title',
          STITCHMUX_MODEL: 'mux-model',
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: 'mux-model',
      address: threadId,
      title: 'Mux Title',
    });
  });
});
