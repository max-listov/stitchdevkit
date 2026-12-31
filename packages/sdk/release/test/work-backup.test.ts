import { describe, expect, test } from 'bun:test';
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { BACKUP_USAGE, runBackupCli } from '../src/work-backup/cli.ts';
import {
  DevkitBackupOutputSchema,
  type WorkBackupSetting,
} from '../src/work-backup/contract.ts';
import { WorkBackupRefusal } from '../src/work-backup/refusal.ts';
import { restoreSnapshot } from '../src/work-backup/restore.ts';
import { secretByName } from '../src/work-backup/secrets.ts';
import { type SnapshotInput, takeSnapshot } from '../src/work-backup/snapshot.ts';
import { readStatus } from '../src/work-backup/status.ts';

const roots = temporaryRoots();
const packed = testRequiring(
  missingFrom(needs.command('age'), needs.command('age-keygen'), needs.command('zstd')),
);
const HOUR = 3_600_000;
const START = Date.UTC(2030, 0, 1, 10);
const hour = (count: number) => () => new Date(START + count * HOUR);

async function digest(file: string): Promise<string> {
  return new Bun.CryptoHasher('sha256').update(await readFile(file)).digest('hex');
}

async function write(root: string, file: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), text);
}

/** A machine: projects, a key, a store, and its state. */
async function machine() {
  const home = await roots('devkit-work-backup-');
  const root = path.join(home, 'projects');
  const key = path.join(home, 'key.txt');
  await mkdir(root);
  await requireProcess(['age-keygen', '-o', key], home);
  const setting: WorkBackupSetting = {
    store: path.join(home, 'store'),
    key,
    quotaGb: 1,
    keepFreeGb: 0,
    folderGb: 1,
  };
  const input: SnapshotInput = {
    setting,
    leaveOut: {},
    root,
    stateFolder: path.join(home, 'state'),
    now: hour(0),
    awake: async () => 0,
  };
  return { home, root, key, setting, input };
}

/** A published repository: its remote has everything that is committed here. */
async function published(home: string, root: string, name: string): Promise<string> {
  const directory = path.join(root, name);
  const remote = path.join(home, 'remotes', `${name}.git`);
  await mkdir(remote, { recursive: true });
  await git(remote, 'init', '--quiet', '--bare');
  await mkdir(directory, { recursive: true });
  await git(directory, 'init', '--quiet', '--initial-branch=main');
  await write(directory, 'kept.txt', 'kept\n');
  await write(directory, 'changed.txt', 'before\n');
  await write(directory, 'removed.txt', 'removed\n');
  await write(directory, '.gitignore', 'node_modules\n');
  await git(directory, 'add', '.');
  await commit(directory, 'first');
  await git(directory, 'remote', 'add', 'origin', remote);
  await git(directory, 'push', '--quiet', '-u', 'origin', 'main');
  /* An address a clone could have; nothing here asks it for anything. */
  await git(
    directory,
    'remote',
    'set-url',
    'origin',
    ['https://name', `word@example.invalid/${name}.git`].join(':'),
  );
  return directory;
}

async function gitFolderState(directory: string): Promise<string> {
  const lines: string[] = [];
  for (const file of (
    await readdir(path.join(directory, '.git'), { recursive: true })
  ).sort()) {
    const at = path.join(directory, '.git', file);
    const found = await stat(at);
    lines.push(
      `${file} ${found.mtimeMs} ${found.isFile() ? await digest(at) : 'directory'}`,
    );
  }
  return lines.join('\n');
}

const refusal = async (work: Promise<unknown>): Promise<string | null> => {
  try {
    await work;
    return null;
  } catch (error) {
    if (error instanceof WorkBackupRefusal) return error.code;
    throw error;
  }
};

