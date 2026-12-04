import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { moduleSpecifiers } from '../packages/sdk/src/module-specifiers.ts';

const repositoryRoot = path.resolve(import.meta.dir, '..');
const entryFile = path.join(repositoryRoot, 'packages/sdk/release/src/npm/index.ts');

/**
 * `stitchdevkit/release/npm` is imported by lightweight public release scripts and CI steps.
 * Its static runtime import graph must stay strictly within Node built-ins, Zod, and the two
 * lightweight StitchKit leaves (`stitchkit/process` via `runFiniteCommand` and
 * `stitchkit/primitives` via `canonical-json.ts`), never pulling Bun-only FFI or heavy host
 * adapters (Wire, PM2, Playwright, oxc-parser, MCP, yaml, ky, dotenv).
 */
const ALLOWED_BARE_SPECIFIERS = new Set([
  'zod',
  'stitchkit/process',
  'stitchkit/primitives',
]);

describe('stitchdevkit/release/npm stays lightweight and Node-ESM safe', () => {
  test('transitive runtime import graph contains only node:*, zod, stitchkit/process and stitchkit/primitives', async () => {
    const seen = new Set<string>();
    const queue: string[] = [entryFile];
    const violations: Array<{ file: string; specifier: string }> = [];

    while (queue.length > 0) {
      const file = queue.pop();
      if (!file || seen.has(file)) continue;
      seen.add(file);
      const source = await readFile(file, 'utf8');
      for (const edge of moduleSpecifiers(file, source)) {
        if (edge.typeOnly) continue;
        const specifier = edge.value;
        if (specifier.startsWith('.')) {
          const resolved = Bun.resolveSync(specifier, path.dirname(file));
          if (resolved.endsWith('.ts') || resolved.endsWith('.js')) queue.push(resolved);
          continue;
        }
        if (specifier.startsWith('node:')) continue;
        if (!ALLOWED_BARE_SPECIFIERS.has(specifier)) {
          violations.push({
            file: path.relative(repositoryRoot, file).replaceAll('\\', '/'),
            specifier,
          });
        }
      }
    }

    expect(seen.size).toBeGreaterThanOrEqual(6);
    expect(violations).toEqual([]);
  });

  test('does not reference Bun globals inside packages/sdk/release/src/npm/', async () => {
    const files = [
      'contracts.ts',
      'package-archive.ts',
      'registry-http.ts',
      'registry.ts',
      'visibility.ts',
      'provenance.ts',
      'command-runner.ts',
      'publish.ts',
      'verify.ts',
      'index.ts',
    ];
    for (const file of files) {
      const text = await readFile(
        path.join(repositoryRoot, 'packages/sdk/release/src/npm', file),
        'utf8',
      );
      expect(text, file).not.toMatch(/\bBun\./);
    }
  });
});
