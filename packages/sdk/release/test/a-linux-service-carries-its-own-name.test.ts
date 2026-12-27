import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createEngineOwnedReleasePaths,
  isEngineOwnedReleaseStatusLine,
} from '../src/engine/owned-release-paths.ts';
import { systemdEffectiveBindingMatches } from '../src/host-apps/systemd-observation.ts';
import { parseUnitFileDirectives } from '../src/launch-diff/systemd-unit-text.ts';
import { parseShownUnits } from '../src/runtime/driver/systemd-ownership.ts';
import { namedLauncher, renderExecStart } from '../src/supervisor/named-launcher.ts';
import {
  launchedFile,
  writeNamedLauncher,
} from '../src/supervisor/named-launcher-files.ts';
import { decodeExecStart } from '../src/supervisor/systemd-unit-values.ts';

const roots = temporaryRoots();
const RELEASE = '/srv/example/releases/a/.release/systemd';
const BUN = '/var/lib/node/runtimes/bun-1.0.0-aaaaaaaaaaaa/bun';
const ARGV = [BUN, '--smol', '/srv/example/releases/a/server.js', 'a b'];

describe('the name of a service on Linux', () => {
  test('a runtime starts through a link with the name of the service, and keeps its own argv[0]', () => {
    const named = namedLauncher(RELEASE, 'example-api.service', BUN);
    expect(named).toEqual({ link: `${RELEASE}/process-names/example-api`, target: BUN });
    expect(renderExecStart(ARGV, named)).toBe(
      `@"${RELEASE}/process-names/example-api" "${BUN}" "--smol" "/srv/example/releases/a/server.js" "a b"`,
    );
  });

  test('a program that is no shared runtime starts as itself', () => {
    const program = '/srv/example/bin/example-server';
    expect(namedLauncher(RELEASE, 'example-api.service', program)).toBeNull();
    expect(renderExecStart([program], null)).toBe(`"${program}"`);
  });

  test('every reader of a unit sees the argv the process reports, in the named form and in the plain one', () => {
    const named = namedLauncher(RELEASE, 'example-api.service', BUN);
    for (const start of [renderExecStart(ARGV, named), renderExecStart(ARGV, null)]) {
      const unit = `[Service]\nExecStart=${start}\n`;
      expect(decodeExecStart(unit)?.argv).toEqual(ARGV);
      expect(parseUnitFileDirectives(unit).execStartArgv).toEqual(ARGV);
    }
  });

  test('the script behind the link is the program of the unit, and an invented argv[0] is still ignored', () => {
    const shown = (program: string, argv: string) =>
      parseShownUnits(
        `Id=example.service\nExecStart={ path=${program} ; argv[]=${argv} ; ignore_errors=no ; }`,
      ).get('example.service')?.program;
    expect(
      shown(`${RELEASE}/process-names/example-api`, `${BUN} /srv/example/server.js`),
    ).toBe('/srv/example/server.js');
    expect(shown('/tmp/rogue/tool', `${BUN} /srv/example/server.js`)).toBe(
      '/tmp/rogue/tool',
    );
  });

  test('a link leads to the runtime of its release, and is led to another one in place', async () => {
    const place = await roots('service-names-');
    const [first, second] = [
      path.join(place, 'one', 'bun'),
      path.join(place, 'two', 'bun'),
    ];
    for (const file of [first, second]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, '');
    }
    const link = path.join(place, 'process-names', 'example-api');
    await writeNamedLauncher({ link, target: first });
    await writeNamedLauncher({ link, target: first });
    expect(await launchedFile(link)).toBe(first);
    await writeNamedLauncher({ link, target: second });
    expect(await readlink(link)).toBe(second);
    expect(await readdir(path.dirname(link))).toEqual(['example-api']);
  });

  test('the installed binding is judged by the file the link leads to', async () => {
    const place = await roots('service-names-');
    const link = path.join(place, 'process-names', 'example-api');
    await mkdir(path.dirname(link), { recursive: true });
    await symlink('/srv/another/bun', link);
    const binding = {
      execStart: `{ path=${link} ; argv[]=${BUN} server.js ; ignore_errors=no ; }`,
      environmentFiles: ['/srv/example/state/api.environment (ignore_errors=no)'],
      executable: BUN,
      environmentFile: '/srv/example/state/api.environment',
    };
    const judged = async () =>
      systemdEffectiveBindingMatches({ ...binding, launched: await launchedFile(link) });
    expect(await judged()).toBe(false);
    await writeNamedLauncher({ link, target: BUN });
    expect(await judged()).toBe(true);
  });

  test("the link is the engine's own file in a release, and another one beside it is not", () => {
    const owned = createEngineOwnedReleasePaths(['example-api.service']);
    const line = (name: string) => `?? .release/systemd/process-names/${name}`;
    expect(isEngineOwnedReleaseStatusLine(line('example-api'), owned)).toBe(true);
    expect(isEngineOwnedReleaseStatusLine(line('example-web'), owned)).toBe(false);
  });
});
