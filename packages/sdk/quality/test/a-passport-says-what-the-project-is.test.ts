import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describeProject, invalidateProjectCache } from 'stitchdevkit/project';
import { ProjectDescriptionSchema } from 'stitchdevkit/project/browser';
import {
  ProjectAboutSchema,
  parsePassport,
  parsePassportForCatalog,
} from 'stitchdevkit/quality/passport';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { aboutCommand } from '../src/cli-about.ts';
import { invokeOperation } from '../src/cli-invoke.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { describeHint, descriptionHint } from '../src/project-about.ts';

const tempRoot = temporaryRoots();
const LINE = 'Typed maps for small boats.';

async function checkout(root: string, name: string, passport?: unknown): Promise<string> {
  const directory = path.join(root, name);
  await mkdir(path.join(directory, '.git'), { recursive: true });
  if (passport !== undefined)
    await writeFile(path.join(directory, '.passport.json'), JSON.stringify(passport));
  return directory;
}

const passportOf = (extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  identity: { repositoryId: 'acme/atlas', project: 'maps', policy: 'public-source' },
  ...extra,
});

async function vision(root: string, description: string): Promise<void> {
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(
    path.join(root, 'docs/VISION.md'),
    `---\ntitle: Atlas\ndescription: ${description}\n---\n\n# Atlas\n`,
  );
}

async function about(root: string, github: string | Error) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const command = aboutCommand(async (repository) => {
    asked.push(repository);
    if (github instanceof Error) throw github;
    return github;
  });
  const code = await invokeOperation('about', command, [], {
    cwd: root,
    packageRoot: root,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, asked, out: out.join('\n'), err: err.join('\n') };
}

describe('the section', () => {
  test('takes one English line of up to 140 characters and pages anybody may open', () => {
    const accepted = (value: unknown) => ProjectAboutSchema.safeParse(value).success;
    expect(accepted({ description: LINE })).toBe(true);
    expect(
      accepted({
        description: 'a'.repeat(140),
        site: 'https://atlas.example',
        documentation: 'https://atlas.example/docs',
      }),
    ).toBe(true);
    for (const refused of [
      {},
      { description: '' },
      { description: 'a'.repeat(141) },
      { description: `${LINE} ` },
      { description: 'Two\nlines' },
      { description: 'Карты для лодок' },
      { description: LINE, site: 'http://atlas.example' },
      { description: LINE, site: 'https://user@atlas.example' },
      { description: LINE, site: 'atlas.example' },
      { description: LINE, version: '1.0.0' },
    ])
      expect({ refused, accepted: accepted(refused) }).toEqual({
        refused,
        accepted: false,
      });
  });

  test('is read by both readers of a passport, and a passport without it reads as before', () => {
    const written = (passport: unknown) => ({
      root: '/atlas',
      text: JSON.stringify(passport),
    });
    const declared = written(passportOf({ about: { description: LINE } }));
    expect(parsePassport(declared).about).toEqual({ description: LINE });
    expect(parsePassportForCatalog(declared).about).toEqual({ description: LINE });
    expect(parsePassport(written(passportOf()))).not.toHaveProperty('about');
  });
});

