import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TAR_ENVIRONMENT, TAR_EXECUTABLE } from '../packages/sdk/src/command.ts';
import {
  inspectPublicationPaths,
  inspectPublicationText,
} from '../scripts/publication-privacy.ts';
import { withPublishedDependencyBytes } from '../scripts/publication-upstream.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temporary = temporaryRoots();
const name = 'fixture-dependency';
const version = '1.2.3';
const home = ['', 'home', 'upstream-account', 'original', ''].join('/');
const url = `https://${['example-name', 'example-pass'].join(':')}@example.invalid/`;

test('HTTP URL path components are distinct from absolute home paths and file URLs', () => {
  const publicUrl = `https://example.invalid/en/${['home', 'standards', 'currencies'].join('/')}`;
  expect(inspectPublicationText('example.md', publicUrl)).toEqual([]);
  expect(inspectPublicationText('example.md', `${publicUrl} ${home}`)).toMatchObject([
    { rule: 'non-synthetic Linux home path' },
  ]);
  expect(inspectPublicationText('example.md', `${home} ${publicUrl}`)).toMatchObject([
    { rule: 'non-synthetic Linux home path' },
  ]);
  for (const value of [`${publicUrl}?next=${home}`, `${publicUrl}#${home}`])
    expect(inspectPublicationText('example.md', value)).toMatchObject([
      { rule: 'non-synthetic Linux home path' },
    ]);
  expect(
    inspectPublicationText(
      'example.md',
      `${url}${['en', 'home', 'standards', ''].join('/')}`,
    ),
  ).toMatchObject([{ rule: 'credential embedded in a URL' }]);
  expect(inspectPublicationText('example.md', `file://${home}`)).toMatchObject([
    { rule: 'non-synthetic Linux home path' },
  ]);
  const mac = ['', 'Users', 'upstream-account', 'work', ''].join('/');
  expect(inspectPublicationText('example.md', `file://${mac}`)).toMatchObject([
    { rule: 'non-synthetic macOS home path' },
  ]);
});

