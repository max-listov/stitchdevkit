import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const TEXT_EXTENSIONS = new Set(['.ts', '.md', '.json', '.yml', '.yaml', '.sh']);

/**
 * The package is layered, and only one layer is bound by the generic rule.
 *
 * `src/adapters` and `src/probes` exist to speak to a named outside world —
 * supervisor daemons, Prisma-style migration CLIs, Telegram, Socket.IO — and naming it is
 * their job. Everything else must be describable without knowing who deploys
 * with it. See docs/architecture/release-engine.md.
 */
const ADAPTER_LAYER = ['src/adapters', 'src/probes'];

/**
 * Directory names a consumer owns by convention. The engine reads these paths
 * from registry data, so seeing one written into core source means a consumer
 * convention leaked back into the package.
 */
const CONSUMER_CONVENTION = /\.devkit\//;

/*
 * `docs/backlog` and `docs/decisions` are the record of problems and of the
 * reasoning that closed them, and describing a leak means quoting it. Scanning
 * that narrative for the very strings it exists to discuss would make the check
 * unusable, so the boundary applies to what the package states as current —
 * source, config, README, architecture — not to its own history.
 */
const NARRATIVE = new Set(['backlog', 'decisions']);

async function textFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (NARRATIVE.has(entry.name)) continue;
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await textFiles(target)));
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(target);
    }
  }
  return files;
}

function isAdapterLayer(repositoryRoot: string, file: string): boolean {
  const relative = path.relative(repositoryRoot, file).replaceAll('\\', '/');
  return ADAPTER_LAYER.some((layer) => relative.startsWith(`${layer}/`));
}

/** Read fixed hostnames even when a port or path is a template expression. */
function literalHostnames(content: string): string[] {
  return [
    ...content.matchAll(/https?:\/\/(\[[^\]]+\]|[a-z\d._-]+)(?=[:/\s"'`)])/giu),
  ].flatMap((match) => (match[1] ? [match[1].toLowerCase()] : []));
}

describe('generic package boundary', () => {
  test('core source names no consumer host', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    const allowedHosts = new Set([
      /* This machine itself: a probe of what a process serves to its own node names no consumer. */
      '127.0.0.1',
      'actions.github.io',
      'api.example.invalid',
      'api.github.com',
      'biomejs.dev',
      'example.invalid',
      'github.com',
      'in-toto.io',
      'json-schema.org',
      'registry.npmjs.org',
      'slsa.dev',
      // The public Sitemap XML namespace, like the JSON Schema identifier above.
      'www.sitemaps.org',
    ]);
    for (const file of await textFiles(repositoryRoot)) {
      if (isAdapterLayer(repositoryRoot, file)) continue;
      // Native owner fixtures bind ephemeral loopback addresses; they are not consumer core.
      // The separate whole-tree publication privacy gate still scans these files.
      if (path.relative(repositoryRoot, file).startsWith(`test${path.sep}`)) continue;
      const content = await readFile(file, 'utf8');
      for (const host of literalHostnames(content)) {
        expect({
          file: path.relative(repositoryRoot, file),
          host,
          allowed: allowedHosts.has(host),
        }).toMatchObject({ allowed: true });
      }
    }
  });

  test('dynamic ports and paths never excuse a concrete consumer hostname', () => {
    const interpolation = (name: string) => ['$', '{', name, '}'].join('');
    expect(
      literalHostnames(
        `https://consumer.example.com:${interpolation('port')}/${interpolation('path')}`,
      ),
    ).toEqual(['consumer.example.com']);
    expect(literalHostnames('https://$host$request_uri')).toEqual([]);
    expect(
      literalHostnames(
        `http://${interpolation('binding.host')}:${interpolation('binding.port')}`,
      ),
    ).toEqual([]);
    expect(literalHostnames(`http://[::1]:${interpolation('port')}/health`)).toEqual([
      '[::1]',
    ]);
  });

  test('core source imports no application package', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    for (const file of await textFiles(path.join(repositoryRoot, 'src'))) {
      const content = await readFile(file, 'utf8');
      expect(content).not.toMatch(/from\s+["']@[^"']+\/(?:app|backend|frontend)/);
    }
  });

  /* Consumer convention paths cannot enter the generic impact analyser. */
  test('core source hardcodes no consumer convention path', async () => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    const sourceRoot = path.join(repositoryRoot, 'src');
    for (const file of await textFiles(sourceRoot)) {
      if (isAdapterLayer(repositoryRoot, file)) continue;
      expect({
        file: path.relative(repositoryRoot, file),
        leaks: CONSUMER_CONVENTION.test(await readFile(file, 'utf8')),
      }).toMatchObject({ leaks: false });
    }
  });

  /* The rule is a pattern over text, so it is shown to match a leak and to pass what is not one. */
  test('the convention pattern sees a consumer directory and not a lookalike', () => {
    expect(CONSUMER_CONVENTION.test("const registry = '.devkit/registry.json';")).toBe(
      true,
    );
    expect(CONSUMER_CONVENTION.test('path.join(root, ".devkit/dependencies.json")')).toBe(
      true,
    );
    expect(CONSUMER_CONVENTION.test("const name = 'devkit.json';")).toBe(false);
    expect(CONSUMER_CONVENTION.test('const home = devkitDirectory;')).toBe(false);
  });
});
