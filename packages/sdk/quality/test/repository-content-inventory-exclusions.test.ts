import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  inspectRepositoryContent,
  verifyRepositoryContentReceipt,
} from '../src/repository-content.ts';
import type {
  RepositoryContentDeclaration,
  RepositoryContentFinding,
} from '../src/repository-content-contract.ts';
import type { RepositoryInventory } from '../src/repository-content-inventory.ts';
import { inventoryRepository } from '../src/repository-content-inventory.ts';
import { REPOSITORY_INSPECTION_LIMITS } from '../src/repository-content-limits.ts';
import { boundaryFindings } from '../src/repository-content-observations.ts';
import {
  createRepositoryContentFixture,
  layoutOf,
} from './repository-content-test-helpers.ts';

const tempRoot = temporaryRoots();
const fixture = () => createRepositoryContentFixture(tempRoot);

test('symlink leaves and directories are refused without reading outside bytes', async () => {
  const input = await fixture();
  const outside = await tempRoot('outside-content-');
  await writeFile(path.join(outside, 'secret'), 'do not read');
  await symlink(outside, path.join(input.root, 'src/link'));
  await symlink(path.join(outside, 'secret'), path.join(input.root, 'src/file'));
  const receipt = await inspectRepositoryContent(input);
  /*
   * The walk saw both links and refused them without reading through either.
   * That is a finding about content and not a failure to look, so the
   * inspection stays complete — it used to say otherwise, and a repository with
   * one legitimate symlink could then never report a complete inspection.
   */
  expect(receipt.complete).toBe(true);
  expect(receipt.observations.contentBoundary.status).toBe('violation');
  expect(receipt.findings).toContainEqual({ path: 'src/link', reason: 'symlink' });
  expect(receipt.findings).toContainEqual({ path: 'src/file', reason: 'symlink' });
  expect(JSON.stringify(receipt)).not.toContain('do not read');
  /* Complete, so it verifies: the refusal below belongs to a walk that stopped. */
  expect(await verifyRepositoryContentReceipt(input, receipt)).toEqual(receipt);
});

/**
 * An incomplete walk does not know what it did not reach.
 *
 * Measured at a consumer on a working tree with dependencies installed: the
 * inspection spent its whole entry budget inside `node_modules`, and the verdict
 * accused the repository of missing `docs` and `docs/backlog` — both present,
 * neither visited. The same run already reported the inspection as incomplete,
 * so the accusation added nothing except a false one, and the measure it fed
 * answered "are dependencies installed" rather than "what is in this repository".
 */
test('a root the walk never reached is not called missing', () => {
  const declaration: RepositoryContentDeclaration = {
    schemaVersion: 1,
    repositoryId: 'owner/repo',
    role: 'source',
    policy: 'public-source',
    documentationRoots: ['docs'],
    backlogRoots: ['docs/backlog'],
    surfaces: [{ path: 'src', classification: 'deliverable' }],
  };
  const inventory: RepositoryInventory = {
    entries: [{ path: 'src', kind: 'directory', digest: 'x'.repeat(64), mode: 0o755 }],
    findings: [],
    complete: false,
    bytes: 0,
    findingsTruncated: false,
  };
  const roots = (found: RepositoryContentFinding[]) =>
    found.filter((finding) => finding.reason === 'missing-root').map((f) => f.path);

  expect(roots(boundaryFindings(declaration, inventory))).toEqual([]);

  /* The control: a complete walk that did not find it means it is not there. */
  expect(roots(boundaryFindings(declaration, { ...inventory, complete: true }))).toEqual([
    'docs',
    'docs/backlog',
  ]);
});

/**
 * The walk measures what the repository owns.
 *
 * Measured at a consumer on a working tree: eight symlink findings, all inside
 * `node_modules/.bin`; the entry budget spent before the walk reached `docs`;
 * a `violation` on a repository whose own content was never looked at. The same
 * repository is green with dependencies removed, so the number was reporting
 * whether an install had run.
 */