describe('a copy of the unpublished work', () => {
  packed(
    'brings back every changed file, commit and stash, and leaves the repository as it was',
    async () => {
      const { home, root, key, setting, input } = await machine();
      const app = await published(home, root, 'app');
      await write(app, 'stashed.txt', 'older stash\n');
      await git(app, 'add', 'stashed.txt');
      await git(app, '-c', 'user.name=f', '-c', 'user.email=f@x.invalid', 'stash');
      await write(app, 'stashed.txt', 'newer stash\n');
      await git(app, 'add', 'stashed.txt');
      await git(app, '-c', 'user.name=f', '-c', 'user.email=f@x.invalid', 'stash');
      await write(app, 'committed.txt', 'not pushed\n');
      await git(app, 'add', 'committed.txt');
      await commit(app, 'second');
      const head = await git(app, 'rev-parse', 'HEAD');
      const stashes = (await git(app, 'stash', 'list', '--format=%H')).split('\n');
      await write(app, 'changed.txt', 'after\n');
      await write(app, 'новый файл.txt', 'новое\n');
      await write(app, 'bin/run', '#!/bin/sh\n');
      await chmod(path.join(app, 'bin/run'), 0o755);
      await symlink('kept.txt', path.join(app, 'link'));
      await rm(path.join(app, 'removed.txt'));
      /* A stale stat makes an ordinary `git status` write the index again. */
      await utimes(path.join(app, 'kept.txt'), new Date(START), new Date(START));

      await write(root, 'notes/deep/idea.md', 'an idea\n');
      await write(root, 'notes/node_modules/lib/index.js', 'made again\n');
      await write(root, 'loose.txt', 'loose\n');
      const local = path.join(root, 'group', 'local');
      await mkdir(local, { recursive: true });
      await git(local, 'init', '--quiet', '--initial-branch=main');
      await write(local, 'only-here.txt', 'only here\n');
      await git(local, 'add', '.');
      await commit(local, 'only here');

      const before = await gitFolderState(app);
      const saved = await takeSnapshot(input);
      expect(await gitFolderState(app)).toBe(before);
      expect(saved).toMatchObject({ outcome: 'saved', unread: [], leftOut: [] });

      const into = path.join(home, 'back');
      const back = await restoreSnapshot({ store: setting.store, key, into });
      expect(back.withCommits.toSorted()).toEqual(['app', 'group/local']);
      for (const file of [
        'app/changed.txt',
        'app/новый файл.txt',
        'app/bin/run',
        'notes/deep/idea.md',
        'loose.txt',
        'group/local/only-here.txt',
      ])
        expect(await digest(path.join(into, file))).toBe(
          await digest(path.join(root, file)),
        );
      expect((await lstat(path.join(into, 'app/bin/run'))).mode & 0o777).toBe(0o755);
      expect(await readlink(path.join(into, 'app/link'))).toBe('kept.txt');
      /* What the remote or a tool has is not copied. */
      expect((await readdir(path.join(into, 'app'))).sort()).toEqual(
        ['bin', 'changed.txt', 'link', 'новый файл.txt'].sort(),
      );
      expect(await readdir(path.join(into, 'notes'))).toEqual(['deep']);

      const beside = path.join(into, '.work-backup/app');
      expect(
        JSON.parse(await readFile(path.join(beside, 'repository.json'), 'utf8')),
      ).toMatchObject({
        remote: 'https://example.invalid/app.git',
        branch: 'main',
        head,
        deleted: ['removed.txt'],
        stashes,
      });
      /* The bundle gives the commits to a fresh clone of what was published. */
      const clone = path.join(home, 'clone');
      await git(home, 'clone', '--quiet', path.join(home, 'remotes/app.git'), clone);
      await git(
        clone,
        'fetch',
        '--quiet',
        path.join(beside, 'commits.bundle'),
        'refs/heads/main:refs/heads/back',
        'refs/stash:refs/heads/stash',
        ...stashes.slice(1),
      );
      expect(await git(clone, 'rev-parse', 'back')).toBe(head);
      expect(await git(clone, 'show', `${stashes[0]}:stashed.txt`)).toBe('newer stash');
      expect(await git(clone, 'show', `${stashes[1]}:stashed.txt`)).toBe('older stash');
    },
  );

  packed(
    'adds nothing for an unchanged hour and one file for a changed one',
    async () => {
      const { home, root, key, setting, input } = await machine();
      await write(root, 'notes/a.txt', 'a'.repeat(50_000));
      await write(root, 'notes/b.txt', 'b\n');
      const first = await takeSnapshot(input);
      const again = await takeSnapshot({ ...input, now: hour(1) });
      expect(again).toMatchObject({
        outcome: 'unchanged',
        snapshot: first.snapshot,
        added: { files: 0, bytes: 0 },
      });
      const mark = JSON.parse(
        await readFile(path.join(setting.store, 'last-success'), 'utf8'),
      );
      expect(mark.at).toBe(hour(1)().toISOString());

      await write(root, 'notes/b.txt', 'changed\n');
      const third = await takeSnapshot({ ...input, now: hour(2) });
      expect(third).toMatchObject({ outcome: 'saved', added: { files: 1 } });

      /* Each hour is still there as it was. */
      for (const [snapshot, text] of [
        [first.snapshot, 'b\n'],
        [third.snapshot, 'changed\n'],
      ] as const) {
        const into = path.join(home, `back-${snapshot}`);
        await restoreSnapshot({
          store: setting.store,
          key,
          into,
          snapshot: snapshot ?? undefined,
        });
        expect(await readFile(path.join(into, 'notes/b.txt'), 'utf8')).toBe(text);
        expect(await readFile(path.join(into, 'notes/a.txt'), 'utf8')).toHaveLength(
          50_000,
        );
      }
    },
  );

  packed('names a secret and a folder left out, and holds neither', async () => {
    const { home, root, key, setting, input } = await machine();
    const app = await published(home, root, 'app');
    await write(app, '.env.local', 'TOKEN=hidden\n');
    await write(app, '.env.example', 'TOKEN=\n');
    await write(app, 'config/server.pem', 'hidden\n');
    await write(root, 'notes/.ssh/id_ed25519', 'hidden\n');
    await write(root, 'notes/text.md', 'text\n');
    await write(root, 'big/data.bin', 'data\n');
    /* It would fail the copy if anything tried to open it. */
    const saved = await takeSnapshot({ ...input, leaveOut: { big: 'made by a tool' } });
    expect(saved.outcome).toBe('saved');
    expect(saved.leftOut.map(({ path: file, why }) => `${why} ${file}`).sort()).toEqual([
      'by-setting big',
      'secret app/.env.local',
      'secret app/config/server.pem',
      'secret notes/.ssh/',
    ]);
    const into = path.join(home, 'back');
    await restoreSnapshot({ store: setting.store, key, into });
    expect((await readdir(into, { recursive: true })).sort()).toEqual(
      [
        '.work-backup',
        '.work-backup/app',
        '.work-backup/app/repository.json',
        'app',
        'app/.env.example',
        'notes',
        'notes/text.md',
      ].sort(),
    );
  });

  packed('opens for no other key and writes nothing then', async () => {
    const { home, root, setting, input } = await machine();
    await write(root, 'notes/a.txt', 'plain words\n');
    await takeSnapshot(input);
    const other = path.join(home, 'other.txt');
    await requireProcess(['age-keygen', '-o', other], home);
    const into = path.join(home, 'back');
    expect(
      await refusal(restoreSnapshot({ store: setting.store, key: other, into })),
    ).toBe('work-backup-key-unusable');
    expect(await Bun.file(into).exists()).toBe(false);
    for (const file of await readdir(setting.store, { recursive: true })) {
      const at = path.join(setting.store, file);
      if ((await stat(at)).isFile() && file !== 'last-success')
        expect((await readFile(at, 'latin1')).slice(0, 21)).toBe('age-encryption.org/v1');
    }
  });

  packed('refuses without room and leaves the last success as it was', async () => {
    const { root, setting, input } = await machine();
    await write(root, 'notes/a.txt', 'a\n');
    await takeSnapshot(input);
    const mark = path.join(setting.store, 'last-success');
    const before = [await digest(mark), (await stat(mark)).mtimeMs];
    const held = (await readdir(setting.store, { recursive: true })).sort();
    await write(root, 'notes/a.txt', 'changed\n');
    expect(
      await refusal(
        takeSnapshot({
          ...input,
          now: hour(1),
          setting: { ...setting, keepFreeGb: 9_999 },
        }),
      ),
    ).toBe('work-backup-disk-short');
    expect([await digest(mark), (await stat(mark)).mtimeMs]).toEqual(before);
    expect((await readdir(setting.store, { recursive: true })).sort()).toEqual(held);
    expect(await readStatus(input.stateFolder)).toMatchObject({
      last: { outcome: 'failed', code: 'work-backup-disk-short' },
      success: { at: hour(0)().toISOString() },
    });
  });

  packed('lets the oldest copies go at the limit and keeps the rest whole', async () => {
    const { home, root, key, setting, input } = await machine();
    /* Two hundred kilobytes that do not get smaller, and a limit two of them fill. */
    const noise = () =>
      Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString('base64');
    const limited = { ...setting, quotaGb: 220_000 / 1024 ** 3 };
    const ids: (string | null)[] = [];
    let last = '';
    for (let count = 0; count < 5; count += 1) {
      last = noise();
      await write(root, 'notes/noise.txt', last);
      ids.push(
        (await takeSnapshot({ ...input, setting: limited, now: hour(count) })).snapshot,
      );
    }
    const packs = await readdir(path.join(setting.store, 'packs'));
    expect(packs.length).toBeLessThan(5);
    expect((await readdir(path.join(setting.store, 'snapshots'))).length).toBe(
      packs.length,
    );
    expect(
      await refusal(
        restoreSnapshot({
          store: setting.store,
          key,
          into: path.join(home, 'gone'),
          snapshot: ids[0] ?? undefined,
        }),
      ),
    ).toBe('work-backup-snapshot-unknown');
    await restoreSnapshot({ store: setting.store, key, into: path.join(home, 'back') });
    expect(await readFile(path.join(home, 'back/notes/noise.txt'), 'utf8')).toBe(last);
  });

  packed('writes the contents again when their pack is gone from the store', async () => {
    const { home, root, key, setting, input } = await machine();
    await write(root, 'notes/a.txt', 'a\n');
    await takeSnapshot(input);
    await rm(path.join(setting.store, 'packs'), { recursive: true });
    await write(setting.store, 'snapshots/half.json.zst.age.part', 'half');
    const saved = await takeSnapshot({ ...input, now: hour(1) });
    expect(saved).toMatchObject({ outcome: 'saved', added: { files: 1 } });
    expect(saved.said).toContain('1 earlier snapshots');
    expect(await readdir(path.join(setting.store, 'snapshots'))).toEqual([
      `${saved.snapshot}.json.zst.age`,
    ]);
    await restoreSnapshot({ store: setting.store, key, into: path.join(home, 'back') });
    expect(await readFile(path.join(home, 'back/notes/a.txt'), 'utf8')).toBe('a\n');
  });

  packed('is not whole with a repository Git cannot read, and says which', async () => {
    const { home, root, input, setting } = await machine();
    /* Inside another one, whose answer must not be taken for its own. */
    const app = await published(home, root, 'app');
    await write(app, 'broken/a.txt', 'a\n');
    await mkdir(path.join(root, 'notes/broken/.git'), { recursive: true });
    await mkdir(path.join(app, 'broken/.git'), { recursive: true });
    await git(home, 'init', '--quiet');
    const saved = await takeSnapshot(input);
    expect(saved.outcome).toBe('incomplete');
    expect(saved.unread.map(({ path: file }) => file)).toEqual(['notes/broken']);
    expect(await Bun.file(path.join(setting.store, 'last-success')).exists()).toBe(false);
    expect((await readStatus(input.stateFolder))?.success).toBeNull();
  });

  packed(
    'goes over ssh, and a machine that does not open is no empty store',
    async () => {
      const { home, root, key, setting, input } = await machine();
      const ssh = path.join(home, 'ssh');
      const called = path.join(home, 'called');
      /* The remote end of ssh: it gives the last argument to a shell. */
      await writeFileExactMode(
        ssh,
        `#!/bin/sh\necho called >>${called}\nfor last; do :; done\nexec /bin/sh -c "$last"\n`,
        { mode: 0o755 },
      );
      const remote = { ...setting, store: `keeper:${setting.store}` };
      await write(root, 'notes/a.txt', 'a\n');
      await takeSnapshot({ ...input, setting: remote, ssh });
      expect((await readFile(called, 'utf8')).length).toBeGreaterThan(0);
      await restoreSnapshot({
        store: remote.store,
        key,
        into: path.join(home, 'back'),
        ssh,
      });
      expect(await readFile(path.join(home, 'back/notes/a.txt'), 'utf8')).toBe('a\n');

      const index = await digest(path.join(setting.store, 'index.json.zst.age'));
      await writeFileExactMode(ssh, '#!/bin/sh\necho "no route" >&2\nexit 255\n', {
        mode: 0o755,
      });
      await appendFile(path.join(root, 'notes/a.txt'), 'more\n');
      expect(
        await refusal(takeSnapshot({ ...input, setting: remote, ssh, now: hour(1) })),
      ).toBe('work-backup-store-unreachable');
      expect(await digest(path.join(setting.store, 'index.json.zst.age'))).toBe(index);
    },
  );

  packed('waits for a heavy run, but not when the last copy is old', async () => {
    const { root, input } = await machine();
    await write(root, 'notes/a.txt', 'a\n');
    const busy = async () => true;
    expect((await takeSnapshot({ ...input, busy })).outcome).toBe('saved');
    expect((await takeSnapshot({ ...input, busy, now: hour(1) })).outcome).toBe(
      'postponed',
    );
    expect((await readStatus(input.stateFolder))?.success?.at).toBe(
      hour(0)().toISOString(),
    );
    expect((await takeSnapshot({ ...input, busy, now: hour(3) })).outcome).toBe(
      'unchanged',
    );
  });
});

