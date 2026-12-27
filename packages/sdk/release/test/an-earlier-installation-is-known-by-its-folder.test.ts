import { describe, expect, test } from 'bun:test';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import {
  type ProductInstallerDeclaration,
  proveProductInstaller,
  renderProductInstaller,
} from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  commonRelease,
  demoArchiveInstaller,
  demoInstaller,
} from './fixtures/installable-common.ts';
import { demoProduct } from './fixtures/installable-demo.ts';
import { installerMachine } from './fixtures/installer-machine.ts';

const roots = temporaryRoots();

const described = {
  settleEarlier: ['service', 'start'],
  earlier: { link: 'service/current', leadsTo: 'releases/{version}-*' },
};
const withEarlier = {
  ...demoInstaller,
  ...described,
} satisfies ProductInstallerDeclaration;

const DATA = '.local/share/demo-tool';

/** The programs of this system in one folder, without a Bun among them. */
async function systemWithoutBun(): Promise<string> {
  const programs = await roots('system-without-bun-');
  for (const folder of ['/usr/bin', '/bin'])
    for (const name of await readdir(folder))
      if (name !== 'bun')
        // tolerates: both folders may hold one name, and the first is the one a PATH finds.
        await symlink(path.join(folder, name), path.join(programs, name)).catch(() => {});
  return programs;
}
const QUIET = 'usage: demo-tool <command>';

/** A machine with an installation that tells its version by its folder alone: it answers every unknown word with its help. */
async function earlierMachine(folder = 'releases/0.6.1-570d5b9a1dfd') {
  const machine = await installerMachine();
  const { root, file, run, command } = machine;
  const service = file(`${DATA}/service`);
  await mkdir(path.join(service, folder, 'bin'), { recursive: true });
  await symlink(folder, path.join(service, 'current'));
  await writeFileExactMode(
    path.join(service, folder, 'bin/host'),
    `#!/bin/sh
shift
echo "0.6.1 heard $*" >>"$HOME/calls"
if [ "$*" = 'service start' ] && [ -e "$HOME/agent" ] && [ "$(cat "$HOME/agent")" != 0.6.1 ]; then
  echo "refusing to downgrade the agent" >&2
  exit 1
fi
if [ "$*" = 'service start' ]; then echo 0.6.1 >"$HOME/service"; else echo '${QUIET}'; fi
`,
    { mode: 0o755 },
  );
  await mkdir(path.dirname(command), { recursive: true });
  const within = path.join(service, 'current');
  const own = `#!/bin/sh\nexec '${within}/bin/host' '${within}/ctl/demo.js' "$@"\n`;
  const put = async (text: string) => {
    await rm(command, { force: true });
    await writeFileExactMode(command, text, { mode: 0o755 });
  };
  return {
    ...machine,
    service,
    within,
    own,
    put,
    release: async (
      version: string,
      declaration: ProductInstallerDeclaration = withEarlier,
    ) => await commonRelease(path.join(root, version), version, declaration),
    back: async () =>
      await run([file(`${DATA}/program/install.sh`), '--previous', '--json']),
    answer: async () => (await run([command, '--version'])).stdout.trim(),
  };
}

