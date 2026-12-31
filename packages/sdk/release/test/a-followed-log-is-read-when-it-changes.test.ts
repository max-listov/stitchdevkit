import { describe, expect, test } from 'bun:test';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { followLog } from '../src/log-follow/follower.ts';
import type { LogSource } from '../src/log-follow/source.ts';
import { createLogSubscriptions } from '../src/log-follow/subscriptions.ts';
import { openLogWake } from '../src/log-follow/wake.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';
import type { RuntimeTargetLogSlice } from '../src/runtime/owner/owner-outcomes.ts';

/*
 * A panel that shows a live log asked for a page every second for as long as it was open. A
 * subscription is told instead: the node reads the log when it changes and at no other time.
 */

const tempRoot = temporaryRoots();

/** A node whose systemd shows one unit writing one file, and counts how often it was asked: once a page. */
async function node(content: string | null = 'first\n') {
  const root = await tempRoot('devkit-followed-log-');
  const logFile = path.join(root, 'logs', 'live-bot.log');
  await mkdir(path.dirname(logFile), { recursive: true });
  if (content !== null) await writeFile(logFile, content);
  const reads = path.join(root, 'reads');
  await writeFile(reads, '');
  const systemctl = path.join(root, 'systemctl');
  await writeFileExactMode(
    systemctl,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "list-units" ]; then
    echo "live-bot.service loaded active running Live Bot"
    exit 0
  fi
  case "$arg" in *LogNamespace*) echo read >> "${reads}" ;; esac
