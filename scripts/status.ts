#!/usr/bin/env bun
import path from 'node:path';
import { withFileFence } from '../packages/sdk/src/file-fence.ts';
import { RELEASE_VERSION_PATTERN } from '../packages/sdk/src/release-version.ts';
import { readCatalogs } from './status-catalog.ts';
import { readChannels } from './status-channel.ts';
import { footprintPlaces, ownerStateRoot, readFootprint } from './status-footprint.ts';
import type { Line } from './status-line.ts';
import { releaseMemoryLine } from './status-release-memory.ts';
import { run } from './status-run.ts';
import { readSurfaces } from './status-surface.ts';

/**
 * What is true about this project right now, in one command.
 *
 * Every line carries a measurement rather than a verdict: "the channel is at
 * 0.81.22, revision 175" can be disputed and re-taken, "release is healthy"
 * cannot. Three outcomes, never two — a source that cannot be reached is `?`
 * and never green, because a check that quietly answers "ok" to a question it
 * could not ask is worse than no check at all.
 *
 * The questions are asked in parallel and the whole thing is meant to answer
 * in about a second: a state you have to wait half a minute for stops being
 * asked, and then it is not a status command.
 */

const MARK: Record<Line['state'], string> = { ok: '✓', bad: '✗', unknown: '?' };

const root = path.resolve(import.meta.dir, '..');
const started = Bun.nanoseconds();

/** The version the shipping bytes claim. */
async function declaredVersion(): Promise<Line> {
  // tolerates: a package.json that cannot be read or parsed; the line below reports the version as unknown, which says exactly that.
  const manifest = await Bun.file(path.join(root, 'package.json'))
    .json()
    .catch(() => null);
  if (manifest === null) {
    return { subject: 'version', state: 'unknown', detail: 'package.json unreadable' };
  }
  return { subject: 'version', state: 'ok', detail: manifest.version };
}

/**
 * Whether the working tree is readable as one state.
 *
 * A dirty tree is not a failure — it is a review buffer — but an unpushed
 * commit is: it exists on one disk and the owner cannot tell what it holds.
 *
 * Given its repository so the reading can be exercised against real git.
 * `rev-list --left-right --count origin/main...main` prints two numbers whose
 * order is the whole meaning — left is what only the remote has, right is what
 * only this checkout has — and a pair read the wrong way round is a status line
 * that says "0 ahead" while a commit sits unpushed.
 */
export async function tree(repository: string = root): Promise<Line[]> {
  const [status, ahead, head] = await Promise.all([
    run(['git', 'status', '--porcelain'], { cwd: repository }),
    run(['git', 'rev-list', '--left-right', '--count', 'origin/main...main'], {
      cwd: repository,
    }),
    run(['git', 'rev-parse', '--short', 'HEAD'], { cwd: repository }),
  ]);
  return interpretTree({
    porcelain: status.out,
    head: head.out,
    counts: ahead.code === 0 ? ahead.out : null,
  });
}

/**
 * What a working tree and its remote say, read from what git printed.
 *
 * A dirty tree is not a failure — it is a review buffer, and `?` says so. An
 * unpushed commit is: it exists on one disk, and the owner cannot tell what it
 * holds or whether it is finished.
 */
export function interpretTree(input: {
  porcelain: string;
  head: string;
  counts: string | null;
}): Line[] {
  const dirty = input.porcelain === '' ? 0 : input.porcelain.split('\n').length;
  const [behind = '?', local = '?'] = (input.counts ?? '').split(/\s+/);
  return [
    {
      subject: 'tree',
      state: dirty === 0 ? 'ok' : 'unknown',
      detail: `${input.head}, ${dirty} uncommitted file(s)`,
    },
    {
      subject: 'remote',
      state:
        input.counts === null
          ? 'unknown'
          : local === '0' && behind === '0'
            ? 'ok'
            : 'bad',
      detail:
        input.counts === null
          ? 'origin/main not readable'
          : `${local} ahead, ${behind} behind origin/main`,
    },
  ];
}

/**
 * Whether the tag for the declared version resolves to what is checked out.
 *
 * Exported and given its repository, because the interesting half is not the
 * verdict but the reading: `merge-base --is-ancestor` answers in its exit code
 * and prints nothing, so a caller reading its output instead would see the
 * empty string from both answers and never notice.
 */