describe('a command that does not tell its version', () => {
  test.each([
    ['one program', withEarlier],
    ['an archive', { ...demoArchiveInstaller, ...described }],
  ])(
    'is updated to %s, returns as it was and goes forward again',
    async (_, declaration) => {
      const machine = await earlierMachine();
      const { put, own, install, release, command, answer, back, read, file } = machine;
      await put(own);
      expect(await install(await release('1.1.0', declaration))).toMatchObject({
        exitCode: 0,
        report: expect.stringContaining('"action":"updated","fromVersion":"0.6.1"'),
      });
      for (const _time of [1, 2]) {
        await rm(file('calls'));
        expect(await back()).toMatchObject({
          exitCode: 0,
          report: expect.stringContaining('"fromVersion":"1.1.0","toVersion":"0.6.1"'),
        });
        expect(await readFile(command, 'utf8')).toBe(own);
        expect(await read('service')).toBe('0.6.1');
        /* It would have answered `settle` with its help and the code 0, and that says nothing. */
        expect(await read('calls')).not.toContain('settle');
        expect(await back()).toMatchObject({ exitCode: 0 });
        expect(await answer()).toBe('demo-tool 1.1.0');
        expect(await read('service')).toBe('1.1.0');
      }
    },
  );

  test('is known as a link through the folder too, and comes back as the link', async () => {
    const { within, command, install, release, back, answer } = await earlierMachine();
    await symlink(path.join(within, 'bin/host'), command);
    expect(await install(await release('1.1.0'))).toMatchObject({ exitCode: 0 });
    expect(await answer()).toBe('demo-tool 1.1.0');
    expect(await back()).toMatchObject({ exitCode: 0 });
    expect(await readlink(command)).toBe(path.join(within, 'bin/host'));
  });

  test('comes back when the new version does not start', async () => {
    const machine = await earlierMachine();
    const { put, own, install, release, command, read, file } = machine;
    await put(own);
    await writeFile(file('refuses-1.1.0'), '3');
    expect(await install(await release('1.1.0'))).toMatchObject({ exitCode: 1 });
    expect(await readFile(command, 'utf8')).toBe(own);
    expect(await read('service')).toBe('0.6.1');
  });

  test('is not replaced with an older release', async () => {
    const { put, own, install, release } = await earlierMachine();
    await put(own);
    expect(await install(await release('0.5.0'))).toMatchObject({
      exitCode: 2,
      reason:
        'Demo Tool 0.6.1 is installed. It is not replaced with the older version 0.5.0.',
    });
  });

  test('has no version once its program is gone, and then it cannot return', async () => {
    const machine = await earlierMachine();
    const { put, own, install, release, service, back, answer } = machine;
    await put(own);
    await install(await release('1.1.0'));
    await rm(service, { recursive: true });
    expect(await back()).toMatchObject({
      exitCode: 1,
      reason:
        'The previous version of Demo Tool does not start on this computer. Nothing was changed.',
    });
    expect(await answer()).toBe('demo-tool 1.1.0');
  });

  test('may have the version alone in the name of its folder', async () => {
    const { put, own, install, release } = await earlierMachine('0.7.0-beta.1');
    await put(own);
    const earlier = { link: 'service/current', leadsTo: '{version}' };
    expect(
      await install(await release('1.1.0', { ...withEarlier, earlier })),
    ).toMatchObject({
      exitCode: 0,
      report: expect.stringContaining('"fromVersion":"0.7.0-beta.1"'),
    });
  });
});

