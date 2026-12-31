import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { frontmatterHeader } from '../packages/sdk/src/frontmatter.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';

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
  './dev-sdk':
    'Private content-addressed local dev-SDK tarball cache, its content key (`computeSdkContentHash`), integrity/freshness status and rotation',
  './batch-land':
    'Dependency-ordered, locked, format/post-checked atomic batch landing with third-party-safe rollback and observer retouch verification',
  './app':
    'Short application declaration helpers (defineApp, bunApi, nextApp, bunWorker, telegramBot, prisma) and its expansion (expandApp)',
  './cli':
    'Unified devkit CLI Zod output schema registry (DevkitCliOutputSchemas), environment/agent detection, structured error formatting and release/rollback/env/setup contracts',
  './runtime': 'Zero-weight application runtime heartbeat and release identity binding',
  './release':
    'Exact-SHA release engine, probes, supervisors, desktop/static-site releases and shared node run admission',
  './release/adapters': 'Systemd, static, Bun and command-migration adapters',
  './release/epochs': 'Observation epoch window, record and journal readers',
  './release/read-only':
    'Lightweight read-only node contracts, client and local delivery (no StitchKit)',
  './release/read-only/wire-client':
    'StitchWire-backed node observation delivery, descriptor, node surface and verification',
  './release/run-observation':
    'Live node queue, changes of runs as they happen, named runs, run progress, publications in flight, memory pause state, workload runner and remote SSH devkit run wrapper/refusal classifier',
  './release/node-control':
    'Revision publication, route fragments and logging, node jobs, runtime plans and runtime owner contracts',
  './release/probes/mcp': 'Isolated MCP tool probe',
  './release/artifacts':
    'Changelog parser, release content, task-result publication, consumer-update contracts and maintenance conformance',
  './release/artifacts/browser':
    'Browser-safe release content contracts and changelog parser (zero Node or native parser imports)',
  './release/contracts':
    'Browser-safe release, node-observation, publication, receipt and source-evidence contracts and pure synchronous verifiers (zero Node or native parser imports)',
  './release/ci-run':
    'Browser-safe contract of a CI run alone: its summary, states and the snapshot readCiRun answers',
  './release/library':
    'Library publication primitive: a declaration of tags, packages, proofs and signer, its stage list, and runLibraryStage/runLibraryRelease that run the shared candidate, tag, push, GitHub Release, npm and verify stages',
  './release/npm':
    'Lightweight npm Trusted Publishing OIDC publish, 3-surface visibility barrier and SLSA v1 provenance verification',
  './release/installable':
    'A release an application can install by the stitch-release/1 contract: sealInstallableRelease (manifest.json, SHA256SUMS, one or two signatures), verifyInstallableRelease and proveProductInstaller, which runs install.sh in clean home folders',
  './release/publication': 'Publication conductor and structured stage journal',
  './release/dev-stand':
    'Repository DEV stand declaration for devkit.dev.ts: defineDevStand, its schemas and refusal, and the systemd unit renderer, without loading the rest of the release',
  './release/desktop-dev':
    'Desktop development stack supervisor: process-group lifecycle, Vite silence/page-walk self-healing, macOS app-bundle staging/swapping, launchd management and restart gates',
  './product':
    'StitchDevKit described as a product for an installer: id, label, repository, command and release public keys (data alone, zero imports)',
  './evidence':
    'Browser-safe Task Evidence v3 Zod schemas, folder/layout/proves helpers and byte-signature verification (zero node: imports)',
  './document-media':
    'Browser-safe Markdown inline media path containment, unified SVG refusal, mention parser, comparison titles and byte-signature verification (zero node: imports)',
  './project':
    'From a directory to its project, repository, checkouts and declared face (describeProject), and the bytes of its picture by digest (readProjectPicture)',
  './project/browser':
    'Browser-safe schemas of the describeProject answer: project, checkouts, face and picture (zero node: imports)',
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
  './quality/document-blocks':
    'Browser-safe Zod schemas, strict unknown-field parser, Markdown fence validator, records reader and JSON Schema exporter for document data blocks (zero node: imports)',
  './quality/work-file':
    'Browser-safe reader of the file of a work: the fields and the view its header describes, and every mistake with its line (zero node: imports)',
  './quality/requirements':
    'Declared/release requirements, trace verification and task-result proof contracts',
  './quality/policy':
    'Import boundaries, virtual module contracts, owner history, raw artifacts, repository content evidence and client-source private-name inspection',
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

