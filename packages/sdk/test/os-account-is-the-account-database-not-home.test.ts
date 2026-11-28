import { expect, test } from 'bun:test';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { osAccountOf } from '../src/os-account.ts';

const osAccountModule = import.meta.resolve('../src/os-account.ts');
const roots = temporaryRoots();

test('the account database answers the home and group of an account, whatever HOME says', async () => {
  const uid = process.getuid?.() ?? -1;
  /* Asked of the shell's own lookup of the account's name, not of `HOME`. */
  const name = await requireProcess(['id', '-un'], '/');
  const home = await requireProcess(
    ['sh', '-c', 'eval "printf %s ~$1"', 'sh', name],
    '/',
  );
  const gid = Number(await requireProcess(['id', '-g'], '/'));
  expect(await osAccountOf(uid)).toEqual({ home, gid });

  const elsewhere = await requireProcess(
    [
      process.execPath,
      '-e',
      `const { osAccountOf } = await import(${JSON.stringify(osAccountModule)}); console.log(JSON.stringify(await osAccountOf(${uid})));`,
    ],
    '/',
    { environmentWith: { HOME: absentPath(await roots('os-account-home-'), 'home') } },
  );
  expect(JSON.parse(elsewhere)).toEqual({ home, gid });

  await expect(osAccountOf(2 ** 31 - 2)).rejects.toThrow(
    'os-account-unknown: no account has uid 2147483646',
  );
});