describe('an earlier version that takes nothing over from a newer one', () => {
  const leaving = { ...withEarlier, leaveForEarlier: ['agent', 'leave=0.6.1'] };
  const withAgent = async (declaration: ProductInstallerDeclaration = leaving) => {
    const machine = await earlierMachine();
    const { put, own, file, release } = machine;
    await put(own);
    await writeFile(file('agent'), '0.6.1');
    return { ...machine, newer: await release('1.1.0', declaration) };
  };

  test('returns after the newer one handed over, and going forward asks it nothing', async () => {
    const { install, newer, back, read, file, own, command } = await withAgent();
    expect(await install(newer)).toMatchObject({ exitCode: 0 });
    expect(await read('agent')).toBe('1.1.0');
    for (const _time of [1, 2]) {
      await rm(file('calls'));
      expect(await back()).toMatchObject({ exitCode: 0 });
      expect(await readFile(command, 'utf8')).toBe(own);
      expect(await read('agent')).toBe('0.6.1');
      expect(await read('calls')).toContain('left 1.1.0\n0.6.1 heard service start');
      await rm(file('calls'));
      expect(await back()).toMatchObject({ exitCode: 0 });
      expect(await read('agent')).toBe('1.1.0');
      expect(await read('calls')).not.toMatch(/left|heard agent/);
    }
  });

  test('stays away without that word, and the newer one goes on', async () => {
    const { install, newer, back, read, answer } = await withAgent(withEarlier);
    await install(newer);
    expect(await back()).toMatchObject({
      exitCode: 1,
      reason: expect.stringContaining('refusing to downgrade the agent'),
    });
    expect(await answer()).toBe('demo-tool 1.1.0');
    expect(await read('service')).toBe('1.1.0');
  });

  test('the newer one stays and takes back what it let go when it cannot hand over', async () => {
    const { install, newer, back, read, answer, file } = await withAgent();
    await install(newer);
    await writeFile(file('holds-1.1.0'), '');
    const stays =
      'Demo Tool 1.1.0 could not hand over to version 0.6.1. The agent is busy. Version 1.1.0 stays';
    expect(await back()).toMatchObject({ exitCode: 1, reason: `${stays} and runs.` });
    expect(await answer()).toBe('demo-tool 1.1.0');
    expect(await read('agent')).toBe('1.1.0');
    await writeFile(file('refuses-1.1.0'), '3');
    expect(await back()).toMatchObject({
      exitCode: 1,
      reason: `${stays}, but it did not confirm that its service runs.`,
    });
    /* Nothing was noted as begun, so the next return is a return and not the end of this one. */
    await Promise.all([rm(file('holds-1.1.0')), rm(file('refuses-1.1.0'))]);
    expect(await back()).toMatchObject({ exitCode: 0 });
    expect(await read('agent')).toBe('0.6.1');
  });

  test('is back after an update that took over and then failed, whether or not it could hand over', async () => {
    for (const holds of [false, true]) {
      const { install, newer, read, file, own, command } = await withAgent();
      await writeFile(file('refuses-1.1.0'), '3');
      if (holds) await writeFile(file('holds-1.1.0'), '');
      expect(await install(newer)).toMatchObject({
        exitCode: 1,
        reason:
          'Demo Tool 1.1.0 does not start. The port is taken. Version 0.6.1 is back and runs.',
      });
      expect(await readFile(command, 'utf8')).toBe(own);
      expect(await read('agent')).toBe('0.6.1');
      expect(await read('service')).toBe('0.6.1');
    }
  });

  test('a version that knows `settle` returns without it', async () => {
    const machine = await installerMachine();
    const { root, install, run, file, read } = machine;
    for (const version of ['1.0.0', '1.1.0'])
      await install(await commonRelease(path.join(root, version), version, leaving));
    await run([file(`${DATA}/program/install.sh`), '--previous']);
    expect(await read('calls')).not.toContain('left');
    expect(await read('service')).toBe('1.0.0');
  });
});

describe('a command that is a script for Bun, where Bun is not on the PATH', () => {
  const machineOf = async () => {
    const machine = await installerMachine({ PATH: await systemWithoutBun() });
    const { file, command } = machine;
    await mkdir(path.dirname(command), { recursive: true });
    await writeFileExactMode(
      command,
      `#!/usr/bin/env bun
const { HOME } = process.env;
const said = process.argv.slice(2).join(' ');
if (said === '--version') console.log('demo-tool 1.0.0');
else if (said === 'service start')
  /* What it starts needs Bun as well. */
  process.exit(Bun.spawnSync(['bun', '-e', \`await Bun.write('\${HOME}/service', '1.0.0')\`]).exitCode);
else process.exit(1);
`,
      { mode: 0o755 },
    );
    return { ...machine, bun: file('.bun/bin/bun') };
  };
  const older = { ...demoInstaller, settleEarlier: ['service', 'start'] };

  test('is updated, returns with its service and goes forward again', async () => {
    const { root, bun, install, run, file, read, command } = await machineOf();
    const before = await readFile(command, 'utf8');
    await mkdir(path.dirname(bun), { recursive: true });
    await symlink(process.execPath, bun);
    expect(
      await install(await commonRelease(path.join(root, 'new'), '1.1.0', older)),
    ).toMatchObject({
      exitCode: 0,
      report: expect.stringContaining('"action":"updated","fromVersion":"1.0.0"'),
    });
    const back = () => run([file(`${DATA}/program/install.sh`), '--previous', '--json']);
    expect(await back()).toMatchObject({
      exitCode: 0,
      report: expect.stringContaining('"toVersion":"1.0.0"'),
    });
    expect(await readFile(command, 'utf8')).toBe(before);
    expect(await read('service')).toBe('1.0.0');
    expect(await back()).toMatchObject({ exitCode: 0 });
    expect(await read('service')).toBe('1.1.0');
  });

  test('is not called somebody else when it cannot start at all', async () => {
    const { root, install, command } = await machineOf();
    /* Bun itself may lie in /usr/local/bin of the computer that runs this. */
    const before = '#!/usr/bin/env a-runtime-nobody-has\n';
    await rm(command);
    await writeFileExactMode(command, before, { mode: 0o755 });
    const release = await commonRelease(path.join(root, 'new'), '1.1.0', older);
    const refused = await install(release);
    expect(refused.exitCode).toBe(2);
    expect(refused.reason).toStartWith(`${command} does not start here (code 127: `);
    expect(refused.reason).toContain('a-runtime-nobody-has');
    expect(refused.reason).toEndWith(`mv '${command}' '${command}.mine'`);
    expect(await readFile(command, 'utf8')).toBe(before);
  });
});