async function fixture(
  options: {
    duplicate?: boolean;
    linked?: boolean;
    archiveRoot?: string;
    name?: string;
    nested?: boolean;
  } = {},
) {
  const root = await temporary('publication-upstream-');
  const original = path.join(root, 'original');
  const archiveRoot = options.archiveRoot ?? 'package';
  const packageName = options.name ?? name;
  const payload = path.join(original, archiveRoot);
  await mkdir(path.join(payload, 'lib/configurable'), { recursive: true });
  await writeFile(
    path.join(payload, 'package.json'),
    JSON.stringify({ name: packageName, version }),
  );
  await writeFile(
    path.join(payload, 'README.md'),
    `Public examples: ${home} and ${url}\n`,
  );
  await writeFile(
    path.join(payload, 'lib/configurable/package.json'),
    JSON.stringify({
      name: 'configurable',
      version: '0.0.1',
      _where: home,
    }),
  );
  if (options.linked) await symlink('README.md', path.join(payload, 'linked.md'));
  const archive = path.join(root, 'original.tgz');
  await requireProcess(
    [
      TAR_EXECUTABLE,
      '-czf',
      archive,
      '-C',
      original,
      archiveRoot,
      ...(options.duplicate ? [`${archiveRoot}/README.md`] : []),
    ],
    root,
    { environment: TAR_ENVIRONMENT },
  );
  const archiveBytes = await readFile(archive);
  const integrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
  const relative = `package/node_modules/${options.nested ? 'fixture-parent/node_modules/' : ''}${packageName}`;
  const installed = path.join(root, relative);
  await cp(payload, installed, { recursive: true });
  const lockfile = path.join(root, 'bun.lock');
  await writeFile(
    lockfile,
    JSON.stringify({
      packages: { [packageName]: [`${packageName}@${version}`, '', {}, integrity] },
    }),
  );
  let requests = 0;
  const request = async (address: URL, options: RequestInit): Promise<Response> => {
    requests++;
    expect(address.hostname).toBe('registry.npmjs.org');
    expect(options.redirect).toBe('error');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    if (address.pathname.endsWith('.tgz')) return new Response(archiveBytes);
    return Response.json({
      name: packageName,
      version,
      dist: {
        tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/original-${version}.tgz`,
        integrity,
      },
    });
  };
  return {
    root,
    installed,
    relative,
    lockfile,
    integrity,
    request,
    requests: () => requests,
  };
}

test('original registry bytes use the package coordinate, including internal npm metadata', async () => {
  const input = await fixture();
  const relative = `package/node_modules/${name}`;
  expect(
    (await inspectPublicationPaths({ root: input.root, paths: [relative] })).length,
  ).toBeGreaterThan(0);
  await withPublishedDependencyBytes(
    input,
    async (publishedDependencies) => {
      expect(
        await inspectPublicationPaths({
          root: input.root,
          paths: [relative],
          publishedDependencies,
        }),
      ).toEqual([]);
    },
    input.request,
  );
  // Multiple matching files share one exact registry archive; no per-file allowance exists.
  expect(input.requests()).toBe(2);
});

test('a named npm archive root and nested scoped installation retain exact byte proof', async () => {
  const input = await fixture({
    archiveRoot: 'node',
    name: '@fixture/typed-dependency',
    nested: true,
  });
  await withPublishedDependencyBytes(
    input,
    async (publishedDependencies) => {
      expect(
        await inspectPublicationPaths({
          root: input.root,
          paths: [input.relative],
          scope: 'packed',
          publishedDependencies,
        }),
      ).toEqual([]);
      const member = path.join(input.installed, 'README.md');
      await writeFile(member, `${await readFile(member, 'utf8')}Added: ${home}\n`);
      expect(
        await inspectPublicationPaths({
          root: input.root,
          paths: [input.relative],
          scope: 'packed',
          publishedDependencies,
        }),
      ).toContainEqual({
        file: `${input.relative}/README.md`,
        line: 2,
        rule: 'non-synthetic Linux home path',
        scope: 'packed',
      });
    },
    input.request,
  );
  expect(input.requests()).toBe(2);
});

test('new text and decoded JSON escapes in an original dependency remain findings', async () => {
  const input = await fixture();
  const relative = `package/node_modules/${name}`;
  await writeFile(
    path.join(input.installed, 'README.md'),
    `Public examples: ${home} and ${url}\nAdded: ${home}\n`,
  );
  await writeFile(
    path.join(input.installed, 'lib/configurable/package.json'),
    `{"_where":"${home.replaceAll('/', '\\u002f')}"}`,
  );
  await withPublishedDependencyBytes(
    input,
    async (publishedDependencies) => {
      const findings = await inspectPublicationPaths({
        root: input.root,
        paths: [relative],
        publishedDependencies,
      });
      expect(findings.some((entry) => entry.file.endsWith('README.md'))).toBe(true);
      expect(
        findings.some((entry) => entry.file.endsWith('lib/configurable/package.json')),
      ).toBe(true);
    },
    input.request,
  );
});

test('inventory, renamed dependencies, own source and missing lock integrity confer no proof', async () => {
  const input = await fixture();
  const own = path.join(input.root, 'src');
  await mkdir(own);
  await cp(path.join(input.installed, 'README.md'), path.join(own, 'copied.md'));
  await writeFile(
    path.join(input.installed, 'package.json'),
    JSON.stringify({ name: 'other-package', version }),
  );
  await writeFile(path.join(input.installed, 'package-imports.json'), '{}');
  await withPublishedDependencyBytes(
    input,
    async (publishedDependencies) => {
      expect(
        (
          await inspectPublicationPaths({
            root: input.root,
            paths: ['src', `package/node_modules/${name}`],
            publishedDependencies,
          })
        ).length,
      ).toBeGreaterThan(0);
    },
    input.request,
  );
  expect(input.requests()).toBe(0);
  await writeFile(
    path.join(input.installed, 'package.json'),
    JSON.stringify({ name, version }),
  );
  await writeFile(
    input.lockfile,
    JSON.stringify({ packages: { [name]: [`${name}@${version}`, '', {}] } }),
  );
  await withPublishedDependencyBytes(
    input,
    async (publishedDependencies) => {
      expect(
        (
          await inspectPublicationPaths({
            root: input.root,
            paths: [`package/node_modules/${name}`],
            publishedDependencies,
          })
        ).length,
      ).toBeGreaterThan(0);
    },
    input.request,
  );
  expect(input.requests()).toBe(0);
});

test('registry identity, changed archive bytes, unsafe URL and duplicate members refuse', async () => {
  const failures: Array<'identity' | 'archive' | 'url' | 'duplicate'> = [
    'identity',
    'archive',
    'url',
    'duplicate',
  ];
  for (const failure of failures) {
    const input = await fixture({ duplicate: failure === 'duplicate' });
    const request = async (address: URL, options: RequestInit): Promise<Response> => {
      const original = await input.request(address, options);
      if (address.pathname.endsWith('.tgz'))
        return failure === 'archive' ? new Response('changed') : original;
      const metadata = {
        name: failure === 'identity' ? 'other-package' : name,
        version,
        dist: {
          tarball:
            failure === 'url'
              ? 'https://example.invalid/archive.tgz'
              : `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
          integrity: input.integrity,
        },
      };
      return Response.json(metadata);
    };
    await expect(
      withPublishedDependencyBytes(
        input,
        async (publishedDependencies) =>
          await inspectPublicationPaths({
            root: input.root,
            paths: [`package/node_modules/${name}`],
            publishedDependencies,
          }),
        request,
      ),
    ).rejects.toThrow(
      `publication-upstream-${
        {
          identity: 'registry-identity-mismatch',
          archive: 'archive-integrity-mismatch',
          url: 'registry-url-refused',
          duplicate: 'archive-members-invalid',
        }[failure]
      }`,
    );
  }
});

test('nonregular archive members and unknown byte formats are never allowed by provenance', async () => {
  const input = await fixture({ linked: true });
  await withPublishedDependencyBytes(
    input,
    async (proof) => {
      expect(
        await proof.matches(
          `package/node_modules/${name}/linked.md`,
          await readFile(path.join(input.installed, 'README.md')),
        ),
      ).toBe(false);
      await writeFile(path.join(input.installed, 'opaque'), Uint8Array.of(0, 1, 2, 255));
      await expect(
        inspectPublicationPaths({
          root: input.root,
          paths: [`package/node_modules/${name}/opaque`],
          publishedDependencies: proof,
        }),
      ).rejects.toThrow();
    },
    input.request,
  );
});

test('ambiguous author lock entries refuse instead of selecting a convenient integrity', async () => {
  const input = await fixture();
  const other = `sha512-${Buffer.alloc(64).toString('base64')}`;
  await writeFile(
    input.lockfile,
    JSON.stringify({
      packages: {
        one: [`${name}@${version}`, '', {}, input.integrity],
        two: [`${name}@${version}`, '', {}, other],
      },
    }),
  );
  await expect(
    withPublishedDependencyBytes(input, async () => true, input.request),
  ).rejects.toThrow('publication-upstream-lock-identity-conflict');
  expect(input.requests()).toBe(0);
});
