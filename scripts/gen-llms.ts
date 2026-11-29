import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from 'stitchdevkit';
import { z } from 'zod';
import { frontmatterHeader } from '../packages/sdk/src/frontmatter.ts';

const SdkManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  exports: z.record(z.string(), z.string()),
  bin: z.record(z.string(), z.string()),
});

const REPO_BLOB = 'https://github.com/max-listov/stitchdevkit/blob/main';

const SUBPATH_DESCRIPTIONS: Readonly<Record<string, string>> = {
  '.': 'Core accountability, finite command runner, suite verification, origin receipts and consumer update primitives',
  './fs':
    'Pure Node exact-mode and filesystem presence helpers (zero external dependencies)',
  './primitives':
    'Browser-safe wire primitives, semantic versions, passport identity and pure epoch journal parser (zero node: imports)',
  './canonical-json-web': 'Browser-safe canonical SHA-256 digest (zero node: imports)',
  './release-transition':
    'Browser-safe Zod-only release transitions, incident cards and transition journal',
  './program-stitchkit':
    'Bundler plugin for applications carrying their own independent StitchKit version',
  './darwin-native-packaging': 'macOS native addon packaging helpers for desktop builds',
  './vendored-archives':
    'Vendored archive declaration, inspection and checksum-verified updates',
  './pm2-predecessor-maintenance':
    'Predecessor PM2 maintenance capture, contract and recovery',
  './runtime': 'Zero-weight application runtime heartbeat and release identity binding',
  './release':
    'Exact-SHA release engine, probes, supervisors, desktop/static-site releases and shared node run admission',
  './release/adapters': 'PM2, systemd, static, Bun and command-migration adapters',
  './release/epochs': 'Observation epoch window reader and CLI',
  './release/read-only':
    'Lightweight read-only node contracts, client and local delivery (no StitchKit)',
  './release/read-only/wire-client':
    'StitchWire-backed node observation delivery, descriptor, node surface and verification',
  './release/run-observation':
    'Live node queue, named runs, run progress, memory pause state and workload runner',
  './release/node-control':
    'Revision publication, route fragments and logging, node jobs, runtime plans and runtime owner contracts',
  './release/probes/mcp': 'Isolated MCP tool probe',
  './release/artifacts':
    'Changelog parser, release content, task-result publication, consumer-update contracts and maintenance conformance',
  './release/artifacts/browser':
    'Browser-safe release content contracts and changelog parser (zero Node or native parser imports)',
  './release/npm':
    'Lightweight npm Trusted Publishing OIDC publish, 3-surface visibility barrier and SLSA v1 provenance verification',
  './release/publication': 'Publication conductor and structured stage journal',
  './quality': 'Programmatic quality verdict (evaluateQuality)',
  './quality/biome': 'Strict Biome configuration preset',
  './quality/biome-core': 'Core Biome configuration preset',
  './quality/biome-tailwind': 'Tailwind CSS Biome configuration preset',
  './quality/plugins/*': 'GritQL policy plugins',
  './quality/passport':
    'Repository passport reader, schemas, presentation assets and layout declarations',
  './quality/backlog':
    'Backlog contract inspection, stamps, participants, relations, plan numbers and research contracts',
  './quality/backlog/browser':
    'Browser-safe backlog, participant, relation, research, passport and waiting-on contracts and parsers (zero node: imports)',
  './quality/requirements':
    'Declared/release requirements, trace verification and task-result proof contracts',
  './quality/policy':
    'Import boundaries, virtual module contracts, owner history, raw artifacts and repository content evidence',
};

function readDescriptionFromDoc(source: string): string {
  const header = frontmatterHeader(source);
  if (!header) return '';
  for (const line of header.split('\n')) {
    if (line.startsWith('description:')) {
      return line
        .slice('description:'.length)
        .trim()
        .replace(/^["']|["']$/g, '');
    }
  }
  return '';
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** Generate deterministic `llms.txt` index describing public entrypoints, CLIs, examples and architecture docs. */
export async function renderLlmsTxt(repositoryRoot: string): Promise<string> {
  const root = path.resolve(repositoryRoot);
  const manifest = SdkManifestSchema.parse(
    JSON.parse(await readFile(path.join(root, 'packages/sdk/package.json'), 'utf8')),
  );

  const exportLines = Object.keys(manifest.exports)
    .sort()
    .map((key) => {
      const specifier = key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`;
      const description = SUBPATH_DESCRIPTIONS[key] ?? 'Public package entrypoint';
      return `- \`${specifier}\`: ${description}`;
    });

  const binLines = Object.keys(manifest.bin)
    .sort()
    .map((name) => `- \`${name}\``);

  const archDir = path.join(root, 'docs/architecture');
  const archNames = (await readdir(archDir))
    .filter((name) => name.endsWith('.md'))
    .sort();
  const archLines = await Promise.all(
    archNames.map(async (name) => {
      const full = path.join(archDir, name);
      const [text, info] = await Promise.all([readFile(full, 'utf8'), stat(full)]);
      const description = readDescriptionFromDoc(text);
      const suffix = description ? `: ${description}` : '';
      return `- [docs/architecture/${name}](${REPO_BLOB}/docs/architecture/${name}) (${formatSize(info.size)})${suffix}`;
    }),
  );

  const examplesDir = path.join(root, 'examples');
  const exampleEntries = await readdir(examplesDir).catch((error: unknown): string[] => {
    // tolerates: repository without examples yet; emits an empty examples section.
    if (isMissing(error)) return [];
    throw error;
  });
  const exampleLines = exampleEntries
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => `- [examples/${name}](${REPO_BLOB}/examples/${name})`);

  return [
    `# ${manifest.name}`,
    '',
    '> Quality policy, exact-SHA release engine and shared node admission toolkit for Bun and TypeScript projects.',
    '',
    '## Quick start',
    '',
    '- Read [README.md](./README.md) for installation, stack overview and verification commands.',
    '- Read [CLAUDE.md](./CLAUDE.md) and [AGENTS.md](./AGENTS.md) for engineering invariants and test rules.',
    '- Read [packages/sdk/CONSUMER_BREAKING_CHANGES.md](./packages/sdk/CONSUMER_BREAKING_CHANGES.md) when migrating across versions.',
    '',
    `## Public entrypoints (${exportLines.length})`,
    '',
    ...exportLines,
    '',
    `## CLI binaries (${binLines.length})`,
    '',
    ...binLines,
    '',
    `## Examples (${exampleLines.length})`,
    '',
    ...(exampleLines.length > 0 ? exampleLines : ['- None']),
    '',
    `## Architecture documentation (${archLines.length})`,
    '',
    ...archLines,
    '',
  ].join('\n');
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const root = path.resolve(import.meta.dir, '..');
  const target = path.join(root, 'llms.txt');
  const rendered = await renderLlmsTxt(root);

  if (args.includes('--check')) {
    const existing = await readFile(target, 'utf8').catch((error: unknown) => {
      // tolerates: absent llms.txt; reported immediately as drift below.
      if (isMissing(error)) return null;
      throw error;
    });
    if (existing !== rendered) {
      console.error('✗ llms.txt is out of date. Run: bun run gen:llms');
      process.exit(1);
    }
    console.log('✓ llms.txt is current');
  } else {
    await writeFile(target, rendered);
    console.log('✓ wrote llms.txt');
  }
}
