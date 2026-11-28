import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest, stopProcessGroup } from './run-process.ts';
import { until } from './until.ts';

/**
 * Records the permission bits of every entry of a kind the first time it is seen in `WATCHED`, and
 * with `RECURSIVE` in every directory under it, by its path relative to `WATCHED`, until `STOP`
 * exists, and once more after it: whatever the test made exists before it stops. A directory the
 * watcher may not read is skipped: what it holds is unreadable to any other account too.
 */
const OBSERVER = `
import { existsSync, lstatSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const { WATCHED, KIND, RECURSIVE, READY, STOP, OUT } = process.env;
const seen = {};
const kind = (entry) =>
  KIND === 'socket' ? entry.isSocket() : KIND === 'directory' ? entry.isDirectory() : entry.isFile();
const scan = (relative = '') => {
  let names = [];
  try {
    names = readdirSync(path.join(WATCHED, relative));
  } catch {}
  for (const name of names) {
    const key = relative === '' ? name : relative + '/' + name;
    try {
      const entry = lstatSync(path.join(WATCHED, key));
      if (!(key in seen) && kind(entry)) seen[key] = entry.mode & 0o777;
      if (RECURSIVE === 'yes' && entry.isDirectory()) scan(key);
    } catch {}
  }
};
writeFileSync(READY, 'ready');
while (!existsSync(STOP)) {
  scan();
  await new Promise((resolve) => setImmediate(resolve));
}
scan();
writeFileSync(OUT, JSON.stringify(seen));
`;

/**
 * A process that watches `watched` without pausing and keeps the mode each new entry of `kind` had
 * when it first appeared: what any other local process could have met it with. `recursive` watches
 * every directory under `watched` too. `stop` ends the watch and answers relative path → mode; the
 * caller owns both directories.
 */
export async function watchFirstSeenModes(input: {
  watched: string;
  control: string;
  kind: 'socket' | 'file' | 'directory';
  recursive?: boolean;
}): Promise<{ stop(): Promise<Record<string, number>> }> {
  const files = {
    READY: path.join(input.control, 'ready'),
    STOP: path.join(input.control, 'stop'),
    OUT: path.join(input.control, 'seen.json'),
  };
  const observer = spawnUnderTest(['bun', '-e', OBSERVER], {
    env: {
      ...Bun.env,
      WATCHED: input.watched,
      KIND: input.kind,
      RECURSIVE: input.recursive === true ? 'yes' : 'no',
      ...files,
    },
  });
  await until(() => Bun.file(files.READY).exists());
  return {
    async stop() {
      await writeFile(files.STOP, 'stop');
      const exitCode = await observer.exited;
      await stopProcessGroup(observer);
      if (exitCode !== 0) throw new Error(`the mode watcher exited ${exitCode}`);
      return JSON.parse(await readFile(files.OUT, 'utf8'));
    },
  };
}
