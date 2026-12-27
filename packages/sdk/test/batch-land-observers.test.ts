import { describe, expect, test } from 'bun:test';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { landPreparedBatch } from '../src/batch-land/land.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import { writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('live dev server ordering and observer verification', () => {
  test('monorepo schema and consumer never expose an intermediate broken state to a live dev server', async () => {
    const checkoutRoot = await temp('batch-live-order-checkout-');
    const stagedRoot = await temp('batch-live-order-staged-');
    const lockDir = await temp('batch-live-order-locks-');

    await writeBatchTree(checkoutRoot, {
      'package.json': JSON.stringify({
        name: 'demo-mono',
        workspaces: ['packages/*'],
      }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: { './schema': './src/schema.ts' },
      }),
      'packages/shared/src/schema.ts': 'export const oldName = "v1";\n',
      'packages/backend/package.json': JSON.stringify({ name: '@acme/backend' }),
      'packages/backend/src/contract.ts':
        "import { oldName } from '@acme/shared/schema';\nexport const label = oldName;\n",
    });

    await writeBatchTree(stagedRoot, {
      'packages/shared/src/schema.ts':
        'export const oldName = "v1";\nexport const newSymbol = "v2";\n',
      'packages/backend/src/contract.ts':
        "import { newSymbol } from '@acme/shared/schema';\nexport const label = newSymbol;\n",
    });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });

    // Live dev server reading current on-disk files and validating that contract's import exists in schema.
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        const schemaText = await readFile(
          path.join(checkoutRoot, 'packages/shared/src/schema.ts'),
          'utf8',
        );
        const contractText = await readFile(
          path.join(checkoutRoot, 'packages/backend/src/contract.ts'),
          'utf8',
        );
        const imported =
          /import\s+\{\s*(\w+)\s*\}\s+from\s+'@acme\/shared\/schema'/u.exec(
            contractText,
          )?.[1];
        if (!imported || !schemaText.includes(`export const ${imported}`)) {
          return new Response(
            `SyntaxError: Importing binding name '${imported ?? 'unknown'}' is not found`,
            { status: 500, headers: { 'content-type': 'text/plain' } },
          );
        }
        return new Response(`ok:${imported}`, {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      },
    });

    const intermediateStatuses: number[] = [];
    try {
      const url = `http://127.0.0.1:${server.port}/bundle`;
      const report = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest,
        lock: { lockDir },
        observers: [
          {
            kind: 'http',
            url,
            contentTypeIncludes: 'text/plain',
            expect: ['ok:newSymbol'],
            forbid: ['SyntaxError'],
          },
        ],
        onEvent: async (event) => {
          if (event.phase === 'after-commit') {
            const response = await fetch(url);
            intermediateStatuses.push(response.status);
          }
        },
      });

      expect(report.status).toBe('ok');
      expect(report.observerStatus).toBe('confirmed');
      expect(report.retouchedAfterMiss).toBe(false);
      expect(report.landed.writeOrder).toEqual([
        'packages/shared/src/schema.ts',
        'packages/backend/src/contract.ts',
      ]);
      // At every single commit step, the live dev server stayed 200 OK (never saw broken intermediate state).
      expect(intermediateStatuses).toEqual([200, 200]);
    } finally {
      server.stop(true);
    }
  });

  test('detects missed watcher write, retouches monotonically and confirms recovery', async () => {
    const checkoutRoot = await temp('batch-retouch-checkout-');
    const stagedRoot = await temp('batch-retouch-staged-');
    const lockDir = await temp('batch-retouch-locks-');

    await writeBatchTree(checkoutRoot, { 'src/schema.ts': 'export const rev = 1;\n' });
    await writeBatchTree(stagedRoot, { 'src/schema.ts': 'export const rev = 2;\n' });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });

    let firstObservedMtimeMs: number | null = null;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        const stats = await lstat(path.join(checkoutRoot, 'src/schema.ts'));
        if (firstObservedMtimeMs === null) {
          firstObservedMtimeMs = stats.mtimeMs;
          return new Response('stale-v1', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        // Only serve fresh bytes after a strictly newer mtime arrives from retouch.
        if (stats.mtimeMs <= firstObservedMtimeMs) {
          return new Response('stale-v1', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        const text = await readFile(path.join(checkoutRoot, 'src/schema.ts'), 'utf8');
        return new Response(text, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
    });

    try {
      const report = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest,
        lock: { lockDir },
        retouchDelayMs: 5,
        maxRetouchAttempts: 3,
        observers: [
          {
            kind: 'http',
            url: `http://127.0.0.1:${server.port}/module`,
            expect: ['rev = 2'],
            forbid: ['stale-v1'],
          },
        ],
      });

      expect(report.status).toBe('ok');
      expect(report.observerStatus).toBe('confirmed');
      expect(report.retouchedAfterMiss).toBe(true);
      expect(report.observations).toHaveLength(1);
      expect(report.observations[0]?.retouchedAfterMiss).toBe(true);
      expect(report.observations[0]?.attempts).toBe(2);
      expect(report.touched).toHaveLength(2);
      expect(report.touched[1]?.pass).toBe(2);
      expect(report.touched[1]?.mtimeMs ?? 0).toBeGreaterThan(
        report.touched[0]?.mtimeMs ?? Number.POSITIVE_INFINITY,
      );
    } finally {
      server.stop(true);
    }
  });

  test('negative control: rejects HTTP 500 error overlay containing the expected symbol and fails persistently stale observers', async () => {
    const checkoutRoot = await temp('batch-500-checkout-');
    const stagedRoot = await temp('batch-500-staged-');
    const lockDir = await temp('batch-500-locks-');

    await writeBatchTree(checkoutRoot, { 'src/app.ts': 'export const v = 1;\n' });
    await writeBatchTree(stagedRoot, { 'src/app.ts': 'export const v = 2;\n' });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/error-overlay') {
          return new Response(
            "Internal Server Error: Importing binding name 'newSymbol' is not found",
            { status: 500, headers: { 'content-type': 'text/html' } },
          );
        }
        if (pathname === '/oversized') {
          return new Response('x'.repeat(2048), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        if (pathname === '/wrong-type') {
          return new Response('newSymbol', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('forever-stale', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
    });

    try {
      const report = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest,
        lock: { lockDir },
        retouchDelayMs: 0,
        maxRetouchAttempts: 1,
        observers: [
          {
            kind: 'http',
            url: `http://127.0.0.1:${server.port}/error-overlay`,
            expect: ['newSymbol'],
          },
          {
            kind: 'http',
            url: `http://127.0.0.1:${server.port}/oversized`,
            maxBodyBytes: 64,
          },
          {
            kind: 'http',
            url: `http://127.0.0.1:${server.port}/wrong-type`,
            contentTypeIncludes: 'application/json',
            expect: ['newSymbol'],
          },
          {
            kind: 'http',
            url: `http://127.0.0.1:${server.port}/stale`,
            expect: ['v = 2'],
          },
        ],
      });

      expect(report.status).toBe('observer-failed');
      expect(report.observerStatus).toBe('failed');
      expect(report.retouchedAfterMiss).toBe(false);
      expect(report.observations).toHaveLength(4);
      expect(report.observations.every((obs) => !obs.confirmed)).toBe(true);
      expect(report.observations[0]?.statusCode).toBe(500);
      expect(report.observations[0]?.detail).toContain('500');
      expect(report.observations[1]?.detail).toContain('maxBodyBytes');
      expect(report.observations[2]?.detail).toContain('Content-Type');
      expect(report.observations[3]?.attempts).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test('verifies command observers with strict argv, expect/forbid and exit code checks', async () => {
    const checkoutRoot = await temp('batch-cmd-checkout-');
    const stagedRoot = await temp('batch-cmd-staged-');
    const lockDir = await temp('batch-cmd-locks-');

    await writeBatchTree(checkoutRoot, { 'src/flag.txt': 'old\n' });
    await writeBatchTree(stagedRoot, { 'src/flag.txt': 'fresh-token\n' });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });

    const okReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      observers: [
        {
          kind: 'command',
          argv: [
            process.execPath,
            '-e',
            "console.log(await Bun.file('src/flag.txt').text())",
          ],
          expect: ['fresh-token'],
          forbid: ['old'],
        },
      ],
    });
    expect(okReport.status).toBe('ok');
    expect(okReport.observerStatus).toBe('confirmed');
    expect(okReport.observations[0]?.exitCode).toBe(0);

    // Negative control: non-zero exit code fails even if output matches expect text.
    await writeFile(path.join(stagedRoot, 'src/flag.txt'), 'fresh-token-v3\n');
    const second = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const failReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: second.manifest,
      lock: { lockDir },
      retouchDelayMs: 0,
      maxRetouchAttempts: 0,
      observers: [
        {
          kind: 'command',
          argv: [
            process.execPath,
            '-e',
            "console.log('fresh-token-v3'); process.exit(1);",
          ],
          expect: ['fresh-token-v3'],
        },
      ],
    });
    expect(failReport.status).toBe('observer-failed');
    expect(failReport.observerStatus).toBe('failed');
    expect(failReport.observations[0]?.exitCode).toBe(1);

    // Command observer negative controls: forbidden stderr text and non-existent executable.
    await writeFile(path.join(stagedRoot, 'src/flag.txt'), 'fresh-token-v4\n');
    const third = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const cmdNeg = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: third.manifest,
      lock: { lockDir },
      retouchDelayMs: 0,
      maxRetouchAttempts: 0,
      observers: [
        {
          kind: 'command',
          argv: [process.execPath, '-e', "console.error('forbidden-banner')"],
          forbid: ['forbidden-banner'],
        },
        {
          kind: 'command',
          argv: [absentPath(checkoutRoot, 'no-such-binary')],
        },
      ],
    });
    expect(cmdNeg.status).toBe('observer-failed');
    expect(cmdNeg.observations[0]?.detail).toContain('forbidden-banner');
    expect(cmdNeg.observations[1]?.exitCode).toBeNull();

    // HTTP observer exact expectedStatus (201) + forbid match + unreachable port.
    const statusServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/created') return new Response('created-ok', { status: 201 });
        return new Response('has-forbidden-word', { status: 200 });
      },
    });
    const deadServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('bye'),
    });
    const deadPort = deadServer.port;
    deadServer.stop(true);
    try {
      await writeFile(path.join(stagedRoot, 'src/flag.txt'), 'fresh-token-v5\n');
      const fourth = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
      const createdOk = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest: fourth.manifest,
        lock: { lockDir },
        observers: [
          {
            kind: 'http',
            url: `http://127.0.0.1:${statusServer.port}/created`,
            expectedStatus: 201,
            expect: ['created-ok'],
          },
        ],
      });
      expect(createdOk.status).toBe('ok');
      expect(createdOk.observations[0]?.statusCode).toBe(201);

      await writeFile(path.join(stagedRoot, 'src/flag.txt'), 'fresh-token-v6\n');
      const fifth = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
      const httpNeg = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest: fifth.manifest,
        lock: { lockDir },
        retouchDelayMs: 0,
        maxRetouchAttempts: 0,
        observers: [
          {
            kind: 'http',
            url: `http://127.0.0.1:${statusServer.port}/forbid`,
            forbid: ['has-forbidden-word'],
          },
          {
            kind: 'http',
            url: `http://127.0.0.1:${deadPort}/unreachable`,
            timeoutMs: 1_000,
          },
        ],
      });
      expect(httpNeg.status).toBe('observer-failed');
      expect(httpNeg.observations[0]?.detail).toContain('forbidden');
      expect(httpNeg.observations[1]?.detail).toContain('HTTP request failed');
    } finally {
      statusServer.stop(true);
    }
  });

  test('negative control: mid-body HTTP timeout or stream reset returns observer-failed/retouch report without throwing', async () => {
    const checkoutRoot = await temp('batch-midbody-checkout-');
    const stagedRoot = await temp('batch-midbody-staged-');
    const lockDir = await temp('batch-midbody-locks-');

    await writeBatchTree(checkoutRoot, { 'src/app.ts': 'export const v = 1;\n' });
    await writeBatchTree(stagedRoot, { 'src/app.ts': 'export const v = 2;\n' });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });

    let flakyAttempts = 0;
    const server = createServer((req, res) => {
      if (req.url === '/stall') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial-header-ok');
        /* Intentionally leave the response open past timeoutMs to trigger mid-body abort. */
        return;
      }
      if (req.url === '/flaky-reset') {
        flakyAttempts += 1;
        if (flakyAttempts === 1) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.write('partial-before-reset', () => {
            res.socket?.destroy();
          });
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('recovered-v2');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected TCP address from local HTTP server');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const stallReport = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest,
        lock: { lockDir },
        retouchDelayMs: 0,
        maxRetouchAttempts: 1,
        observers: [
          {
            kind: 'http',
            url: `${baseUrl}/stall`,
            timeoutMs: 100,
            expect: ['never-arrives'],
          },
        ],
      });
      expect(stallReport.status).toBe('observer-failed');
      expect(stallReport.observerStatus).toBe('failed');
      expect(stallReport.observations).toHaveLength(1);
      expect(stallReport.observations[0]?.confirmed).toBe(false);
      expect(stallReport.observations[0]?.statusCode).toBe(200);
      expect(stallReport.observations[0]?.attempts).toBe(2);
      expect(stallReport.observations[0]?.detail).toContain('HTTP 200 body read failed');

      /* Mid-body socket reset on attempt 1 is treated as a miss so the retouch loop recovers cleanly. */
      await writeFile(path.join(stagedRoot, 'src/app.ts'), 'export const v = 3;\n');
      const second = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
      const recoveredReport = await landPreparedBatch({
        checkoutRoot,
        stagedRoot,
        manifest: second.manifest,
        lock: { lockDir },
        retouchDelayMs: 0,
        maxRetouchAttempts: 2,
        observers: [
          {
            kind: 'http',
            url: `${baseUrl}/flaky-reset`,
            timeoutMs: 1_000,
            expect: ['recovered-v2'],
          },
        ],
      });
      expect(recoveredReport.status).toBe('ok');
      expect(recoveredReport.observerStatus).toBe('confirmed');
      expect(recoveredReport.retouchedAfterMiss).toBe(true);
      expect(recoveredReport.observations[0]?.attempts).toBe(2);

      /* Caller AbortSignal aborting mid-body rethrows instead of collapsing to observer-failed. */
      await writeFile(path.join(stagedRoot, 'src/app.ts'), 'export const v = 4;\n');
      const third = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
      await expect(
        landPreparedBatch({
          checkoutRoot,
          stagedRoot,
          manifest: third.manifest,
          lock: { lockDir },
          retouchDelayMs: 0,
          maxRetouchAttempts: 0,
          signal: AbortSignal.timeout(80),
          observers: [
            {
              kind: 'http',
              url: `${baseUrl}/stall`,
              timeoutMs: 5_000,
              expect: ['never-arrives'],
            },
          ],
        }),
      ).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
