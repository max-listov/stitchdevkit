import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPassport } from '../src/passport.ts';
import {
  MAX_PROJECT_PRESENTATION_ASSET_BYTES,
  type ProjectPresentation,
  ProjectPresentationSchema,
} from '../src/passport-presentation-schema.ts';
import { type Passport, PassportSchema } from '../src/passport-schema.ts';

const tempRoot = temporaryRoots();

async function repository(input: {
  presentation?: unknown;
  asset?: { path: string; content: string | Uint8Array };
}): Promise<string> {
  const root = await tempRoot('passport-presentation-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
    }),
  );
  if (input.asset) {
    const target = path.join(root, input.asset.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, input.asset.content);
  }
  return root;
}

describe('repository project presentation', () => {
  test('accepts a namespaced icon, a repository asset, or both', async () => {
    const presentations: ProjectPresentation[] = [
      { version: 1, icon: 'lucide:rocket' },
      { version: 1, asset: 'assets/project.svg' },
      { version: 1, icon: 'product:mark', asset: 'assets/project.svg' },
    ];
    for (const presentation of presentations) {
      expect(ProjectPresentationSchema.parse(presentation)).toEqual(presentation);
    }
    const root = await repository({
      presentation: { version: 1, asset: 'assets/project.svg' },
      asset: {
        path: 'assets/project.svg',
        content: '<svg viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>',
      },
    });
    expect((await readPassport(root))?.presentation?.asset).toBe('assets/project.svg');
  });

  test('rejects traversal, URLs, bare icon keys and unknown fields', () => {
    for (const presentation of [
      { version: 1, asset: '../outside.svg' },
      { version: 1, asset: 'https://example.invalid/icon.svg' },
      { version: 1, icon: 'rocket' },
      { version: 1, icon: 'lucide:rocket', color: 'red' },
      { version: 1 },
    ]) {
      expect(ProjectPresentationSchema.safeParse(presentation).success).toBe(false);
    }
  });

  test('accepts the SVG namespace declarations and still rejects what they could hide', async () => {
    const standard =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>';
    expect(
      (
        await readPassport(
          await repository({
            presentation: { version: 1, asset: 'assets/project.svg' },
            asset: { path: 'assets/project.svg', content: standard },
          }),
        )
      )?.presentation?.asset,
    ).toBe('assets/project.svg');

    const namespace = 'xmlns="http://www.w3.org/2000/svg"';
    for (const content of [
      `<svg ${namespace}><script>alert(1)</script></svg>`,
      `<svg ${namespace}><a href="http://example.invalid/x"><path d="M0 0h1v1z"/></a></svg>`,
      `<svg ${namespace} data-origin="http://example.invalid/x"></svg>`,
      '<svg xmlns="http://example.invalid/ns"></svg>',
      `<svg ${namespace}><path fill="url(http://example.invalid/x)"/></svg>`,
      `<svg ${namespace}><use href=" xmlns='http://www.w3.org/2000/svg'#a"/></svg>`,
      `<svg ${namespace}><path fill="url( xmlns='http://www.w3.org/2000/svg'#a)"/></svg>`,
      `<svg data-x=" ${namespace}#a"></svg>`,
    ]) {
      const root = await repository({
        presentation: { version: 1, asset: 'assets/project.svg' },
        asset: { path: 'assets/project.svg', content },
      });
      await expect(readPassport(root)).rejects.toThrow('active or external content');
    }
  });

  test('rejects active SVG and bytes that do not match a raster extension', async () => {
    const active = await repository({
      presentation: { version: 1, asset: 'assets/project.svg' },
      asset: {
        path: 'assets/project.svg',
        content: '<svg><script>alert(1)</script></svg>',
      },
    });
    await expect(readPassport(active)).rejects.toThrow('active or external content');

    const disguised = await repository({
      presentation: { version: 1, asset: 'assets/project.png' },
      asset: { path: 'assets/project.png', content: '<svg></svg>' },
    });
    await expect(readPassport(disguised)).rejects.toThrow('content is not .png');
  });

  test('bounds asset bytes and follows no path outside the repository', async () => {
    const oversized = await repository({
      presentation: { version: 1, asset: 'assets/project.png' },
      asset: {
        path: 'assets/project.png',
        content: new Uint8Array(MAX_PROJECT_PRESENTATION_ASSET_BYTES + 1),
      },
    });
    await expect(readPassport(oversized)).rejects.toThrow('exceeds 262144 bytes');

    const escaped = await repository({
      presentation: { version: 1, asset: 'assets/project.svg' },
    });
    const outside = await tempRoot('passport-asset-outside-');
    const outsideAsset = path.join(outside, 'project.svg');
    await writeFile(outsideAsset, '<svg></svg>');
    await mkdir(path.join(escaped, 'assets'));
    await symlink(outsideAsset, path.join(escaped, 'assets/project.svg'));
    await expect(readPassport(escaped)).rejects.toThrow(
      'resolves outside the repository root',
    );
  });

  test('keeps an old passport byte-for-byte optional in its parsed shape', () => {
    const old: Passport = {
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
    };
    expect(PassportSchema.parse(old)).toEqual(old);
  });
});
