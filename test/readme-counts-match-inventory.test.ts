import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  inspectReadmeCounts,
  readSurfaceInventory,
  renderLlmsTxt,
  syncReadmeCounts,
} from '../scripts/gen-llms.ts';
import { repositoryRoot } from './fixtures/source-syntax.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('README inventory counts match the live SDK surface', () => {
  test('README.md matches live package.json exports, bins and architecture docs', async () => {
    const [inventory, readme] = await Promise.all([
      readSurfaceInventory(repositoryRoot),
      readFile(path.join(repositoryRoot, 'README.md'), 'utf8'),
    ]);

    expect(inventory.counts.entrypoints).toBeGreaterThan(20);
    expect(inventory.counts.clis).toBeGreaterThan(5);
    expect(inventory.counts.architectureDocs).toBeGreaterThan(20);

    expect(inspectReadmeCounts(readme, inventory.counts)).toEqual([]);
    expect(syncReadmeCounts(readme, inventory.counts)).toBe(readme);
  });

  test('negative control: synthetic API, CLI and architecture doc drift is detected and auto-synced', async () => {
    const root = await tempRoot('readme-counts-drift-');
    await mkdir(path.join(root, 'packages/sdk'), { recursive: true });
    await mkdir(path.join(root, 'docs/architecture'), { recursive: true });

    const readme = await readFile(path.join(repositoryRoot, 'README.md'), 'utf8');
    const liveInventory = await readSurfaceInventory(repositoryRoot);

    const driftedCounts = {
      entrypoints: liveInventory.counts.entrypoints + 1,
      clis: liveInventory.counts.clis + 1,
      architectureDocs: liveInventory.counts.architectureDocs + 1,
      examples: liveInventory.counts.examples,
    };

    const findings = inspectReadmeCounts(readme, driftedCounts);
    expect(findings).toHaveLength(4);
    expect(findings.join('\n')).toContain('entrypoints badge');
    expect(findings.join('\n')).toContain('LLM-native tip');
    expect(findings.join('\n')).toContain('package surface summary');
    expect(findings.join('\n')).toContain('architecture reference summary');

    const synced = syncReadmeCounts(readme, driftedCounts);
    expect(inspectReadmeCounts(synced, driftedCounts)).toEqual([]);

    // Verify readSurfaceInventory + renderLlmsTxt agree on a synthetic repository checkout.
    const syntheticManifest = {
      name: 'stitchdevkit',
      version: '0.1.0',
      exports: {
        '.': './src/index.ts',
        './quality': './quality/src/verdict.ts',
      },
      bin: {
        'devkit-doctor': './src/doctor-cli.ts',
      },
    };
    await writeFile(
      path.join(root, 'packages/sdk/package.json'),
      JSON.stringify(syntheticManifest, null, 2),
    );
    await writeFile(
      path.join(root, 'docs/architecture/sample.md'),
      '---\ndescription: Sample architecture spec\n---\n# Sample\n',
    );
    const syntheticInventory = await readSurfaceInventory(root);
    expect(syntheticInventory.counts).toEqual({
      entrypoints: 2,
      clis: 1,
      architectureDocs: 1,
      examples: 0,
    });

    const staleSyntheticReadme = readme;
    expect(
      inspectReadmeCounts(staleSyntheticReadme, syntheticInventory.counts),
    ).toHaveLength(4);
    const syncedSyntheticReadme = syncReadmeCounts(
      staleSyntheticReadme,
      syntheticInventory.counts,
    );
    expect(inspectReadmeCounts(syncedSyntheticReadme, syntheticInventory.counts)).toEqual(
      [],
    );

    const llms = await renderLlmsTxt(root);
    expect(llms).toContain('## Public entrypoints (2)');
    expect(llms).toContain('## CLI binaries (1)');
    expect(llms).toContain('## Architecture documentation (1)');
  });

  test('negative control: removing a count slot from README is refused rather than silently skipped', () => {
    const broken = '# StitchDevKit\n\nNo count slots here.\n';
    const counts = { entrypoints: 33, clis: 8, architectureDocs: 37, examples: 3 };
    expect(inspectReadmeCounts(broken, counts)).toHaveLength(4);
    expect(() => syncReadmeCounts(broken, counts)).toThrow(
      'README.md is missing expected entrypoints badge count slot',
    );
  });
});
