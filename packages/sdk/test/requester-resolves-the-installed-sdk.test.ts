import { expect, test } from 'bun:test';
import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  assertApplicationSharesPeers,
  installedSdk,
} from '../src/installed-sdk-provider.ts';
import { SdkMetadataSchema } from '../src/sdk-provider-resolution.ts';

const tempRoot = temporaryRoots();
const name = 'stitchdevkit';

async function install(root: string) {
  const sdk = path.join(root, 'node_modules', name);
  await mkdir(sdk, { recursive: true });
  await writeFile(
    path.join(sdk, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', type: 'module', exports: './index.js' }),
  );
  await writeFile(path.join(sdk, 'index.js'), 'export {};');
  return sdk;
}

test('a negative pre-install cache cannot hide a package installed afterwards', async () => {
  const root = await tempRoot('sdk-after-negative-');
  expect(() => Bun.resolveSync(name, root)).toThrow();
  const sdk = await install(root);
  expect((await installedSdk(name, root)).root).toBe(await realpath(sdk));
});

test('hoisted workspace resolution observes its requester aliases', async () => {
  const root = await tempRoot('sdk-workspace-resolution-');
  const requester = path.join(root, 'workspace/app');
  await mkdir(requester, { recursive: true });
  const sdk = await install(root);
  expect((await installedSdk(name, requester)).root).toBe(await realpath(sdk));
  const shadow = path.join(requester, 'shadow.js');
  await writeFile(shadow, 'export {};');
  await writeFile(
    path.join(requester, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { [name]: ['./shadow.js'] } },
    }),
  );
  expect(
    await requireProcess(
      [
        'bun',
        '--no-install',
        '--eval',
        `console.log(Bun.resolveSync(${JSON.stringify(name)},process.cwd()))`,
      ],
      requester,
    ),
  ).toBe(shadow);
  await expect(installedSdk(name, requester)).rejects.toThrow(
    'shadow-provider-or-stale-resolution',
  );
});

test('a workspace package that maps its own subpaths to its sources is read through its exports', async () => {
  /*
   * A workspace package links where an installed one would: its own tsconfig maps the public
   * subpath to the source an editor reads, and every importer outside it reads the built file its
   * exports name. Resolved from inside the package, the alias answered; through the link, the
   * exports did; and the two disagreed about one correct package.
   */
  const root = await tempRoot('sdk-workspace-own-paths-');
  const library = path.join(root, 'packages/library');
  await mkdir(path.join(library, 'dist'), { recursive: true });
  await mkdir(path.join(library, 'src'), { recursive: true });
  await writeFile(
    path.join(library, 'package.json'),
    JSON.stringify({
      name: 'library',
      version: '1.0.0',
      type: 'module',
      exports: { './application': { import: './dist/application.js' } },
    }),
  );
  await writeFile(path.join(library, 'dist/application.js'), 'export {};');
  await writeFile(path.join(library, 'src/application.ts'), 'export {};');
  await writeFile(
    path.join(library, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { paths: { 'library/application': ['./src/application.ts'] } },
    }),
  );
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(library, path.join(root, 'node_modules/library'), 'dir');
  const provider = await installedSdk(
    'library',
    root,
    process.execPath,
    'library/application',
  );
  expect(provider.entry).toBe(await realpath(path.join(library, 'dist/application.js')));
  /* An alias on the requester's side still stands between it and the package. */
  await writeFile(path.join(root, 'shadow.js'), 'export {};');
  await writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { 'library/application': ['./shadow.js'] },
      },
    }),
  );
  await expect(
    installedSdk('library', root, process.execPath, 'library/application'),
  ).rejects.toThrow('shadow-provider-or-stale-resolution');
});

test('fresh requester resolution uses the running Bun while consumer PATH supplies a forged executable', async () => {
  const root = await tempRoot('sdk-forged-runtime-');
  const sdk = await install(root);
  const forged = path.join(root, 'forged-bin');
  const marker = path.join(root, 'forged-bun-used');
  await mkdir(forged);
  await writeFile(
    path.join(forged, 'bun'),
    '#!/bin/sh\ntouch "$SDK_FORGED_MARKER"\nexit 0\n',
  );
  await chmod(path.join(forged, 'bun'), 0o755);
  const source = await realpath(
    path.resolve(import.meta.dir, '../src/installed-sdk-provider.ts'),
  );
  const probe = path.join(root, 'probe.ts');
  await writeFile(
    probe,
    `import {installedSdk} from ${JSON.stringify(source)}; console.log((await installedSdk(${JSON.stringify(name)},process.cwd(),process.argv[2])).root);`,
  );
  const environmentWith = {
    PATH: `${forged}:${Bun.env.PATH ?? ''}`,
    SDK_FORGED_MARKER: marker,
  };
  for (const runtime of [undefined, await realpath(process.execPath)]) {
    expect(
      await requireProcess(
        [process.execPath, '--no-install', probe, ...(runtime ? [runtime] : [])],
        root,
        { environmentWith },
      ),
    ).toBe(await realpath(sdk));
    expect(await Bun.file(marker).exists()).toBe(false);
  }
  await expect(installedSdk(name, root, 'bun')).rejects.toThrow(
    'devkit-sdk-resolver-runtime-must-be-absolute',
  );
});

