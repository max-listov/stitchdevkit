import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
} from 'node:fs';
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../src/canonical-json.ts';
import type { RepositoryContentFinding } from './repository-content-contract.ts';
import type { RepositoryInspectionLimits } from './repository-content-limits.ts';

/**
 * Other people's content, put here by an install and removable by another.
 *
 * `.git` was already skipped by name, for the obvious reason: it is the
 * repository's machinery, not the thing the repository says. This is the same
 * kind of thing one step out.
 *
 * It is skipped because leaving it in made the whole measure answer a different
 * question. Measured at a consumer on a working tree: eight symlink findings,
 * all inside `node_modules/.bin`; the entry budget spent before the walk ever
 * reached `docs`; a `violation` verdict on a repository whose own content was
 * never looked at. The same repository is green with dependencies removed — so
 * the number was reporting whether an install had run.
 *
 * Nothing here is declarable. An exclusion a repository could write is one it
 * could hide behind, and then a complete inspection would mean "complete except
 * for what I chose not to show you"; the receipt would have to carry what was
 * skipped, and the attestation would be weaker than the one it replaced. The
 * boundary is a property of the validator, and the receipt already records which
 * validator produced it.
 */
const INSTALLED_DEPENDENCIES = 'node_modules';

/**
 * Foreign content a directory admits to by the neighbour it keeps.
 *
 * `target` is a word a repository may legitimately use for its own directory,
 * and so is `.pio`; what makes one of them a tool's is the configuration file
 * beside it. The pair is the evidence, which is why the name alone never
 * decides — a `target` with no `Cargo.toml` next to it is somebody's source
 * directory and is inspected as one.
 */
const SIBLING_EVIDENCE: readonly { directory: string; sibling: string }[] = [
  /* cargo */
  { directory: 'target', sibling: 'Cargo.toml' },
  /* PlatformIO: measured at one consumer as ~18,500 entries across 13 of these. */
  { directory: '.pio', sibling: 'platformio.ini' },
];

/**
 * Foreign content a directory admits to by what is inside it.
 *
 * The other half of the same idea, and the half no sibling can express: a Python
 * virtual environment is not named — `.venv`, `venv`, `env` and a bare project
 * name are all in use — but every one of them carries the file the interpreter
 * writes when it creates the environment. A nested clone is the same shape one
 * level up: whatever the directory is called, its own `.git` says the content
 * belongs to another repository and is tracked by another history.
 *
 * The root is never a candidate here, which is what keeps this from skipping
 * everything: the check runs on directories the walk is about to descend into,
 * and the checkout itself is not one of them.
 *
 * Measured at one consumer, on a tree of 163,183 entries and 9.1 GB — over the
 * inspection ceiling, so no inspection of it was ever complete and its content
 * boundary and documentation stayed `unknown`: 81,611 entries in five virtual
 * environments and about 21,000 in nested clones. Without those and the build
 * output above, 16,252 entries remain.
 */
const CONTAINED_EVIDENCE: readonly string[] = [
  /* Python's own marker for an environment it created. */
  'pyvenv.cfg',
  /* A repository of its own, whether a directory or a worktree's file. */
  '.git',
];

/**
 * Where a build directory's evidence is the file it was built from.
 *
 * ESPHome writes `.esphome` beside the firmware configuration, and the
 * configuration is a YAML file whose name is the device's — so there is no fixed
 * sibling to look for, only a sibling of a shape. The shape is read rather than
 * assumed: a top-level `esphome:` key is what makes a YAML file this tool's
 * configuration, and `.esphome` next to YAML that declares something else is
 * inspected like any other directory.
 *
 * Bounded on purpose. Only the first bytes of each candidate are read, and only
 * when a directory named `.esphome` is actually there, so nothing here costs
 * anything in a repository that has none.
 */