test('a secret is told by its name, and a template of one is not a secret', () => {
  for (const name of [
    '.env',
    '.env.production',
    'a/.ENV.local',
    'keys/server.key',
    '.ssh/config',
    'id_rsa',
    '.npmrc',
    'deploy.token',
  ])
    expect([name, secretByName(name) !== null]).toEqual([name, true]);
  for (const name of [
    '.env.example',
    'src/env.ts',
    'keyboard.ts',
    'tokens.css',
    'a/secrets.ts',
    'public.pub',
  ])
    expect([name, secretByName(name)]).toEqual([name, null]);
});

describe('devkit backup as a command', () => {
  async function run(cwd: string, ...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const exit = await runBackupCli(args, {
      cwd,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { exit, out: out.join('\n'), err: err.join('\n') };
  }

  test('a copy is listed and written out with the store and the key that are named', async () => {
    const { home, root, key, setting, input } = await machine();
    await write(root, 'notes/plan.txt', 'not published anywhere\n');
    const saved = await takeSnapshot(input);
    const named = ['--from', setting.store, '--key', key];
    const listed = await run(home, 'list', ...named);
    expect(listed).toMatchObject({ exit: 0, err: '' });
    expect(listed.out).toContain(String(saved.snapshot));
    const restored = await run(home, 'restore', 'out', ...named, '--json');
    expect(restored).toMatchObject({ exit: 0, err: '' });
    expect(DevkitBackupOutputSchema.parse(JSON.parse(restored.out)).schema).toBe(
      'work-backup-restored/v1',
    );
    expect(await readFile(path.join(home, 'out/notes/plan.txt'), 'utf8')).toBe(
      'not published anywhere\n',
    );
    /* The folder has files now, and what is there is never written over. */
    expect(await run(home, 'restore', 'out', ...named)).toMatchObject({
      exit: 1,
      out: '',
    });
  });

  test('a word or an option it does not know is a mistake and not ignored', async () => {
    const { home } = await machine();
    expect((await run(home)).out).toBe(BACKUP_USAGE);
    expect(await run(home, 'send')).toMatchObject({ exit: 64, out: '' });
    expect((await run(home, 'prune', '--plan')).err).toContain('prune takes no --plan');
    expect((await run(home, 'restore', '--from', 'x', '--key', 'y')).err).toContain(
      'restore needs an empty folder',
    );
  });
});
