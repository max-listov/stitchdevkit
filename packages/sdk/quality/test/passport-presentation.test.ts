import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPassport } from '../src/passport.ts';
import {
  MAX_PROJECT_PRESENTATION_ASSET_BYTES,
  type ProjectPresentation,
  ProjectPresentationSchema,
  ProjectPresentationShortNameSchema,
} from '../src/passport-presentation-schema.ts';
import {
  type Passport,
  PassportCatalogSchema,
  PassportSchema,
} from '../src/passport-schema.ts';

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

  test('validates presentation.shortName as a purely visual compact label and rejects repetitions of productName or effective project key', async () => {
    for (const presentation of [
      { version: 1, shortName: 'Tools' },
      { version: 1, shortName: 'DevKit' },
      { version: 1, shortName: 'Acme Studio' },
      { version: 1, icon: 'lucide:rocket', shortName: 'Tools' },
    ] satisfies ProjectPresentation[]) {
      expect(ProjectPresentationSchema.parse(presentation)).toEqual(presentation);
    }

    // Reject empty, oversized, untrimmed whitespace, slashes, control, invisible format and separator chars.
    for (const bad of [
      '',
      'a'.repeat(33),
      ' Tools',
      'Tools ',
      'Tools\u00a0',
      'owner/tools',
      'To\u0000ols',
      'To\nols',
      'To\u200bols',
      'To\u2028ols',
    ]) {
      expect(ProjectPresentationShortNameSchema.safeParse(bad).success).toBe(false);
    }

    // Distinct shortName passes PassportSchema, PassportCatalogSchema, and readPassport (even if it matches repo leaf when identity.project differs).
    const validPassport = {
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/tools',
        project: 'acmetools',
        productName: 'AcmeTools',
      },
      presentation: { version: 1, shortName: 'Tools' },
    };
    expect(PassportSchema.parse(validPassport).presentation?.shortName).toBe('Tools');
    expect(PassportCatalogSchema.parse(validPassport).presentation?.shortName).toBe(
      'Tools',
    );
    const validRoot = await tempRoot('passport-shortname-ok-');
    await writeFile(
      path.join(validRoot, '.passport.json'),
      JSON.stringify(validPassport),
    );
    expect((await readPassport(validRoot))?.presentation?.shortName).toBe('Tools');

    // Distinct shortName also passes when identity.project is omitted.
    expect(
      PassportSchema.parse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/my-long-tool' },
        presentation: { version: 1, shortName: 'MLT' },
      }).presentation?.shortName,
    ).toBe('MLT');

    // Reject shortName repeating identity.productName, identity.project, or effective leaf project key (exact or case-only), emitting a single issue.
    for (const duplicate of [
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/tools',
          project: 'acmetools',
          productName: 'AcmeTools',
        },
        presentation: { version: 1, shortName: 'AcmeTools' },
      },
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/tools',
          project: 'acmetools',
          productName: 'AcmeTools',
        },
        presentation: { version: 1, shortName: 'acmetools' },
      },
      {
        schemaVersion: 1,
        identity: { repositoryId: 'example/tools', project: 'acmetools' },
        presentation: { version: 1, shortName: 'AcmeTools' },
      },
      {
        schemaVersion: 1,
        identity: { repositoryId: 'example/widget' },
        presentation: { version: 1, shortName: 'widget' },
      },
      {
        schemaVersion: 1,
        identity: { repositoryId: 'example/widget' },
        presentation: { version: 1, shortName: 'Widget' },
      },
    ]) {
      const result = PassportSchema.safeParse(duplicate);
      expect(result.success).toBe(false);
      if (!result.success) {
        const shortNameIssues = result.error.issues.filter(
          (issue) => issue.path.join('.') === 'presentation.shortName',
        );
        expect(shortNameIssues).toHaveLength(1);
      }
      expect(PassportCatalogSchema.safeParse(duplicate).success).toBe(false);
    }

    // Explicitly prove identity.productName branch independently when productName.toLowerCase() !== project.toLowerCase().
    for (const shortName of ['Acme Tools', 'acme tools']) {
      const productNameDup = {
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/tools',
          project: 'acme-tools',
          productName: 'Acme Tools',
        },
        presentation: { version: 1, shortName },
      };
      for (const schema of [PassportSchema, PassportCatalogSchema]) {
        const res = schema.safeParse(productNameDup);
        expect(res.success).toBe(false);
        if (!res.success) {
          const shortNameIssues = res.error.issues.filter(
            (issue) => issue.path.join('.') === 'presentation.shortName',
          );
          expect(shortNameIssues).toHaveLength(1);
          expect(shortNameIssues[0]?.message).toContain('repeats identity.productName');
        }
      }
    }
  });
});