test('installed dependencies are not the repository, at any depth', async () => {
  const input = await fixture();
  /* A symlink is an unconditional finding, so it proves whether the walk went in. */
  await mkdir(path.join(input.root, 'node_modules/.bin'), { recursive: true });
  await symlink('../somewhere', path.join(input.root, 'node_modules/.bin/tool'));
  await mkdir(path.join(input.root, 'packages/one/node_modules/.bin'), {
    recursive: true,
  });
  await symlink(
    '../elsewhere',
    path.join(input.root, 'packages/one/node_modules/.bin/tool'),
  );
  layoutOf(input).surfaces.push({ path: 'packages', classification: 'deliverable' });

  const receipt = await inspectRepositoryContent(input);

  expect(receipt.findings.filter((finding) => finding.reason === 'symlink')).toEqual([]);
  expect(receipt.complete).toBe(true);
});

/* The control: a symlink the repository does own is still found. */
test('a symlink outside installed dependencies is still a finding', async () => {
  const input = await fixture();
  await symlink('../somewhere', path.join(input.root, 'src/tool'));

  const receipt = await inspectRepositoryContent(input);

  expect(
    receipt.findings.filter((finding) => finding.reason === 'symlink').map((f) => f.path),
  ).toEqual(['src/tool']);
});

/**
 * What a finding says about the walk, and what it says about the content.
 *
 * Every finding used to make the inspection incomplete, so a repository with one
 * legitimate symlink could never produce a complete inspection, and observations
 * that had nothing to do with it went `unknown`. `limit`, `changed` and
 * `unavailable` mean the walk did not see what it was asked about; a symlink
 * means it looked and found something.
 */
test('a symlink is something the walk saw, not something it missed', async () => {
  const input = await fixture();
  await symlink('../somewhere', path.join(input.root, 'src/tool'));

  const receipt = await inspectRepositoryContent(input);

  expect(receipt.findings.map((finding) => finding.reason)).toContain('symlink');
  expect(receipt.complete).toBe(true);
  expect(receipt.observations.documentation.status).not.toBe('unknown');
});

/**
 * Build output is other people's content one tool over.
 *
 * Measured by a consumer after `node_modules` was excluded: 25,058 of 33,053
 * entries were inside one `target`, the walk hit its limit there, and every
 * observation but identity went `unknown`. It is skipped by evidence rather
 * than by name — `target` is a word a repository may use for its own directory,
 * and a sibling `Cargo.toml` is what makes this one cargo's.
 */
test('cargo build output is not the repository, and a bare target still is', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'crate/target'), { recursive: true });
  await writeFile(path.join(input.root, 'crate/Cargo.toml'), '[package]\n');
  await symlink('../elsewhere', path.join(input.root, 'crate/target/link'));
  /* No Cargo.toml beside this one, so it is somebody's directory. */
  await mkdir(path.join(input.root, 'src/target'), { recursive: true });
  await symlink('../elsewhere', path.join(input.root, 'src/target/link'));
  layoutOf(input).surfaces.push({ path: 'crate', classification: 'deliverable' });

  const receipt = await inspectRepositoryContent(input);

  expect(
    receipt.findings.filter((finding) => finding.reason === 'symlink').map((f) => f.path),
  ).toEqual(['src/target/link']);
});

/**
 * A Python environment is not named — it is marked.
 *
 * `.venv`, `venv`, `env` and a bare project name are all in use for the same
 * thing, so a name-based skip would miss four of them and, worse, would skip a
 * repository's own `env` directory. What every one of them carries is the file
 * the interpreter writes when it creates the environment. Measured at one
 * consumer: five environments, 81,611 entries — half a tree that was over the
 * inspection ceiling and therefore never completely inspected at all.
 */
