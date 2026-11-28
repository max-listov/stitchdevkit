import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  nginxDescendants,
  nginxFileDirectives,
  parseEffectiveNginxConfig,
} from '../src/node/nginx/nginx-grammar.ts';
import { command } from './fixtures/route-logging-process.ts';

const tempRoot = temporaryRoots();

function section(file: string, contents: string): string {
  return `# configuration file ${file}:\n${contents}\n`;
}

const rootFile = '/etc/nginx/nginx.conf';
const emptyInclude = 'include /etc/nginx/modules-enabled/*.conf;';

test('quoted empty and separator map keys preserve values and exact source spans', () => {
  const keys = ["''", '""', "'{'", "'}'", "';'"];
  for (const key of keys) {
    const contents = `map $http_upgrade $http_connection { default upgrade; ${key} close; }`;
    const tree = parseEffectiveNginxConfig(contents);
    expect(tree.unresolved).toEqual([]);
    expect(tree.directives[0]?.children?.[1]).toMatchObject({
      name: key.slice(1, -1),
      args: ['close'],
    });
    const directive = nginxFileDirectives(contents, rootFile).find(
      (entry) => entry.directive.name === key.slice(1, -1),
    );
    if (!directive) throw new Error('Map key lost its source span');
    expect(contents.slice(directive.start, directive.end)).toBe(`${key} close;`);
  }
  for (const invalid of [';', '{', "map a b { 'unterminated close; }"])
    expect(() => parseEffectiveNginxConfig(invalid)).toThrow();
});

test('real nginx accepts the empty map keys the parser retains', async () => {
  const root = await tempRoot('nginx-empty-map-key-');
  const file = path.join(root, 'nginx.conf');
  const executable = Bun.which('nginx', {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  });
  if (!executable) throw new Error('native nginx fixture executable unavailable');
  for (const key of ["''", '""']) {
    await writeFile(
      file,
      `pid ${root}/nginx.pid; error_log stderr; events {}\nhttp { map $http_upgrade $http_connection { default upgrade; ${key} close; } }`,
    );
    const dump = await command([executable, '-p', `${root}/`, '-c', file, '-T']);
    expect(dump.exitCode).toBe(0);
    expect(dump.stderr).toContain('test is successful');
    const tree = parseEffectiveNginxConfig(dump.stdout);
    expect(nginxDescendants(tree.directives, 'map')[0]?.children?.[1]).toMatchObject({
      name: '',
      args: ['close'],
    });
  }
});

test('a selected server closure keeps the main configuration prefix for relative includes', () => {
  const serverFile = '/etc/nginx/sites-enabled/shop.conf';
  const server =
    'server { listen 80; server_name shop.invalid; include snippets/location.conf; }';
  const text =
    section(rootFile, 'http { include sites-enabled/*.conf; }') +
    section(serverFile, server) +
    section(
      '/etc/nginx/snippets/location.conf',
      'location / { proxy_pass http://127.0.0.1:3100; }',
    );
  const tree = parseEffectiveNginxConfig(text, { file: serverFile, contents: server });
  expect(tree.unresolved).toEqual([]);
  expect(nginxDescendants(tree.directives, 'proxy_pass').map((one) => one.args)).toEqual([
    ['http://127.0.0.1:3100'],
  ]);
  expect(
    parseEffectiveNginxConfig(text, {
      file: serverFile,
      contents: server.replace('snippets/location.conf', 'snippets/missing.conf'),
    }).unresolved,
  ).toEqual(['unresolved include snippets/missing.conf']);
});

test.each([
  '/etc/nginx/modules-enabled/*.conf',
  'modules-enabled/*.conf',
  '/etc/nginx/modules-*/*.conf',
  '"/etc/nginx/modules enabled/*.conf"',
])('complete -T accepts an empty supported include mask: %s', (mask) => {
  expect(parseEffectiveNginxConfig(section(rootFile, `include ${mask};`))).toEqual({
    directives: [],
    unresolved: [],
  });
});