test('a file of somebody else stays, whatever it says of the folder', async () => {
  const machine = await earlierMachine();
  const { put, own, within, install, release, command, file, root } = machine;
  const host = `'${within}/bin/host'`;
  const described = await release('1.1.0');
  const plain = await commonRelease(path.join(root, 'plain'), '1.1.0', demoInstaller);
  const refused = async (from: string, what: string) => {
    const before = await lstat(command);
    expect(await install(from), what).toMatchObject({
      exitCode: 2,
      reason: expect.stringContaining('is not a command of Demo Tool'),
    });
    expect((await lstat(command)).ino, what).toBe(before.ino);
  };
  await put(own);
  await refused(plain, 'the product describes no earlier installation');
  for (const [what, text] of Object.entries({
    'more than one command': `#!/bin/sh\nexport MY_SETTING=1\nexec ${host} "$@"\n`,
    'only a mention': `#!/bin/sh\n# exec ${host}\necho ${host}\n`,
    'another program with the folder as an argument': `#!/bin/sh\nexec env ${host} "$@"\n`,
    'a program past the link': `#!/bin/sh\nexec '${file(`${DATA}/service/releases/0.6.1-570d5b9a1dfd/bin/host`)}' "$@"\n`,
    'no script': `exec ${host} "$@"\n`,
  })) {
    await put(text);
    await refused(described, what);
  }
  await rm(command);
  await writeFileExactMode(file('mine'), own, { mode: 0o755 });
  await symlink(file('mine'), command);
  await refused(described, 'a link to a file of their own');
});

test('a description that cannot be meant is refused', () => {
  const written = (change: Partial<ProductInstallerDeclaration>) => () =>
    renderProductInstaller({ ...withEarlier, ...change });
  expect(written({})).not.toThrow();
  expect(written({ settleEarlier: undefined })).toThrow('knows no `settle` either');
  const leaveForEarlier = ['agent', 'leave'];
  expect(written({ leaveForEarlier })).not.toThrow();
  for (const without of [
    { settle: undefined },
    { settleEarlier: undefined, earlier: undefined },
  ])
    expect(written({ leaveForEarlier, ...without })).toThrow('.leaveForEarlier');
  for (const link of ['program/current', 'program', '../current', '/current', 'a b'])
    expect(written({ earlier: { link, leadsTo: '{version}' } }), link).toThrow(
      'at earlier.',
    );
  for (const leadsTo of ['releases', '{version}/bin', '../{version}', '*-{version}'])
    expect(written({ earlier: { link: 'current', leadsTo } }), leadsTo).toThrow(
      'at earlier.',
    );
});

test('the proof installs over what the product describes, and is red for an installer that does not know it', async () => {
  const root = await roots('earlier-proof-');
  const proved = async (name: string, declaration: ProductInstallerDeclaration) => {
    const [older = '', newer = ''] = await Promise.all(
      ['1.0.0', '1.1.0'].map((version) =>
        commonRelease(path.join(root, name, version), version, declaration),
      ),
    );
    const { checks } = await proveProductInstaller({
      product: demoProduct,
      installer: withEarlier,
      folder: newer,
      olderFolder: older,
    });
    return checks
      .filter(({ id, outcome }) => outcome !== 'passed' || id === 'earlier-installation')
      .map(({ id, outcome, detail }) => ({ id, outcome, detail }));
  };
  const [knows, ignores] = await Promise.all([
    proved('knows', withEarlier),
    proved('ignores', demoInstaller),
  ]);
  expect(knows).toEqual([
    {
      id: 'earlier-installation',
      outcome: 'passed',
      detail: '1.0.0 in service/current → 1.1.0, and it returns as it was',
    },
  ]);
  expect(ignores).toEqual([
    expect.objectContaining({ id: 'earlier-installation', outcome: 'failed' }),
  ]);
});