test('a python environment is skipped by its marker, and the same name without one is not', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'tools/env/lib'), { recursive: true });
  await writeFile(path.join(input.root, 'tools/env/pyvenv.cfg'), 'home = /usr\n');
  await writeFile(path.join(input.root, 'tools/env/lib/site.py'), 'x = 1\n');
  /* The control: the same name, no marker, so it is the repository's own. */
  await mkdir(path.join(input.root, 'src/env'), { recursive: true });
  await writeFile(path.join(input.root, 'src/env/config.ts'), 'export const x = 1;\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('src/env/config.ts');
  expect(
    inventory.entries.map((entry) => entry.path).filter((p) => p.startsWith('tools/env')),
  ).toEqual([]);
});

/**
 * A nested clone is another repository's content, tracked by another history.
 *
 * Its own `.git` says so whatever the directory is called, and the root is never
 * a candidate — the check runs on directories the walk is about to enter, and
 * the checkout is not one of them. Measured at one consumer: about 21,000
 * entries in nested clones of other people's repositories.
 */
test('a nested repository is skipped by its own .git, and a plain directory is not', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'vendor/tool/.git'), { recursive: true });
  await writeFile(
    path.join(input.root, 'vendor/tool/.git/HEAD'),
    'ref: refs/heads/main\n',
  );
  await writeFile(path.join(input.root, 'vendor/tool/main.c'), 'int main(){}\n');
  /* The control: the same shape without a repository inside it. */
  await mkdir(path.join(input.root, 'vendor/own'), { recursive: true });
  await writeFile(path.join(input.root, 'vendor/own/main.c'), 'int main(){}\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('vendor/own/main.c');
  expect(
    inventory.entries
      .map((entry) => entry.path)
      .filter((p) => p.startsWith('vendor/tool')),
  ).toEqual([]);
});

/**
 * PlatformIO's build output, told from a directory by the file it was built from.
 *
 * The same pair as cargo's, one tool over: measured at one consumer as about
 * 18,500 entries across thirteen of them.
 */
test('platformio output is skipped beside its ini, and a bare .pio is not', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'firmware/.pio/build'), { recursive: true });
  await writeFile(path.join(input.root, 'firmware/platformio.ini'), '[env]\n');
  await writeFile(path.join(input.root, 'firmware/.pio/build/app.elf'), 'ELF\n');
  /* The control: no ini beside it, so nothing says this is a build. */
  await mkdir(path.join(input.root, 'src/.pio'), { recursive: true });
  await writeFile(path.join(input.root, 'src/.pio/notes.md'), 'kept\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('src/.pio/notes.md');
  expect(
    inventory.entries
      .map((entry) => entry.path)
      .filter((p) => p.startsWith('firmware/.pio')),
  ).toEqual([]);
});

/**
 * ESPHome's build output, whose evidence is a sibling of a shape rather than a
 * sibling with a name.
 *
 * The configuration file is named after the device, so there is nothing fixed to
 * look for — what makes a YAML file this tool's configuration is its top-level
 * `esphome:` key, and that is read rather than assumed. A `.esphome` beside YAML
 * declaring something else is inspected like any other directory, which is the
 * control below.
 */
test('esphome output is skipped beside a firmware config, and not beside other yaml', async () => {
  const input = await fixture();
  await mkdir(path.join(input.root, 'firmware/.esphome/build'), { recursive: true });
  await writeFile(
    path.join(input.root, 'firmware/sensor.yaml'),
    'esphome:\n  name: sensor\n',
  );
  await writeFile(path.join(input.root, 'firmware/.esphome/build/app.bin'), 'BIN\n');
  /* The control: yaml that is not a firmware configuration. */
  await mkdir(path.join(input.root, 'src/.esphome'), { recursive: true });
  await writeFile(path.join(input.root, 'src/config.yaml'), 'service:\n  name: api\n');
  await writeFile(path.join(input.root, 'src/.esphome/notes.md'), 'kept\n');

  const inventory = await inventoryRepository(input.root, REPOSITORY_INSPECTION_LIMITS);

  expect(inventory.entries.map((entry) => entry.path)).toContain('src/.esphome/notes.md');
  expect(
    inventory.entries
      .map((entry) => entry.path)
      .filter((p) => p.startsWith('firmware/.esphome')),
  ).toEqual([]);
});
