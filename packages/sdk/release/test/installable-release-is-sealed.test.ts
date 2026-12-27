import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type InstallableReleaseDeclaration,
  sealInstallableRelease,
  verifyInstallableRelease,
} from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import {
  demoDeclaration,
  demoPrivateKey,
  demoProduct,
  writeDemoRelease,
} from './fixtures/installable-demo.ts';

const roots = temporaryRoots();

function otherKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

async function folder(): Promise<string> {
  return await writeDemoRelease(
    path.join(await roots('installable-seal-'), 'release'),
    '1.0.0',
  );
}

/** Seal the demo with one thing changed. */
async function seal(
  release: string,
  change: {
    readonly declaration?: Partial<InstallableReleaseDeclaration>;
    readonly product?: typeof demoProduct;
    readonly privateKeys?: readonly string[];
    readonly signWith?: readonly string[];
  } = {},
) {
  return await sealInstallableRelease({
    folder: release,
    product: change.product ?? demoProduct,
    release: { ...demoDeclaration('1.0.0'), ...change.declaration },
    privateKeys: change.privateKeys ?? [demoPrivateKey],
    ...(change.signWith ? { signWith: change.signWith } : {}),
  });
}

describe('a release sealed for an installer', () => {
  test('describes, sums and signs exactly the files of its folder', async () => {
    const release = await folder();
    const sealed = await seal(release);
    expect(sealed.signedWith).toEqual(['demo-2026']);
    expect((await readdir(release)).sort()).toEqual([
      'SHA256SUMS',
      'SHA256SUMS.sig',
      'demo-tool.sh',
      'install.sh',
      'manifest.json',
    ]);
    expect((await readFile(path.join(release, 'SHA256SUMS.sig'))).length).toBe(64);
    expect(
      await verifyInstallableRelease({ folder: release, product: demoProduct }),
    ).toEqual({
      manifest: sealed.manifest,
      signedWith: ['demo-2026'],
    });
    /* Sealed again it is the same release: nothing of the seal is taken for a file of it. */
    const sums = await readFile(path.join(release, 'SHA256SUMS'), 'utf8');
    await seal(release);
    expect(await readFile(path.join(release, 'SHA256SUMS'), 'utf8')).toBe(sums);
  });

  test('is signed with every key the product names while it changes its key', async () => {
    const next = otherKey();
    const product = {
      ...demoProduct,
      publicKeys: { ...demoProduct.publicKeys, 'demo-2027': next.publicPem },
    };
    const release = await folder();
    await expect(seal(release, { product })).rejects.toThrow(
      'the private key of demo-2027',
    );
    /* Whoever knows either key alone reads it; the order the keys were given in means nothing. */
    const sealed = await seal(release, {
      product,
      privateKeys: [next.privatePem, demoPrivateKey],
    });
    expect(sealed.signedWith).toEqual(['demo-2026', 'demo-2027']);
    expect((await readFile(path.join(release, 'SHA256SUMS.sig'))).length).toBe(128);
  });

  test('is signed without the spare key a product keeps away from its builds', async () => {
    const spare = otherKey();
    const product = {
      ...demoProduct,
      publicKeys: { ...demoProduct.publicKeys, 'demo-spare': spare.publicPem },
    };
    const release = await folder();
    const sealed = await seal(release, { product, signWith: ['demo-2026'] });
    expect(sealed.signedWith).toEqual(['demo-2026']);
    expect(
      (await verifyInstallableRelease({ folder: release, product })).signedWith,
    ).toEqual(['demo-2026']);
    /* A key that is said to sign is still required, and one that is not said is not used. */
    await expect(
      seal(release, { product, signWith: ['demo-2026', 'demo-spare'] }),
    ).rejects.toThrow('the private key of demo-spare');
    for (const change of [
      { privateKeys: [demoPrivateKey, spare.privatePem], signWith: ['demo-2026'] },
      { signWith: ['demo-2031'] },
      { signWith: [] },
    ])
      await expect(seal(release, { product, ...change })).rejects.toMatchObject({
        code: 'installable-release-key-unknown',
      });
  });

  test('is refused with a key the product does not name, and says nothing of the key', async () => {
    const release = await folder();
    await expect(
      seal(release, { privateKeys: [demoPrivateKey, otherKey().privatePem] }),
    ).rejects.toMatchObject({ code: 'installable-release-key-unknown' });
    const broken = demoPrivateKey.replace('PRIVATE KEY-----\n', 'PRIVATE KEY-----\nAAAA');
    const refusal = await seal(release, { privateKeys: [broken] }).catch(
      (error) => error,
    );
    expect(refusal).toMatchObject({ code: 'installable-release-key-invalid' });
    expect(JSON.stringify([refusal.message, refusal.cause ?? null])).not.toContain(
      'AAAA',
    );
    expect(await readdir(release)).not.toContain('manifest.json');
  });

  test("carries the product's own fields, and none of them takes the place of a contract field", async () => {
    const release = await folder();
    const fields = {
      flagDay: '2027-01-01',
      client: { package: 'demo-client', major: 2 },
    };
    const sealed = await seal(release, { declaration: { fields } });
    expect(sealed.manifest).toMatchObject({
      ...fields,
      tool: 'demo-tool',
      version: '1.0.0',
    });
    expect(
      JSON.parse(await readFile(path.join(release, 'manifest.json'), 'utf8')),
    ).toMatchObject(fields);
    for (const name of ['schema', 'tool', 'version', 'builtAt', 'requires', 'assets'])
      await expect(
        seal(release, { declaration: { fields: { [name]: 'mine' } } }),
      ).rejects.toMatchObject({ code: 'installable-release-declaration-invalid' });
  });

  test('takes no file that is undeclared, missing or not a file', async () => {
    const release = await folder();
    await expect(
      seal(release, {
        declaration: {
          assets: [
            ...demoDeclaration('1.0.0').assets,
            { name: 'absent.tgz', platform: 'any', arch: 'any', kind: 'package' },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: 'installable-release-file-missing' });
    await writeFile(path.join(release, 'notes.txt'), 'left behind\n');
    await expect(seal(release)).rejects.toMatchObject({
      code: 'installable-release-file-undeclared',
    });
    await rm(path.join(release, 'notes.txt'));
    await mkdir(path.join(release, 'nested'));
    await expect(seal(release)).rejects.toMatchObject({
      code: 'installable-release-file-unsafe',
    });
  });

  test('stops being one when a file changes, one is added, or it is of another product', async () => {
    const release = await folder();
    await seal(release);
    const verify = async (product = demoProduct) =>
      await verifyInstallableRelease({ folder: release, product });
    await expect(verify({ ...demoProduct, id: 'other-tool' })).rejects.toThrow(
      'demo-tool',
    );
    await expect(
      verify({ ...demoProduct, publicKeys: { 'demo-2026': otherKey().publicPem } }),
    ).rejects.toThrow('matches no key');
    await writeFile(path.join(release, 'stray'), '');
    await expect(verify()).rejects.toThrow('stray is in');
    await rm(path.join(release, 'stray'));
    await verify();
    await appendFile(path.join(release, 'demo-tool.sh'), '\n');
    await expect(verify()).rejects.toThrow(
      'demo-tool.sh is not the file that was sealed',
    );
  });
});

describe('devkit installable', () => {
  test('seals and verifies from files, and an unsigned release is accepted only when said', async () => {
    const release = await folder();
    const root = path.dirname(release);
    await writeFile(
      path.join(root, 'product.ts'),
      `export const product = ${JSON.stringify(demoProduct)};\n`,
    );
    await writeFile(
      path.join(root, 'release.json'),
      JSON.stringify(demoDeclaration('1.0.0')),
    );
    await writeFile(path.join(root, 'key.pem'), demoPrivateKey, { mode: 0o600 });
    const run = async (...args: string[]) => {
      let out = '';
      let error = '';
      const code = await runDevkitCli({
        args: ['installable', ...args, '--product', 'product.ts', '--folder', 'release'],
        cwd: root,
        env: { CI: '1' },
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          error += text;
        },
      });
      return { code, out, error };
    };
    expect(await run('seal', '--release', 'release.json', '--unsigned')).toMatchObject({
      code: 0,
    });
    expect(await run('verify')).toMatchObject({
      code: 1,
      error: expect.stringContaining('installable-release-unverified'),
    });
    expect(await run('verify', '--unsigned')).toMatchObject({ code: 0 });
    const sealed = await run(
      'seal',
      '--release',
      'release.json',
      '--key',
      'key.pem',
      '--json',
    );
    expect(JSON.parse(sealed.out)).toEqual({
      tool: 'demo-tool',
      version: '1.0.0',
      folder: release,
      signedWith: ['demo-2026'],
    });
    expect(await run('verify')).toMatchObject({ code: 0 });
    expect(await run('verify', '--what')).toMatchObject({ code: 2 });
  });
});