const ESPHOME_BUILD_OUTPUT = '.esphome';
const ESPHOME_EVIDENCE_BYTES = 4096;
function declaresEsphome(file: string): boolean {
  let descriptor: number;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    // tolerates: a file that cannot be opened; it is not read as an ESPHome declaration, so its directory is inventoried like any other (the stricter answer).
    return false;
  }
  try {
    const buffer = Buffer.alloc(ESPHOME_EVIDENCE_BYTES);
    const read = readSync(descriptor, buffer, 0, buffer.length, 0);
    return /^esphome:[ \t]*$/m.test(buffer.subarray(0, read).toString('utf8'));
  } catch {
    // tolerates: a file that cannot be read; it is not read as an ESPHome declaration, so its directory is inventoried like any other (the stricter answer).
    return false;
  } finally {
    closeSync(descriptor);
  }
}
function esphomeBuildOutput(directory: string): boolean {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    // tolerates: a directory that cannot be listed; it is not read as ESPHome build output, so it is inventoried like any other (the stricter answer).
    return false;
  }
  return names.some(
    (name) =>
      (name.endsWith('.yaml') || name.endsWith('.yml')) &&
      declaresEsphome(path.join(directory, name)),
  );
}

/** Whether this directory's own contents say the content in it is another tool's. */
function foreignByContents(directory: string): boolean {
  return CONTAINED_EVIDENCE.some((evidence) =>
    existsSync(path.join(directory, evidence)),
  );
}

type Entry = { path: string; kind: 'file' | 'directory'; digest: string; mode: number };
type Anchor = { handle: FileHandle; absolute: string; identity: Stats };
export type RepositoryInventory = {
  complete: boolean;
  entries: Entry[];
  bytes: number;
  findings: RepositoryContentFinding[];
  findingsTruncated: boolean;
};
export function contentDigest(value: unknown): string {
  return sha256Hex(JSON.stringify(value));
}
function same(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}
async function verifyChain(chain: Anchor[]) {
  for (const anchor of chain) {
    const current = await lstat(anchor.absolute);
    if (!current.isDirectory() || !same(anchor.identity, current))
      throw new InventoryRefusal('changed');
  }
}
function anchoredPath(chain: Anchor[]): string {
  const last = chain.at(-1);
  if (!last) throw new InventoryRefusal('unavailable');
  return process.platform === 'linux' ? `/proc/self/fd/${last.handle.fd}` : last.absolute;
}
/**
 * Why the walk stopped on its own account: the tree moved under it, it passed a bound, or
 * the platform cannot be observed. Any other failure (an unreadable entry, a vanished
 * directory) is an `unavailable` finding too, but only this class says so deliberately.
 */
class InventoryRefusal extends Error {
  readonly reason: RepositoryContentFinding['reason'];

  constructor(reason: 'changed' | 'limit' | 'unavailable') {
    super(reason);
    this.name = 'InventoryRefusal';
    this.reason = reason;
  }
}

function failure(error: unknown): RepositoryContentFinding['reason'] {
  return error instanceof InventoryRefusal ? error.reason : 'unavailable';
}