interface SurfaceCounts {
  readonly entrypoints: number;
  readonly clis: number;
  readonly architectureDocs: number;
  readonly examples: number;
}

interface SurfaceInventory {
  readonly manifest: z.infer<typeof SdkManifestSchema>;
  readonly exportKeys: readonly string[];
  readonly binNames: readonly string[];
  readonly architectureDocs: readonly string[];
  readonly exampleFiles: readonly string[];
  readonly counts: SurfaceCounts;
}

/** Read live SDK entrypoints, CLI binaries, examples and architecture docs once. */
export async function readSurfaceInventory(
  repositoryRoot: string,
): Promise<SurfaceInventory> {
  const root = path.resolve(repositoryRoot);
  const manifest = SdkManifestSchema.parse(
    JSON.parse(await readFile(path.join(root, 'packages/sdk/package.json'), 'utf8')),
  );
  const exportKeys = Object.keys(manifest.exports).sort();
  const binNames = Object.keys(manifest.bin).sort();
  const archDir = path.join(root, 'docs/architecture');
  const architectureDocs = (await readdir(archDir))
    .filter((name) => name.endsWith('.md'))
    .sort();
  const examplesDir = path.join(root, 'examples');
  const exampleEntries = await readdir(examplesDir).catch((error: unknown): string[] => {
    // tolerates: repository without examples yet; emits an empty examples section.
    if (isMissing(error)) return [];
    throw error;
  });
  const exampleFiles = exampleEntries.filter((name) => name.endsWith('.ts')).sort();
  return {
    manifest,
    exportKeys,
    binNames,
    architectureDocs,
    exampleFiles,
    counts: {
      entrypoints: exportKeys.length,
      clis: binNames.length,
      architectureDocs: architectureDocs.length,
      examples: exampleFiles.length,
    },
  };
}

interface ReadmeCountSlot {
  readonly label: string;
  readonly pattern: RegExp;
  readonly render: (counts: SurfaceCounts) => string;
}

const README_COUNT_SLOTS: readonly ReadmeCountSlot[] = [
  {
    label: 'entrypoints badge',
    pattern:
      /https:\/\/img\.shields\.io\/badge\/Entrypoints-(\d+)-0f766e\?labelColor=18181b" alt="(\d+) package entrypoints"/u,
    render: (counts) =>
      `https://img.shields.io/badge/Entrypoints-${counts.entrypoints}-0f766e?labelColor=18181b" alt="${counts.entrypoints} package entrypoints"`,
  },
  {
    label: 'LLM-native tip',
    pattern: /maps all (\d+) entrypoints, (\d+) CLIs? and (\d+) architecture specs/u,
    render: (counts) =>
      `maps all ${counts.entrypoints} entrypoints, ${counts.clis} ${counts.clis === 1 ? 'CLI' : 'CLIs'} and ${counts.architectureDocs} architecture specs`,
  },
  {
    label: 'package surface summary',
    pattern: /<summary>All (\d+) subpaths and (\d+) CLI binar(?:y|ies)<\/summary>/u,
    render: (counts) =>
      `<summary>All ${counts.entrypoints} subpaths and ${counts.clis} ${counts.clis === 1 ? 'CLI binary' : 'CLI binaries'}</summary>`,
  },
  {
    label: 'architecture reference summary',
    pattern:
      /<summary>Full architecture &amp; decision reference \((\d+) architecture docs \+ ADR\)<\/summary>/u,
    render: (counts) =>
      `<summary>Full architecture &amp; decision reference (${counts.architectureDocs} architecture docs + ADR)</summary>`,
  },
];