test.each([
  ['/etc/nginx/modules-enabled/missing.conf', 'unresolved include'],
  ['/etc/nginx/modules-enabled/?.conf', 'unsupported include in'],
  ['/etc/nginx/modules-enabled/[ab].conf', 'unsupported include in'],
  ['$modules/*.conf', 'unsupported include in'],
  ['/etc/nginx/modules-enabled/*.conf extra.conf', 'unsupported include in'],
])('empty masks do not hide an unresolved include: %s', (declared, reason) => {
  const tree = parseEffectiveNginxConfig(
    section(rootFile, `${emptyInclude}\ninclude ${declared};`),
  );
  expect(tree.unresolved).toHaveLength(1);
  expect(tree.unresolved[0]).toStartWith(reason);
  expect(tree.directives).toHaveLength(1);
  expect(tree.directives[0]?.name).toBe('include');
});

test('fragments without an include catalog, orphan sections and duplicate sections still refuse', () => {
  expect(parseEffectiveNginxConfig(emptyInclude).unresolved).toEqual([
    'unresolved include /etc/nginx/modules-enabled/*.conf',
  ]);
  const root = section(rootFile, emptyInclude);
  expect(
    parseEffectiveNginxConfig(
      `${root}${section('/etc/nginx/unreferenced.conf', 'worker_processes 1;')}`,
    ).unresolved,
  ).toEqual(['unreferenced configuration section /etc/nginx/unreferenced.conf']);
  expect(() => parseEffectiveNginxConfig(`${root}${root}`)).toThrow(
    'duplicate nginx -T section',
  );
  expect(() =>
    parseEffectiveNginxConfig(section(rootFile, `${emptyInclude}\nevents {`)),
  ).toThrow('unclosed nginx block');
});

test('empty masks preserve recursive include and expansion limits', () => {
  expect(() =>
    parseEffectiveNginxConfig(section(rootFile, 'include /etc/nginx/*.conf;')),
  ).toThrow('recursive nginx include');
  expect(() =>
    parseEffectiveNginxConfig(section(rootFile, emptyInclude.repeat(100_001))),
  ).toThrow('nginx include expansion limit exceeded');
  const chain = Array.from({ length: 34 }, (_, index) =>
    section(`/etc/nginx/${index}.conf`, `include /etc/nginx/${index + 1}.conf;`),
  );
  expect(() =>
    parseEffectiveNginxConfig(
      `${chain.join('')}${section('/etc/nginx/34.conf', emptyInclude)}`,
    ),
  ).toThrow('nginx include expansion limit exceeded');
});

test('real nginx -T agrees on empty masks, populated expansion and a missing mandatory file', async () => {
  const root = await tempRoot('nginx-includes-');
  const modules = path.join(root, 'modules-enabled');
  await mkdir(modules);
  const file = path.join(root, 'nginx.conf');
  const executable = Bun.which('nginx', {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  });
  if (!executable) throw new Error('native nginx fixture executable unavailable');
  const contents = `pid ${root}/nginx.pid; error_log stderr; events {}\ninclude ${modules}/*.conf;`;
  const dump = () => command([executable, '-p', `${root}/`, '-c', file, '-T']);
  await writeFile(file, contents);
  const empty = await dump();
  expect(empty.exitCode).toBe(0);
  expect(empty.stderr).toContain('test is successful');
  expect(empty.stdout).toContain(`# configuration file ${file}:`);
  expect(parseEffectiveNginxConfig(empty.stdout).unresolved).toEqual([]);
  await writeFile(path.join(modules, 'b.conf'), 'env DEVKIT_INCLUDE_B;');
  await writeFile(path.join(modules, 'a.conf'), 'env DEVKIT_INCLUDE_A;');
  const populated = await dump();
  expect(populated.exitCode).toBe(0);
  const tree = parseEffectiveNginxConfig(populated.stdout);
  expect(tree.unresolved).toEqual([]);
  expect(nginxDescendants(tree.directives, 'env').map((entry) => entry.args)).toEqual([
    ['DEVKIT_INCLUDE_A'],
    ['DEVKIT_INCLUDE_B'],
  ]);
  const missing = path.join(modules, 'missing.conf');
  await writeFile(file, `${contents}\ninclude ${missing};`);
  const refused = await dump();
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain(missing);
  expect(refused.stderr).toContain('No such file or directory');
  expect(
    parseEffectiveNginxConfig(
      populated.stdout.replace(contents, `${contents}\ninclude ${missing};`),
    ).unresolved,
  ).toEqual([`unresolved include ${missing}`]);
});