/** Bounded read of checkout bytes. Git metadata is outside this content observation. */
export async function inventoryRepository(
  checkout: string,
  limits: RepositoryInspectionLimits,
  budget = { deadline: performance.now() + limits.milliseconds, entries: 0, bytes: 0 },
): Promise<RepositoryInventory> {
  let root = path.resolve(checkout);
  let currentPath = '.';
  const result: RepositoryInventory = {
    complete: true,
    entries: [],
    bytes: 0,
    findings: [],
    findingsTruncated: false,
  };
  function check(depth: number) {
    if (
      depth > limits.depth ||
      budget.entries > limits.entries ||
      budget.bytes > limits.bytes ||
      performance.now() > budget.deadline
    )
      throw new InventoryRefusal('limit');
  }
  /*
   * What a finding says about the walk, and what it says about the content.
   *
   * Every finding used to make the inspection incomplete, which conflated two
   * different sentences. `limit`, `changed` and `unavailable` mean the walk did
   * not see everything it was asked about — that is incompleteness, and every
   * observation built on it must stay `unknown`. A symlink or a special file is
   * the opposite: the walk looked, found something the repository is not allowed
   * to ship, and said so. Reporting the second as incompleteness meant a
   * repository with one legitimate symlink could never produce a complete
   * inspection, and the observations it fed went `unknown` for a reason that had
   * nothing to do with them.
   */
  const NOT_LOOKED_AT: readonly RepositoryContentFinding['reason'][] = [
    'limit',
    'changed',
    'unavailable',
  ];
  function finding(relative: string, reason: RepositoryContentFinding['reason']) {
    if (NOT_LOOKED_AT.includes(reason)) result.complete = false;
    if (result.findings.length < limits.findings)
      result.findings.push({ path: relative.slice(0, 512), reason });
    else result.findingsTruncated = true;
  }
  async function file(
    target: string,
    relative: string,
    expected: Stats,
    chain: Anchor[],
  ) {
    await verifyChain(chain);
    const handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat();
      if (!before.isFile() || !same(before, expected))
        throw new InventoryRefusal('changed');
      await verifyChain(chain);
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        check(chain.length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        result.bytes += bytesRead;
        budget.bytes += bytesRead;
        check(chain.length);
        hash.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
      const after = await handle.stat();
      if (
        !same(before, after) ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        !same(after, await lstat(target))
      )
        throw new InventoryRefusal('changed');
      await verifyChain(chain);
      result.entries.push({
        path: relative,
        kind: 'file',
        mode: before.mode,
        digest: hash.digest('hex'),
      });
    } finally {
      await handle.close();
    }
  }
  async function walk(chain: Anchor[], relative: string) {
    check(chain.length);
    await verifyChain(chain);
    const directory = await opendir(anchoredPath(chain));
    for await (const entry of directory) {
      /*
       * `.git` is the repository's own machinery and exists once, at the root.
       * `node_modules` is other people's content and exists wherever a workspace
       * package was installed, so it is skipped at every depth — skipping only
       * the root one would have left a workspace measuring its packages'
       * dependencies and looked like a fix.
       */
      if (!relative && entry.name === '.git') continue;
      if (entry.name === INSTALLED_DEPENDENCIES) continue;
      /*
       * Build output is the same thing one tool over: put here by a compiler,
       * removable by it, and not what the repository says about itself. It is
       * skipped by evidence rather than by name, because `target` is a word a
       * repository may legitimately use for its own directory — `node_modules`
       * is not. A sibling `Cargo.toml` is what makes this one cargo's.
       *
       * Measured by a consumer after `node_modules` was excluded: 25,058 of
       * 33,053 entries were inside one `target`, the walk hit its limit there,
       * and every observation but identity went `unknown`. The number had
       * stopped answering "what is in this repository" and started answering
       * "was anything built here recently".
       */
      const here = anchoredPath(chain);
      if (
        SIBLING_EVIDENCE.some(
          (rule) =>
            entry.name === rule.directory && existsSync(path.join(here, rule.sibling)),
        )
      )
        continue;
      /*
       * The two skips whose evidence is inside the directory rather than beside
       * it, decided here — before the entry is counted — for the same reason the
       * ones above are: a skipped tree that still spends a budget entry is a
       * tree the ceiling can be reached by.
       *
       * `entry.isDirectory()` is the dirent's own answer and is not trusted for
       * anything but this: a link is reported as a link, so it falls through to
       * the finding below, and a file that were somehow reported as a directory
       * has no `pyvenv.cfg` inside it and is inspected normally.
       */
      if (entry.isDirectory()) {
        const candidate = path.join(here, entry.name);
        if (foreignByContents(candidate)) continue;
        if (entry.name === ESPHOME_BUILD_OUTPUT && esphomeBuildOutput(here)) continue;
      }
      budget.entries += 1;
      check(chain.length);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      currentPath = name;
      if (name.length > 512 || entry.name.includes('\\'))
        throw new InventoryRefusal('limit');
      const target = path.join(here, entry.name);
      const absolute = path.join(root, name);
      const metadata = await lstat(target);
      if (metadata.isSymbolicLink()) {
        finding(name, 'symlink');
        continue;
      }
      if (metadata.isFile()) {
        await file(target, name, metadata, chain);
        continue;
      }
      if (!metadata.isDirectory()) {
        finding(name, 'special-file');
        continue;
      }
      await verifyChain(chain);
      const handle = await open(
        target,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        const identity = await handle.stat();
        if (!same(identity, metadata)) throw new InventoryRefusal('changed');
        result.entries.push({
          path: name,
          kind: 'directory',
          mode: identity.mode,
          digest: '',
        });
        await walk([...chain, { handle, absolute, identity }], name);
      } finally {
        await handle.close();
      }
    }
    await verifyChain(chain);
  }
  try {
    if (process.platform !== 'linux' && process.platform !== 'darwin')
      throw new InventoryRefusal('unavailable');
    root = await realpath(path.resolve(root));
    const handle = await open(
      root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await walk([{ handle, absolute: root, identity: await handle.stat() }], '');
    } finally {
      await handle.close();
    }
  } catch (error) {
    finding(currentPath, failure(error));
  }
  result.entries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  result.findings.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return result;
}