export async function tag(version: string, repository: string = root): Promise<Line> {
  const [tagged, head] = await Promise.all([
    run(['git', 'rev-parse', `v${version}^{commit}`], { cwd: repository }),
    run(['git', 'rev-parse', 'HEAD'], { cwd: repository }),
  ]);
  if (tagged.code !== 0) {
    return interpretTag({ version, tagged: null, head: head.out, built: null });
  }
  const ancestor = await run(
    ['git', 'merge-base', '--is-ancestor', tagged.out, head.out],
    { cwd: repository },
  );
  return interpretTag({
    version,
    tagged: tagged.out,
    head: head.out,
    built: ancestor.code === 0,
  });
}

/**
 * Whether the tag for the declared version resolves to what is checked out.
 *
 * A missing tag is not "unknown": the version claims to be published and the
 * tag that would prove it is absent, which is itself an answer.
 *
 * Work committed on top of the tag is not an answer of that kind. It is what a
 * repository looks like between releases, and the first version of this line
 * called it `✗` — so the board went red on the commit that fixed something and
 * stayed red until the next release. That is the same permanent red the
 * transaction line was rewritten to stop showing, arrived at from the other
 * direction, and this file's own comment named it while the tag line did it.
 * Ahead of the tag is `?`: unreleased, which is true and worth seeing. A HEAD
 * the tag cannot reach is the real fault — the checkout and the published
 * version have no common line — and that stays `✗`.
 */
export function interpretTag(input: {
  version: string;
  tagged: string | null;
  head: string;
  /** Whether the tag is an ancestor of HEAD; `null` when git could not say. */
  built: boolean | null;
}): Line {
  if (input.tagged === null) {
    return { subject: 'tag', state: 'bad', detail: `v${input.version} does not exist` };
  }
  if (input.tagged === input.head) {
    return { subject: 'tag', state: 'ok', detail: `v${input.version} is HEAD` };
  }
  const both = `v${input.version} is ${input.tagged.slice(0, 7)}, HEAD is ${input.head.slice(0, 7)}`;
  if (input.built === null) {
    return { subject: 'tag', state: 'unknown', detail: `${both}, ancestry unreadable` };
  }
  return input.built
    ? { subject: 'tag', state: 'unknown', detail: `${both}, unreleased work on top` }
    : { subject: 'tag', state: 'bad', detail: `${both}, and the tag does not reach it` };
}

/**
 * Whether a transaction directory can still describe work in flight.
 *
 * Only a version the channel has not published can be: everything older is
 * archaeology, and the first version of this counted nine directories from
 * four months ago as unfinished work — the red that can never go green this
 * command exists to prevent. Names that are not versions at all (an
 * observation directory, an abandoned or failed run) describe no transaction.
 */
export function inFlight(name: string, published: string): boolean {
  if (!RELEASE_VERSION_PATTERN.test(name)) return false;
  const order = (version: string) =>
    version.split('.').map((part) => Number.parseInt(part, 10));
  const [a = 0, b = 0, c = 0] = order(name);
  const [x = 0, y = 0, z = 0] = order(published);
  return a > x || (a === x && (b > y || (b === y && c >= z)));
}

/**
 * Whether a release transaction is in flight, and where it stopped.
 *
 * Only a transaction for a version the channel has not published can be in
 * flight; everything older is archaeology. The first version of this line
 * counted nine directories from four months ago as unfinished work, which is
 * the same failure it exists to catch — a red that can never go green teaches
 * a reader to stop looking.
 */
async function transaction(published: string): Promise<Line> {
  const listing = await run(['ls', '-1', '/var/lib/stitchdevkit/release-transactions'], {
    privileged: true,
  });
  if (listing.code !== 0) {
    return {
      subject: 'release',
      state: 'unknown',
      detail: 'transaction state unreadable',
    };
  }
  const live = listing.out.split('\n').filter((name) => inFlight(name, published));
  const states = await Promise.all(
    live.map(async (version) => {
      const state = await run(
        ['cat', `/var/lib/stitchdevkit/release-transactions/${version}/state.json`],
        { privileged: true },
      );
      if (state.code !== 0) return `${version}: unreadable`;
      const name = String(JSON.parse(state.out).state);
      if (name === 'release-verified') return `${version}: ${name}`;
      return `${version}: ${name}${await transactionControllerNote(
        `/var/lib/stitchdevkit/release-transactions/${version}/transaction.lock`,
      )}`;
    }),
  );
  return interpretTransactions(states, published);
}

/**
 * Whether a controller still holds an unfinished transaction. A running controller holds
 * `transaction.lock` for its whole life and the kernel drops it when the controller dies, so a
 * lock this read can take is a transaction nobody is running: its state is where it stopped, not
 * where it is.
 */
