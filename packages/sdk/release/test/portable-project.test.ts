import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createMcpToolProbe } from '../src/probes/mcp.ts';
import { verifyRuntimeProgram } from '../src/runtime/artifact.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

describe('portable consumer contract', () => {
  test('covers optional capabilities and bundles without application imports', async () => {
    expect(portableProject.buildCaches).toHaveLength(1);
    expect(portableProject.database).toBeDefined();
    expect(portableProject.impact?.ignoredPaths).toEqual(['docs/**', 'README.md']);
    expect(portableProject.processes).toHaveLength(2);
    expect(portableProject.probes.map((probe) => probe.id)).toEqual([
      'local-readiness',
      'public-readiness-hidden',
      'public-web',
      'browser-cors',
      'realtime',
      'bot-identity',
      'browser-page',
    ]);

    /* Covered workers build in a child runtime; native sidecars belong to the
     * same public output graph as the consumer entrypoint. */
    const root = await tempRoot('portable-project-');
    const entry = 'portable-project.js';
    await requireProcess(
      [
        process.execPath,
        path.join(import.meta.dir, '../src/runtime/artifact-cli.ts'),
        path.join(import.meta.dir, 'fixtures/portable-project.ts'),
        root,
        entry,
      ],
      import.meta.dir,
    );
    const outputs = await verifyRuntimeProgram({ root, entry });
    expect((await readFile(path.join(root, entry))).byteLength).toBeGreaterThan(0);
    const native = outputs.filter((output) => output.file.endsWith('.node'));
    expect(native).toHaveLength(2);
    await requireProcess([process.execPath, '--no-install', entry], root);
    const sidecar = native[0];
    if (!sidecar) throw new Error('Portable consumer native output missing');
    await writeFile(path.join(root, sidecar.file), 'corrupt native sidecar');
    await expect(verifyRuntimeProgram({ root, entry })).rejects.toThrow(
      `Runtime output integrity refused: ${sidecar.file}`,
    );
  });

  /*
   * The MCP probe is reachable, but only through its own entry point. A
   * consumer that never imports it never pays for the SDK, which is the whole
   * reason it is not in the shared barrel.
   */
  test('offers the MCP probe behind its own entry point', () => {
    const probe = createMcpToolProbe({
      id: 'protocol-read',
      url: 'https://api.example.invalid/protocol',
      tokenEnv: 'PROBE_TOKEN',
      tool: 'status_read',
      arguments: {},
      phase: 'post-activation',
      requirement: 'required',
    });
    expect(probe.id).toBe('protocol-read');
    expect(probe.availability?.environmentNames).toEqual(['PROBE_TOKEN']);
  });
});