describe('describeProject', () => {
  test('answers the line, the pages and the repository of releases from either half', async () => {
    const root = await tempRoot('project-about-');
    const section = { description: LINE, site: 'https://atlas.example/' };
    const source = await checkout(root, 'atlas', passportOf({ about: section }));
    const half = await checkout(root, 'atlas-work', {
      schemaVersion: 1,
      identity: {
        repositoryId: 'acme/atlas-work',
        project: 'maps',
        policy: 'own-private',
      },
      source: {
        repositoryId: 'acme/atlas',
        policy: 'public-source',
        documentationRoot: 'docs',
      },
    });
    for (const directory of [source, half, root]) {
      const answer = await describeProject(directory);
      expect(answer.about).toEqual(section);
      expect(answer.release).toEqual({ repository: 'acme/atlas', visibility: 'public' });
      expect(ProjectDescriptionSchema.parse(answer)).toEqual(answer);
    }
  });

  test('a source that states no visibility has the one its half states', async () => {
    const root = await tempRoot('project-about-');
    const source = await checkout(root, 'atlas');
    await writeFile(
      path.join(source, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'acme/atlas' } }),
    );
    await checkout(root, 'atlas-work', {
      identity: { repositoryId: 'acme/atlas-work', project: 'maps' },
      source: { repositoryId: 'acme/atlas', policy: 'public-source' },
    });
    expect((await describeProject(source)).release?.visibility).toBe('public');
  });

  test('a repository that is its own source is released from itself, a client one says no visibility', async () => {
    const own = await checkout(await tempRoot('project-about-'), 'alone', {
      identity: { repositoryId: 'acme/alone', policy: 'own-private' },
    });
    expect((await describeProject(own)).release).toEqual({
      repository: 'acme/alone',
      visibility: 'private',
    });
    const root = await tempRoot('project-about-');
    const client = await checkout(root, 'shop', {
      identity: { repositoryId: 'client/shop' },
    });
    await checkout(root, 'shop-work', {
      identity: { repositoryId: 'acme/shop-work', project: 'store' },
      source: { repositoryId: 'client/shop', policy: 'client-source' },
    });
    expect((await describeProject(client)).release).toEqual({
      repository: 'client/shop',
      visibility: null,
    });
  });

  test('a companion is no source of releases, and a refused section leaves the project standing', async () => {
    const root = await tempRoot('project-about-');
    const stand = await checkout(root, 'a-stand', {
      identity: { repositoryId: 'acme/stand', project: 'maps', role: 'companion' },
      about: { description: 'Карты' },
    });
    const alone = await describeProject(stand);
    expect(alone.project).toBe('maps');
    expect(alone).not.toHaveProperty('about');
    expect(alone).not.toHaveProperty('release');
    await checkout(root, 'atlas', passportOf());
    invalidateProjectCache();
    expect((await describeProject(stand)).release?.repository).toBe('acme/atlas');
  });
});

describe('devkit quality about', () => {
  test('offers the line of the vision, and says why one does not fit', async () => {
    const root = await checkout(await tempRoot('project-about-'), 'atlas', passportOf());
    expect(await descriptionHint(root)).toEqual({ status: 'absent' });
    await vision(root, LINE);
    const ready = await about(root, new Error('not to be asked'));
    expect(ready).toMatchObject({ code: 1, asked: [] });
    expect(ready.err).toContain(`"about": {"description":"${LINE}"}`);
    await vision(root, 'Карты для лодок');
    expect(describeHint(await descriptionHint(root))).toContain(
      'must be written in English',
    );
  });

  test('is green on one text, names both when they differ, and never calls silence a match', async () => {
    const root = await checkout(
      await tempRoot('project-about-'),
      'atlas',
      passportOf({ about: { description: LINE } }),
    );
    expect(await about(root, LINE)).toMatchObject({ code: 0, asked: ['acme/atlas'] });
    const differs = await about(root, 'Maps.');
    expect(differs.code).toBe(1);
    expect(differs.err).toContain(LINE);
    expect(differs.err).toContain('Maps.');
    expect((await about(root, '')).err).toContain('(nothing)');
    const silent = await about(root, new Error('gh is not signed in'));
    expect(silent.code).toBe(2);
    expect(silent.err).toContain('gh is not signed in');
  });

  test('the check offers the line, refuses nothing for it, and is silent once it is there', async () => {
    const root = await checkout(await tempRoot('project-about-'), 'atlas');
    await vision(root, LINE);
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src/index.js'), 'export const value = 1;\n');
    const rules = { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } };
    const check = async (passport: unknown) => {
      await writeFile(path.join(root, '.passport.json'), JSON.stringify(passport));
      const out: string[] = [];
      const code = await runSemanticCli(['check'], {
        cwd: root,
        packageRoot: path.resolve(import.meta.dir, '..'),
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      return { code, offers: out.filter((line) => line.includes('about.description')) };
    };
    const offered = await check(passportOf({ rules }));
    expect(offered.code).toBe(0);
    expect(offered.offers).toHaveLength(1);
    expect(offered.offers[0]).toContain(LINE);
    expect(await check(passportOf({ rules, about: { description: LINE } }))).toEqual({
      code: 0,
      offers: [],
    });
  });

  test('a private half leaves the description to its source', async () => {
    const root = await checkout(await tempRoot('project-about-'), 'atlas-work', {
      schemaVersion: 1,
      identity: {
        repositoryId: 'acme/atlas-work',
        project: 'maps',
        policy: 'own-private',
      },
      source: {
        repositoryId: 'acme/atlas',
        policy: 'public-source',
        documentationRoot: 'docs',
      },
    });
    expect(await about(root, '')).toMatchObject({ code: 0, asked: [] });
  });
});