export async function transactionControllerNote(
  lockFile: string,
  fence: typeof withFileFence = withFileFence,
): Promise<string> {
  try {
    const free = await fence({ lockFile, action: async () => true });
    return free.acquired
      ? ' — no controller runs it; the next release of this version or `bun run release:publish abandon <version>` settles it'
      : '';
  } catch (error) {
    return ` (whether a controller runs it is unreadable: ${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Whether anything the channel has not published is still unfinished.
 *
 * Named rather than counted: a count rises during a rollout and falls after
 * it without ever saying which version stopped where.
 */
export function interpretTransactions(
  states: readonly string[],
  published: string,
): Line {
  const unfinished = states.filter((line) => !line.endsWith(': release-verified'));
  return unfinished.length === 0
    ? {
        subject: 'release',
        state: 'ok',
        detail:
          states.length === 0
            ? 'nothing in flight'
            : `${states.length} at or past ${published}, all verified`,
      }
    : { subject: 'release', state: 'bad', detail: unfinished.join('; ') };
}

/**
 * Room to publish. A release writes objects, and a full disk fails it late.
 *
 * Given its filesystem so the reading can be exercised: `--output=avail,pcent`
 * fixes the column order this parses by position, and a `df` that printed them
 * the other way round would be read as a free-space figure by a line that
 * cannot mistake a percentage for an available-byte count.
 */
export async function disk(filesystem = '/'): Promise<Line> {
  const free = await run(['df', '-B1', '--output=avail,pcent', filesystem]);
  if (free.code !== 0) return { subject: 'disk', state: 'unknown', detail: 'df failed' };
  return interpretDisk(free.out);
}

/**
 * Room to publish, from what `df` printed.
 *
 * A release writes objects, and a full disk fails it late — after the gates
 * have run and the tag exists. The operational warning is below five GiB
 * or at least 95% used; the release preflight separately checks its run budget.
 * That budget bounds only the runs DevKit starts: a neighbour's build on the same host is not
 * admitted by it, so a full disk says so rather than reading as a DevKit limit that failed.
 */
export function interpretDisk(dfOutput: string): Line {
  const [avail = '?', used = '?'] = (dfOutput.split('\n')[1] ?? '').trim().split(/\s+/);
  const bytes = /^\d+$/.test(avail) ? Number(avail) : NaN;
  const percent = /^\d+%$/.test(used) ? Number(used.slice(0, -1)) : NaN;
  const state =
    !Number.isSafeInteger(bytes) || !Number.isFinite(percent) || percent > 100
      ? 'unknown'
      : bytes < 5 * 1024 ** 3 || percent >= 95
        ? 'bad'
        : 'ok';
  return {
    subject: 'disk',
    state,
    detail: `${avail} bytes free, ${used} used${
      state === 'bad'
        ? "; DevKit's run admission bounds only the runs it starts, not the other writers on this host"
        : ''
    }`,
  };
}

if (import.meta.main) {
  const version = await declaredVersion();
  const channels = readChannels(run);
  const [
    treeLines,
    tagLine,
    channelState,
    transactionLine,
    surfaceLines,
    diskLine,
    footprintLine,
    catalogLine,
    releaseMemoryState,
  ] = await Promise.all([
    tree(),
    tag(version.detail),
    channels,
    channels.then(({ published }): Promise<Line> | Line =>
      published === null
        ? {
            subject: 'release',
            state: 'unknown',
            detail: 'published version unreadable',
          }
        : transaction(published),
    ),
    channels.then(({ published, nodes }) => readSurfaces(run, { published, nodes })),
    disk(),
    ownerStateRoot().then((stateRoot) =>
      readFootprint(footprintPlaces(Bun.env, stateRoot)),
    ),
    channels.then(({ nodes }) => readCatalogs(run, nodes)),
    releaseMemoryLine(),
  ]);

  const lines = [
    version,
    ...treeLines,
    tagLine,
    ...channelState.lines,
    transactionLine,
    ...surfaceLines,
    catalogLine,
    diskLine,
    footprintLine,
    releaseMemoryState,
  ];
  const elapsed = ((Bun.nanoseconds() - started) / 1_000_000).toFixed(0);
  for (const line of lines) {
    console.log(`${MARK[line.state]} ${line.subject.padEnd(22)} ${line.detail}`);
  }
  const bad = lines.filter((line) => line.state === 'bad').length;
  const unknown = lines.filter((line) => line.state === 'unknown').length;
  console.log(
    `\n${lines.length} answers in ${elapsed}ms — ${bad} bad, ${unknown} unknown, ${
      lines.length - bad - unknown
    } ok`,
  );
  process.exit(bad > 0 ? 1 : unknown > 0 ? 2 : 0);
}