/** Update every surface count slot in README.md from the live SDK inventory. */
export function syncReadmeCounts(readmeText: string, counts: SurfaceCounts): string {
  let updated = readmeText;
  for (const slot of README_COUNT_SLOTS) {
    if (!slot.pattern.test(updated)) {
      throw new Error(`README.md is missing expected ${slot.label} count slot`);
    }
    updated = updated.replace(slot.pattern, slot.render(counts));
  }
  return updated;
}

/** Report any missing or stale inventory count in README.md. */
export function inspectReadmeCounts(readmeText: string, counts: SurfaceCounts): string[] {
  const problems: string[] = [];
  for (const slot of README_COUNT_SLOTS) {
    const match = slot.pattern.exec(readmeText);
    if (match === null) {
      problems.push(`README.md is missing expected ${slot.label} count slot`);
      continue;
    }
    const expected = slot.render(counts);
    if (match[0] !== expected) {
      problems.push(
        `README.md ${slot.label} is stale: found "${match[0]}", expected "${expected}"`,
      );
    }
  }
  return problems;
}

/** Generate deterministic `llms.txt` index describing public entrypoints, CLIs, examples and architecture docs. */
export async function renderLlmsTxt(repositoryRoot: string): Promise<string> {
  const root = path.resolve(repositoryRoot);
  const { manifest, exportKeys, binNames, architectureDocs, exampleFiles } =
    await readSurfaceInventory(root);

  const exportLines = exportKeys.map((key) => {
    const specifier = key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`;
    const description = SUBPATH_DESCRIPTIONS[key] ?? 'Public package entrypoint';
    return `- \`${specifier}\`: ${description}`;
  });

  const binLines = binNames.map((name) => `- \`${name}\``);

  const archDir = path.join(root, 'docs/architecture');
  const archLines = await Promise.all(
    architectureDocs.map(async (name) => {
      const full = path.join(archDir, name);
      const [text, info] = await Promise.all([readFile(full, 'utf8'), stat(full)]);
      const description = readDescriptionFromDoc(text);
      const suffix = description ? `: ${description}` : '';
      return `- [docs/architecture/${name}](${REPO_BLOB}/docs/architecture/${name}) (${formatSize(info.size)})${suffix}`;
    }),
  );

  const exampleLines = exampleFiles.map(
    (name) => `- [examples/${name}](${REPO_BLOB}/examples/${name})`,
  );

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
  const readmePath = path.join(root, 'README.md');
  const [rendered, inventory, existingReadme] = await Promise.all([
    renderLlmsTxt(root),
    readSurfaceInventory(root),
    readFile(readmePath, 'utf8'),
  ]);

  if (args.includes('--check')) {
    const existing = await readFile(target, 'utf8').catch((error: unknown) => {
      // tolerates: absent llms.txt; reported immediately as drift below.
      if (isMissing(error)) return null;
      throw error;
    });
    const readmeProblems = inspectReadmeCounts(existingReadme, inventory.counts);
    const llmsStale = existing !== rendered;
    if (llmsStale || readmeProblems.length > 0) {
      if (llmsStale) {
        console.error('✗ llms.txt is out of date. Run: bun run gen:llms');
      }
      for (const problem of readmeProblems) {
        console.error(`✗ ${problem}. Run: bun run gen:llms`);
      }
      process.exit(1);
    }
    console.log('✓ llms.txt and README.md counts are current');
  } else {
    const syncedReadme = syncReadmeCounts(existingReadme, inventory.counts);
    await writeFile(target, rendered);
    if (syncedReadme !== existingReadme) {
      await writeFile(readmePath, syncedReadme);
      console.log('✓ wrote llms.txt and updated README.md counts');
    } else {
      console.log('✓ wrote llms.txt');
    }
  }
}
