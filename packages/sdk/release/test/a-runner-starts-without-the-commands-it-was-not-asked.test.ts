import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SDK = path.resolve(import.meta.dir, '../..');
const RELEASE = 'release/src/';

/** Every module `entry` evaluates as it loads: static imports only, types and `import()` left out. */
function startOf(entry: string): Map<string, string | null> {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const reached = new Map<string, string | null>([[path.join(SDK, entry), null]]);
  for (const file of reached.keys()) {
    if (!file.endsWith('.ts')) continue;
    for (const { kind, path: specifier } of transpiler.scanImports(
      readFileSync(file, 'utf8'),
    )) {
      if (kind !== 'import-statement' || !specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), specifier);
      if (existsSync(target) && !reached.has(target)) reached.set(target, file);
    }
  }
  return reached;
}

/** The way from the entry to `module`, or null when its start does not hold it. */
function wayTo(reached: Map<string, string | null>, module: string): string[] | null {
  const way: string[] = [];
  let at: string | null | undefined = path.join(SDK, module);
  if (!reached.has(at)) return null;
  while (at) {
    way.push(path.relative(SDK, at));
    at = reached.get(at);
  }
  return way.reverse();
}

/*
 * A node starts its runner for one line of answer (`lock-file`, `launcher-settings`), several times in
 * one release. What these entries load, each start evaluates, and a schema costs as much to build as
 * to use: with every command's contracts in the start it took 0.6 s of processor, without them 0.2 s.
 */
const ENTRIES = [
  `${RELEASE}release/project-command.ts`,
  `${RELEASE}release/project-command-dispatch.ts`,
  `${RELEASE}runner/runner-inspection-commands.ts`,
  `${RELEASE}contract/project.ts`,
];

const NOT_AT_START = [
  /** Runs a stage's command: a question about the project runs none. */
  `${RELEASE}engine/command.ts`,
  `${RELEASE}engine/schema-core.ts`,
  `${RELEASE}engine/options-schema.ts`,
  /** Builds the runner that is already running. */
  `${RELEASE}artifact/bundle.ts`,
  /** Asks a node from the release machine. */
  `${RELEASE}transports/node-ask.ts`,
  `${RELEASE}transports/schemas.ts`,
  /** Expands a short declaration; a project that has none pays for nothing. */
  `${RELEASE}app/expand-declaration.ts`,
  `${RELEASE}adapters/systemd.ts`,
  `${RELEASE}host-apps/profile.ts`,
  `${RELEASE}node/run-place.ts`,
  `${RELEASE}release/lifecycle-events-contract.ts`,
  `${RELEASE}process/process-activation.ts`,
  `${RELEASE}traffic-switch/contract.ts`,
  `${RELEASE}epochs/baseline-contract.ts`,
  `${RELEASE}dev-stand/contract.ts`,
  'quality/src/participant-identity.ts',
];

describe('a runner starts without the commands it was not asked', () => {
  test.each(ENTRIES)('%s', (entry) => {
    const reached = startOf(entry);
    expect(
      NOT_AT_START.map((module) => wayTo(reached, module)).filter((way) => way !== null),
    ).toEqual([]);
  });

  test('every module named here exists, and the walk finds what a start does hold', () => {
    expect(NOT_AT_START.filter((module) => !existsSync(path.join(SDK, module)))).toEqual(
      [],
    );
    expect(
      wayTo(
        startOf(`${RELEASE}release/project-command.ts`),
        `${RELEASE}node/settings/contract.ts`,
      ),
    ).not.toBeNull();
    expect(
      wayTo(
        startOf(`${RELEASE}runner/runner-run-place.ts`),
        `${RELEASE}node/run-place.ts`,
      ),
    ).toEqual([`${RELEASE}runner/runner-run-place.ts`, `${RELEASE}node/run-place.ts`]);
  });
});

test('the package says a module nobody uses may be left out, and no module is loaded for its effect alone', async () => {
  const manifest: unknown = await Bun.file(path.join(SDK, 'package.json')).json();
  expect(manifest).toMatchObject({ sideEffects: false });
  const forEffect: string[] = [];
  for (const root of ['src', 'release/src', 'quality/src'])
    for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: path.join(SDK, root) }))
      if (/^import\s*['"]/m.test(readFileSync(path.join(SDK, root, file), 'utf8')))
        forEffect.push(`${root}/${file}`);
  expect(forEffect).toEqual([]);
});