test('a package.json that names no package inside the SDK does not hide its owner', async () => {
  const root = await tempRoot('sdk-nameless-marker-');
  const sdk = path.join(root, 'node_modules', name);
  await mkdir(path.join(sdk, 'dist/entrypoints'), { recursive: true });
  await writeFile(
    path.join(sdk, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: { './deep': './dist/entrypoints/deep.js' },
    }),
  );
  await writeFile(
    path.join(sdk, 'dist/package.json'),
    JSON.stringify({ type: 'module' }),
  );
  await writeFile(path.join(sdk, 'dist/entrypoints/deep.js'), 'export {};');
  const provider = await installedSdk(name, root, process.execPath, `${name}/deep`);
  expect(provider.root).toBe(await realpath(sdk));
  expect(provider.metadata.version).toBe('1.0.0');
});

/** An application with the SDK and the Zod it takes as a peer hoisted to the root, and members under it. */
async function applicationWithPeer(label: string) {
  const root = await tempRoot(label);
  const sdk = await install(root);
  const metadata = SdkMetadataSchema.parse({
    name,
    version: '1.0.0',
    peerDependencies: { zod: '^4.6.7' },
  });
  await mkdir(path.join(sdk, 'lib'), { recursive: true });
  await writeFile(
    path.join(sdk, 'lib/package-imports.json'),
    JSON.stringify({ schema: 'devkit-package-imports/v1', imports: { zod: ['zod'] } }),
  );
  async function zod(directory: string, version = '4.6.7') {
    const copy = path.join(directory, 'node_modules/zod');
    await mkdir(copy, { recursive: true });
    await writeFile(
      path.join(copy, 'package.json'),
      JSON.stringify({ name: 'zod', version, type: 'module', exports: './index.js' }),
    );
    await writeFile(path.join(copy, 'index.js'), 'export {};');
    return copy;
  }
  const member = async (label: string) => {
    const directory = path.join(root, 'packages', label);
    await mkdir(directory, { recursive: true });
    return directory;
  };
  const check = (requesters: string[]) =>
    assertApplicationSharesPeers({
      sdkRoot: sdk,
      metadata,
      requesters,
      bunExecutable: process.execPath,
    });
  return { root, sdk, zod, member, check };
}

test('every requester of the application resolves the Zod the SDK resolves', async () => {
  const app = await applicationWithPeer('sdk-peer-shared-');
  await app.zod(app.root);
  const left = await app.member('left');
  const right = await app.member('right');
  await expect(app.check([app.root, left, right])).resolves.toBeUndefined();
});

test('a workspace package with its own Zod is a second copy, even at the same version', async () => {
  const app = await applicationWithPeer('sdk-peer-second-copy-');
  await app.zod(app.root);
  const clean = await app.member('clean');
  const nested = await app.member('nested');
  await app.zod(nested, '4.6.7');
  const refusal = String(await app.check([app.root, clean, nested]).catch((c) => c));
  expect(refusal).toContain('devkit-sdk-peer-second-copy');
  expect(refusal).toContain(
    `zod from ${nested} is ${await realpath(path.join(nested, 'node_modules/zod'))}`,
  );
  expect(refusal).not.toContain(`from ${clean} `);
  expect(refusal).not.toContain(`from ${app.root} `);
});

test('a requester that reaches the SDK copy through a link of the package manager agrees', async () => {
  const app = await applicationWithPeer('sdk-peer-linked-');
  const hoisted = await app.zod(app.root);
  const linked = await app.member('linked');
  await mkdir(path.join(linked, 'node_modules'), { recursive: true });
  await symlink(hoisted, path.join(linked, 'node_modules/zod'));
  await expect(app.check([linked])).resolves.toBeUndefined();
});

test('a requester that reaches no Zod at all is refused as unavailable', async () => {
  const app = await applicationWithPeer('sdk-peer-unavailable-');
  await app.zod(app.root);
  const stranger = await tempRoot('sdk-peer-stranger-');
  await expect(app.check([stranger])).rejects.toThrow('devkit-sdk-package-unavailable');
});