done
echo "Id=live-bot.service"
echo "ActiveState=active"
echo "MainPID=4242"
echo "InvocationID=inv-live-bot"
echo "FragmentPath=/etc/systemd/system/live-bot.service"
echo "StandardOutput=file:${logFile}"
echo "Transient=no"
echo "Slice=system.slice"
echo "ExecStart={ path=/usr/local/bin/bun ; argv[]=/usr/local/bin/bun dist/bot.js ; ignore_errors=no }"
`,
    { mode: 0o755 },
  );
  const owner = await createInstalledRuntimeOwner({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot: root,
    }),
    platform: 'linux',
    bootId: async () => 'b'.repeat(64),
    systemctl,
  });
  const page = await owner.observedTargets();
  const driver = page.drivers.find((entry) => entry.kind === 'systemd');
  const sighted = driver?.status === 'listed' ? driver.targets[0] : undefined;
  if (!sighted) throw new Error('one application is listed');
  const follow = (options: { after?: string; observationId?: string } = {}) => {
    const left = new AbortController();
    const frames = owner
      .followTargetLogs(
        {
          caller: 'panel',
          observationId: options.observationId ?? sighted.observationId,
          stream: 'combined',
          maxBytes: 65_536,
          maxLines: 100,
          ...(options.after === undefined ? {} : { after: options.after }),
        },
        left.signal,
      )
      [Symbol.asyncIterator]();
    return { frames, leave: () => left.abort() };
  };
  const readCount = async () => (await readFile(reads, 'utf8')).split('\n').length - 1;
  return { follow, logFile, readCount };
}

async function frame(
  frames: AsyncIterator<RuntimeTargetLogSlice>,
): Promise<RuntimeTargetLogSlice> {
  const step = await frames.next();
  if (step.done) throw new Error('the stream ended where a frame was expected');
  return step.value;
}

const linesOf = (slice: RuntimeTargetLogSlice) => ('lines' in slice ? slice.lines : []);
const cursorOf = (slice: RuntimeTargetLogSlice) => {
  if (!('cursor' in slice)) throw new Error(`no cursor in ${slice.status}`);
  return slice.cursor;
};

/** Every read of a log that has settled has been made: the count stops moving once the second read is in. */
async function atRest(readCount: () => Promise<number>, reads: number) {
  await until(async () => (await readCount()) >= reads);
  return await readCount();
}

describe('a followed target log', () => {
  test('is not read while it is quiet, and a new line arrives with the change', async () => {
    const { follow, logFile, readCount } = await node();
    const { frames, leave } = follow();
    expect(linesOf(await frame(frames))).toEqual(['first']);
    const next = frame(frames);
    /* One page, and one more read once the file is watched, for what was written in between. */
    const settled = await atRest(readCount, 2);
    // sleeps: a window in which nothing may be read; a poll of any second-long period falls in it.
    await Bun.sleep(1_300);
    expect(await readCount()).toBe(settled);
    await appendFile(logFile, 'second\nthird\n');
    expect(linesOf(await next)).toEqual(['second', 'third']);
    leave();
    expect((await frames.next()).done).toBe(true);
  });

  test('goes on after a break from the last cursor, with what was written meanwhile', async () => {
    const { follow, logFile } = await node();
    const before = follow();
    const cursor = cursorOf(await frame(before.frames));
    before.leave();
    await appendFile(logFile, 'while away\n');
    const after = follow({ after: cursor });
    expect(linesOf(await frame(after.frames))).toEqual(['while away']);
    after.leave();
  });

  test('says that the file was replaced and goes on in the new one', async () => {
    const { follow, logFile } = await node();
    const { frames, leave } = follow();
    await frame(frames);
    await rename(logFile, `${logFile}.1`);
    await writeFile(logFile, 'of the new file\n');
    let slice = await frame(frames);
    /* Between the two names there may be no file at all, and that is said as well. */
    if (slice.status === 'not-found') slice = await frame(frames);
    expect(slice.status).toBe('truncated');
    expect(linesOf(await frame(frames))).toEqual(['of the new file']);
    leave();
  });

  test('waits for a declared file that is not there yet', async () => {
    const { follow, logFile } = await node(null);
    const { frames, leave } = follow();
    expect((await frame(frames)).status).toBe('not-found');
    await writeFile(logFile, 'started\n');
    expect(linesOf(await frame(frames))).toEqual(['started']);
    leave();
  });

  test('an expired sighting is said once and ends the stream', async () => {
    const { follow } = await node();
    const { frames } = follow({ observationId: `obs1_${crypto.randomUUID()}` });
    expect((await frame(frames)).status).toBe('observation-expired');
    expect((await frames.next()).done).toBe(true);
  });
});

describe('what wakes the reader of a log', () => {
  const said = (script: string): LogSource['commands'][number] => ({
    channel: 'stdout',
    argv: () => ['/bin/sh', '-c', script],
  });

  test('a command that ended is started again when another part of the source speaks', async () => {
    const root = await tempRoot('devkit-log-wake-');
    const starts = path.join(root, 'starts');
    const again = path.join(root, 'again');
    const wake = await openLogWake(
      {
        files: [],
        commands: [
          said(`echo started >> "${starts}"`),
          said(`while [ ! -e "${again}" ]; do sleep 0.05; done; echo; exec sleep 300`),
        ],
      },
      Date.now(),
    );
    try {
      await wake.next();
      expect(await readFile(starts, 'utf8')).toBe('started\n');
      await writeFile(again, '');
      await until(async () => (await readFile(starts, 'utf8')) === 'started\nstarted\n');
    } finally {
      await wake.close();
    }
  });

  test('a command that fails ends the reading instead of leaving it silent', async () => {
    const wake = await openLogWake({ files: [], commands: [said('exit 3')] }, Date.now());
    await expect(wake.next()).rejects.toThrow(
      'log-follow-command-failed: /bin/sh ended with 3',
    );
    await wake.close();
  });

  test('closing stops the command it started', async () => {
    const root = await tempRoot('devkit-log-wake-');
    const pidFile = path.join(root, 'pid');
    const wake = await openLogWake(
      { files: [], commands: [said(`echo $$ > "${pidFile}"; echo; exec sleep 300`)] },
      Date.now(),
    );
    await wake.next();
    const pid = Number(await readFile(pidFile, 'utf8'));
    await wake.close();
    const asked = await runProcess(['/bin/kill', '-0', String(pid)], '/');
    expect(asked.exitCode).not.toBe(0);
  });
});

describe('subscriptions are counted', () => {
  const quiet = (file: string) => (signal: AbortSignal) =>
    followLog({
      signal,
      read: async () => ({
        frame: 'opened',
        lines: 0,
        more: false,
        notice: null,
        last: false,
        source: { files: [file], commands: [] },
      }),
    });

  test('a caller has its own bound, the node has one for all, and a reader who leaves gives its place back', async () => {
    const follow = quiet(path.join(await tempRoot('devkit-log-quiet-'), 'quiet.log'));
    const subscriptions = createLogSubscriptions({ perCaller: 1, total: 2 });
    const open = (caller: string) => {
      const frames = subscriptions
        .open({ caller, signal: new AbortController().signal, follow })
        [Symbol.asyncIterator]();
      return frames;
    };
    const first = open('one');
    expect((await first.next()).value).toBe('opened');
    expect(() => open('one')).toThrow('log-follow-caller-limit');
    open('two');
    expect(() => open('three')).toThrow('capacity of this node is full');
    const waiting = first.next();
    await first.return?.();
    expect((await waiting).done).toBe(true);
    expect(subscriptions.held()).toEqual({ two: 1 });
    subscriptions.close();
    expect(subscriptions.held()).toEqual({});
    expect(() => open('one')).toThrow('Log subscriptions are closing');
  });

  test('the node ends a subscription in its own time, as an ordinary end', async () => {
    const root = await tempRoot('devkit-log-quiet-');
    const frames: string[] = [];
    for await (const said of followLog({
      signal: new AbortController().signal,
      closeMs: 50,
      read: async () => ({
        frame: 'opened',
        lines: 0,
        more: false,
        notice: null,
        last: false,
        source: { files: [path.join(root, 'quiet.log')], commands: [] },
      }),
    }))
      frames.push(said);
    expect(frames).toEqual(['opened']);
  });
});
