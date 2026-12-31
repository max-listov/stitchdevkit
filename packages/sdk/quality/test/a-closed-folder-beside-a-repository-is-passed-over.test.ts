import { expect, test } from 'bun:test';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';

const CLI = path.resolve(import.meta.dir, '../src/cli-run.ts');

/**
 * Beside a public repository lie a folder nobody may enter, one whose passport nobody may read and,
 * when `paired` says so, the private workspace with the names. Root enters every folder, so the
 * command runs as an account without it.
 */
const program = (paired: 'open' | 'closed-dictionary' | 'none') => `
  import { chmod, mkdir, writeFile } from 'node:fs/promises';
  import path from 'node:path';
  import { runSemanticCli } from ${JSON.stringify(CLI)};
  const base = path.join(process.env.TMPDIR!, 'projects');
  const repository = path.join(base, 'product');
  const passport = (name: string, rest: object) =>
    JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'acme/' + name, project: 'product', ...rest } });
  const write = async (file: string, text: string) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  await write(path.join(repository, '.passport.json'), passport('product', { policy: 'public-source' }));
  await write(path.join(repository, 'src/a.ts'), 'export const place = "Hidden Valley";');
  // Empty, so the account can still remove it: a killed run leaves nothing its next one trips over.
  await mkdir(path.join(base, 'a-closed'), { mode: 0o600 });
  await write(path.join(base, 'b-passport/.passport.json'), '{}');
  await chmod(path.join(base, 'b-passport/.passport.json'), 0o000);
  if (${JSON.stringify(paired)} !== 'none') {
    const names = path.join(base, 'z-private/.devkit/private-names.txt');
    await write(names, 'Hidden Valley');
    await write(
      path.join(base, 'z-private/.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'acme/product-dev', project: 'product', policy: 'own-private' },
        source: { repositoryId: 'acme/product', policy: 'public-source', documentationRoot: 'docs' },
      }),
    );
    if (${JSON.stringify(paired)} === 'closed-dictionary') await chmod(names, 0o000);
  }
  const said: string[] = [];
  const code = await runSemanticCli(['owner-leaks', 'src/a.ts'], {
    cwd: repository,
    packageRoot: repository,
    environment: {},
    out: (line: string) => said.push(line),
    err: (line: string) => said.push(line),
  });
  console.log(JSON.stringify({ code, said: said.join('\\n') }));
`;

test('a folder this account may not read is passed over and counted', async () => {
  expect(await runUnprivileged(program('none'))).toEqual({
    code: 0,
    said: expect.stringContaining('2 folder(s) beside the repository not searched'),
  });
});

test('the paired workspace is still found behind the closed ones', async () => {
  expect(await runUnprivileged(program('open'))).toEqual({
    code: 1,
    said: expect.stringContaining('private-name (Hidden Valley)'),
  });
});

test('a dictionary of the paired workspace that cannot be read still refuses', async () => {
  const answer = await runUnprivileged(program('closed-dictionary'));
  expect(answer).toMatchObject({
    code: 2,
    said: expect.stringContaining('private-names'),
  });
});
