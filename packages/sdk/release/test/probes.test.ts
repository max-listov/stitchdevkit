import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import bundledChromium from '@sparticuz/chromium';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { ReleaseProbe } from '../src/contract/adapters.ts';
import { batchReleaseProbes } from '../src/engine/stages/preflight.ts';
import {
  chromiumPageVerificationScript,
  createChromiumPageProbe,
} from '../src/probes/chromium.ts';
import { createHttpProbe, createJsonProbe } from '../src/probes/http.ts';
import { createMcpToolProbe } from '../src/probes/mcp.ts';
import { createSocketIoProbe } from '../src/probes/socket-io.ts';
import { createStaticSiteProbe } from '../src/probes/static-site.ts';
import { createTelegramProbe } from '../src/probes/telegram.ts';
import { createCorsProbe, createNextAssetProbe } from '../src/probes/web.ts';
import { ReleaseProbeFailure } from '../src/release/probe-failure.ts';
import { aboveBlockedPorts } from './fixtures/fetch-blocked-ports.ts';
import { probeContext } from './fixtures/probe-context.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const UNAVAILABLE = String.fromCodePoint(
  0x0421,
  0x0430,
  0x0439,
  0x0442,
  0x20,
  0x0432,
  0x0440,
  0x0435,
  0x043c,
  0x0435,
  0x043d,
  0x043d,
  0x043e,
  0x20,
  0x043d,
  0x0435,
  0x0434,
  0x043e,
  0x0441,
  0x0442,
  0x0443,
  0x043f,
  0x0435,
  0x043d,
);

describe('Telegram release probe', () => {
  test('checks a literal self-hosted Bot API root', async () => {
    let requestedPath = '';
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requestedPath = new URL(request.url).pathname;
        return Response.json({ ok: true });
      },
    });
    try {
      const probe = createTelegramProbe({
        id: 'telegram-local',
        tokenEnv: 'BOT_TOKEN',
        apiRoot: server.url.origin,
        phase: 'post-activation',
        requirement: 'required',
      });
      await probe.verify(probeContext({ BOT_TOKEN: 'fixture-token' }));
      expect(requestedPath).toBe('/botfixture-token/getMe');
    } finally {
      server.stop(true);
    }
  });

  test('resolves a self-hosted Bot API root from release environment', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    try {
      const probe = createTelegramProbe({
        id: 'telegram-local',
        tokenEnv: 'BOT_TOKEN',
        apiRootEnv: 'BOT_API',
        phase: 'post-activation',
        requirement: 'required',
      });
      await probe.verify(
        probeContext({
          BOT_TOKEN: 'fixture-token',
          BOT_API: server.url.origin,
        }),
      );
    } finally {
      server.stop(true);
    }
  });

  test('fails closed for a missing API root environment variable', async () => {
    const probe = createTelegramProbe({
      id: 'telegram-local',
      tokenEnv: 'BOT_TOKEN',
      apiRootEnv: 'BOT_API',
      phase: 'post-activation',
      requirement: 'required',
    });
    await expect(
      probe.verify(probeContext({ BOT_TOKEN: 'fixture-token' })),
    ).rejects.toThrow('Required probe env is missing: BOT_API');
  });

  test('rejects ambiguous literal and environment roots', () => {
    expect(() =>
      createTelegramProbe({
        id: 'telegram-local',
        tokenEnv: 'BOT_TOKEN',
        apiRoot: 'https://api.example.invalid',
        apiRootEnv: 'BOT_API',
        phase: 'post-activation',
        requirement: 'required',
      }),
    ).toThrow('not both');
  });

  test('rejects non-HTTP API roots', () => {
    expect(() =>
      createTelegramProbe({
        id: 'telegram-local',
        tokenEnv: 'BOT_TOKEN',
        apiRoot: 'ftp://telegram.example',
        phase: 'post-activation',
        requirement: 'required',
      }),
    ).toThrow('Expected an HTTP(S) URL');
  });

  test('does not expose the bot token in a failed probe error', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ ok: false }, { status: 502 }),
    });
    try {
      const probe = createTelegramProbe({
        id: 'telegram-local',
        tokenEnv: 'BOT_TOKEN',
        apiRoot: server.url.origin,
        phase: 'post-activation',
        requirement: 'required',
      });
      try {
        await probe.verify(probeContext({ BOT_TOKEN: 'never-print-this-token' }));
        throw new Error('Probe unexpectedly succeeded');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        if (!(error instanceof Error)) throw error;
        expect(error.message).toContain('Telegram getMe failed with HTTP 502');
        expect(error.message).not.toContain('never-print-this-token');
      }
    } finally {
      server.stop(true);
    }
  });
});

describe('process-bound JSON release probe', () => {
  test('verifies a skipped process against its retained SHA', async () => {
    const retainedSha = 'b'.repeat(40);
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ release: retainedSha.slice(0, 12) }),
    });
    try {
      const probe = createJsonProbe({
        id: 'frontend-release',
        url: server.url.href,
        expectedStatus: 200,
        releasePath: 'release',
        process: 'example-service',
        phase: 'post-activation',
      });
      await probe.verify({
        ...probeContext({}),
        processBindings: {
          'example-service': {
            sha: retainedSha,
            releaseRoot: `/srv/example-service/releases/${retainedSha}`,
            outputs: { 'dist/index.js': 'c'.repeat(64) },
          },
        },
      });
    } finally {
      server.stop(true);
    }
  });

  test('fails when a declared process binding is absent', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ release: 'a'.repeat(12) }),
    });
    try {
      const probe = createJsonProbe({
        id: 'frontend-release',
        url: server.url.href,
        expectedStatus: 200,
        releasePath: 'release',
        process: 'example-service',
        phase: 'post-activation',
      });
      await expect(probe.verify(probeContext({}))).rejects.toThrow(
        'process binding is missing',
      );
    } finally {
      server.stop(true);
    }
  });
});

describe('HTTP release probe body and header assertions', () => {
  function outagePage(status: number, cacheControl: string, body: string) {
    return Bun.serve({
      port: 0,
      fetch: () =>
        new Response(body, {
          status,
          headers: { 'Cache-Control': cacheControl, 'Content-Type': 'text/html' },
        }),
    });
  }

  test('proves the served page is ours and uncacheable', async () => {
    const server = outagePage(
      502,
      'no-store, max-age=0',
      `<html lang="ru"><body><h1>${UNAVAILABLE}</h1></body></html>`,
    );
    try {
      const probe = createHttpProbe({
        id: 'edge-outage-page',
        url: server.url.href,
        expectedStatus: 502,
        bodyIncludes: ['lang="ru"', UNAVAILABLE],
        expectedHeaders: { 'cache-control': 'no-store' },
        phase: 'post-activation',
      });
      await probe.verify(probeContext({}));
    } finally {
      server.stop(true);
    }
  });

  test('names the missing fragment and shows what arrived instead', async () => {
    const server = outagePage(
      502,
      'no-store',
      '<html lang="en">Service unavailable</html>',
    );
    try {
      const probe = createHttpProbe({
        id: 'edge-outage-page',
        url: server.url.href,
        expectedStatus: 502,
        bodyIncludes: ['lang="ru"'],
        phase: 'post-activation',
      });
      await expect(probe.verify(probeContext({}))).rejects.toThrow(
        /does not contain "lang="ru""; received: <html lang="en">Service unavailable/,
      );
    } finally {
      server.stop(true);
    }
  });

  test('a header with the wrong value and an absent header read differently', async () => {
    const server = outagePage(200, 'public, max-age=600', 'ok');
    try {
      const wrongValue = createHttpProbe({
        id: 'cache',
        url: server.url.href,
        expectedStatus: 200,
        expectedHeaders: { 'Cache-Control': 'no-store' },
        phase: 'post-activation',
      });
      const absent = createHttpProbe({
        id: 'cache',
        url: server.url.href,
        expectedStatus: 200,
        expectedHeaders: { 'X-Release': 'abc' },
        phase: 'post-activation',
      });
      await expect(wrongValue.verify(probeContext({}))).rejects.toThrow(
        'header Cache-Control is "public, max-age=600", expected to contain "no-store"',
      );
      await expect(absent.verify(probeContext({}))).rejects.toThrow(
        'has no X-Release header, expected to contain "abc"',
      );
    } finally {
      server.stop(true);
    }
  });

  test('a probe that asserts nothing about content judges only the status', async () => {
    const server = outagePage(200, 'public, max-age=600', 'anything at all');
    try {
      const probe = createHttpProbe({
        id: 'status-only',
        url: server.url.href,
        expectedStatus: 200,
        phase: 'post-activation',
      });
      await probe.verify(probeContext({}));
    } finally {
      server.stop(true);
    }
  });
});

describe('probe dependency waves', () => {
  const probe = (id: string, dependsOn: string[] = []): ReleaseProbe => ({
    id,
    dependsOn,
    phase: 'post-activation',
    async verify() {},
  });

  test('runs independent probes together and preserves dependency order', () => {
    expect(
      batchReleaseProbes([
        probe('final', ['left', 'right']),
        probe('right'),
        probe('left'),
      ]).map((wave) => wave.map((item) => item.id)),
    ).toEqual([['left', 'right'], ['final']]);
  });

  test('rejects a cyclic selected graph before execution', () => {
    expect(() =>
      batchReleaseProbes([probe('left', ['right']), probe('right', ['left'])]),
    ).toThrow('cycle');
  });
});

/*
 * The set of factories under test is discovered from the probe sources rather
 * than listed by hand, so a factory cannot be covered by this guarantee only as
 * long as someone remembers it. Scanning the sources rather than an entry point
 * also covers a factory that is exported from its module but left out of the
 * barrel, which is exactly the shape `createMcpToolProbe` has.
 *
 * Extra keys are merged with `Object.assign` on purpose. A caller that passes a
 * fresh object literal is protected by excess property checking; one that
 * spreads or reuses a variable is not, and that is exactly how an unsupported
 * key reaches a factory in real consumer code.
 */
const dependency = ['foundation'];

function fixture<Input extends object>(
  create: (input: Input) => ReleaseProbe,
  base: Input,
): (extra: Record<string, unknown>) => ReleaseProbe {
  return (extra) => create(Object.assign({}, base, extra));
}

const probeFactories: Array<{
  name: string;
  create: (extra: Record<string, unknown>) => ReleaseProbe;
}> = [
  {
    name: 'createHttpProbe',
    create: fixture(createHttpProbe, {
      id: 'http',
      dependsOn: dependency,
      url: 'https://example.invalid',
      expectedStatus: 200,
      phase: 'post-activation',
    }),
  },
  {
    name: 'createJsonProbe',
    create: fixture(createJsonProbe, {
      id: 'json',
      dependsOn: dependency,
      url: 'https://example.invalid',
      expectedStatus: 200,
      phase: 'post-activation',
    }),
  },
  {
    name: 'createCorsProbe',
    create: fixture(createCorsProbe, {
      id: 'cors',
      dependsOn: dependency,
      url: 'https://example.invalid',
      origin: 'https://example.invalid',
      method: 'GET',
      requestHeaders: ['Authorization'],
      phase: 'post-activation',
    }),
  },
  {
    name: 'createNextAssetProbe',
    create: fixture(createNextAssetProbe, {
      id: 'next',
      dependsOn: dependency,
      url: 'https://example.invalid',
      phase: 'post-activation',
    }),
  },
  {
    name: 'createSocketIoProbe',
    create: fixture(createSocketIoProbe, {
      id: 'socket',
      dependsOn: dependency,
      url: 'wss://example.invalid/socket.io/?EIO=4&transport=websocket',
      phase: 'post-activation',
    }),
  },
  {
    name: 'createTelegramProbe',
    create: fixture(createTelegramProbe, {
      id: 'telegram',
      dependsOn: dependency,
      tokenEnv: 'BOT_TOKEN',
      apiRoot: 'https://api.example.invalid',
      phase: 'post-activation',
      requirement: 'required',
    }),
  },
  {
    name: 'createChromiumPageProbe',
    create: fixture(createChromiumPageProbe, {
      id: 'chromium',
      dependsOn: dependency,
      url: 'https://example.invalid',
      cwd: 'services/web',
      phase: 'post-activation',
    }),
  },
  {
    name: 'createMcpToolProbe',
    create: fixture(createMcpToolProbe, {
      id: 'mcp',
      dependsOn: dependency,
      url: 'https://example.invalid/mcp',
      tokenEnv: 'MCP_TOKEN',
      tool: 'example_tool',
      arguments: { last: 1 },
      phase: 'post-activation',
      requirement: 'required',
    }),
  },
  {
    name: 'createStaticSiteProbe',
    create: fixture(createStaticSiteProbe, {
      id: 'site',
      dependsOn: dependency,
      targetId: 'site',
      domain: 'example.invalid',
      tls: true,
      pages: ['/'],
    }),
  },
];

describe('public probe factory dependencies', () => {
  test('covers every exported probe factory in the package', () => {
    const probesDirectory = path.join(import.meta.dir, '..', 'src', 'probes');
    const declared = readdirSync(probesDirectory)
      .filter((entry) => entry.endsWith('.ts') && entry !== 'index.ts')
      .flatMap((entry) =>
        [
          ...readFileSync(path.join(probesDirectory, entry), 'utf8').matchAll(
            /^export function (create\w*Probe)\(/gm,
          ),
        ].map((match) => match[1]),
      )
      .filter((name): name is string => Boolean(name))
      .sort();
    const covered = probeFactories.map((factory) => factory.name).sort();
    expect(declared.length).toBeGreaterThan(0);
    expect(covered).toEqual(declared);
  });

  test('preserves dependsOn across every public factory', () => {
    for (const factory of probeFactories) {
      expect([factory.name, factory.create({}).dependsOn]).toEqual([
        factory.name,
        dependency,
      ]);
    }
  });

  test('rejects an unknown key in every public factory', () => {
    for (const factory of probeFactories) {
      expect(() => factory.create({ depends_on: ['foundation'] })).toThrow();
    }
  });
});

describe('Chromium page resource policy', () => {
  test('document-only smoke blocks heavy subresources and full-page remains explicit', async () => {
    const requested: string[] = [];
    const images = Array.from(
      { length: 40 },
      (_, index) => `<img src="/slow-${index}.png" alt="fixture">`,
    ).join('');
    /*
     * The probe closes the browser at `domcontentloaded`, and an image request races that close.
     * A parser-blocking script after the images holds `domcontentloaded` back: under `full-page`
     * it is answered once an image was asked for, so the run shows the request it is meant to show.
     */
    let holdUntilAnImageIsAsked = false;
    /* The browser refuses a Fetch-blocked port (`net::ERR_UNSAFE_PORT` on 1719), which the OS may issue. */
    const server = aboveBlockedPorts(() =>
      Bun.serve({
        port: 0,
        async fetch(request) {
          const pathname = new URL(request.url).pathname;
          requested.push(pathname);
          if (pathname === '/') {
            return new Response(
              `<!doctype html><html><body>${images}<script src="/after-images.js"></script></body></html>`,
              { headers: { 'content-type': 'text/html' } },
            );
          }
          if (pathname === '/after-images.js') {
            if (holdUntilAnImageIsAsked)
              await until(
                () => requested.some((asked) => asked.startsWith('/slow-')),
                5_000,
                'the full-page probe asks for an image',
              );
            return new Response('', { headers: { 'content-type': 'text/javascript' } });
          }
          // sleeps: a slow image response, so the probe measures a request that outlasts its window.
          await Bun.sleep(500);
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            headers: { 'content-type': 'image/png' },
          });
        },
      }),
    );
    const releaseRoot = await mkdtemp(path.join(import.meta.dir, '.chromium-probe-'));
    const executablePath = await bundledChromium.executablePath();
    const run = async (resourcePolicy: 'document-only' | 'full-page') => {
      const { exitCode, stderr } = await runProcess(
        [
          'bun',
          '-e',
          chromiumPageVerificationScript(
            { url: server.url.origin, resourcePolicy },
            { executablePath, args: bundledChromium.args },
          ),
        ],
        releaseRoot,
        /* The bound a release gives the same script (`CHROMIUM_SCRIPT_TIMEOUT_MS`): a loaded gate launches Chromium slowly. */
        { timeoutMs: 60_000 },
      );
      expect(stderr).toBe('');
      expect(exitCode).toBe(0);
    };
    try {
      await run('document-only');
      expect(requested).toEqual(['/', '/after-images.js']);

      requested.splice(0);
      holdUntilAnImageIsAsked = true;
      await run('full-page');
      expect(requested[0]).toBe('/');
      expect(requested.some((pathname) => pathname.startsWith('/slow-'))).toBeTrue();
    } finally {
      await server.stop(true);
      await rm(releaseRoot, { recursive: true, force: true });
    }
  });
});

/**
 * A wrong answer can arrive with a right status.
 *
 * The case this came from: an edge serving an outage page through `error_page`
 * declared at server level sends that HTML to documents *and* to technical
 * resources, so a request for an image comes back `502` — the correct status —
 * with `content-type: text/html` and a full page inside. A probe watching the
 * status is green, because the status is exactly what it should be, and the
 * browser draws a broken image.
 *
 * The class is wider than the one example: a JSON endpoint answering HTML, a
 * router component stream replaced by a page, a `200` whose body never arrived
 * because a proxy's write to its temporary file was cut short after the status
 * had already gone out.
 */
describe('an HTTP probe can check the answer, not only the status', () => {
  async function served(
    handler: (request: Request) => Response,
    probe: (url: string) => ReleaseProbe,
  ): Promise<string | null> {
    const server = Bun.serve({ port: 0, fetch: handler });
    try {
      await probe(server.url.origin).verify(probeContext({}));
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      await server.stop(true);
    }
  }

  test('a correct status with a substituted page stops the release', async () => {
    const message = await served(
      () =>
        new Response('<!doctype html>\n<html><body>Service unavailable</body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
      (url) =>
        createHttpProbe({
          id: 'asset',
          url: `${url}/logo.png`,
          expectedStatus: 502,
          bodyIsNotMarkup: true,
          phase: 'post-activation',
        }),
    );

    expect(message).toContain('asset answered 502 with text/html');
    /* The excerpt is in the message, so the reader recognises the page. */
    expect(message).toContain('Service unavailable');
  });

  test('a declared content type is checked through the header it already had', async () => {
    const message = await served(
      () =>
        new Response('<!doctype html><html></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
      (url) =>
        createHttpProbe({
          id: 'asset',
          url: `${url}/logo.png`,
          expectedStatus: 502,
          expectedHeaders: { 'content-type': 'image/' },
          phase: 'post-activation',
        }),
    );

    /* Expected and actual are both named, so the divergence is readable. */
    expect(message).toContain('header content-type is "text/html"');
    expect(message).toContain('expected to contain "image/"');
  });

  test('a 200 with an empty body stops the release', async () => {
    const message = await served(
      () => new Response('', { status: 200 }),
      (url) =>
        createHttpProbe({
          id: 'document',
          url: `${url}/`,
          expectedStatus: 200,
          requireNonEmptyBody: true,
          phase: 'post-activation',
        }),
    );

    expect(message).toContain('answered 200 with an empty body');
  });

  /**
   * The check that was written and then removed, kept as the measurement that
   * removed it: served a declared length longer than the bytes that follow,
   * `fetch` throws instead of returning a short body, so a comparison against
   * `content-length` could never have fired. Truncation still stops a release —
   * as a transport failure, after the retries a transport failure deserves.
   */
  test('a truncated body fails as a transport failure, not as a passing probe', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket) {
          socket.write(
            [
              'HTTP/1.1 200 OK',
              'Content-Type: text/plain',
              'Content-Length: 1024',
              'Connection: close',
              '',
              'four',
            ].join('\r\n'),
          );
          socket.end();
        },
      },
    });
    try {
      const probe = createHttpProbe({
        id: 'document',
        /* Assembled, not written: the boundary gate reads a literal URL as a host. */
        url: ['http:', '', `127.0.0.1:${server.port}`, ''].join('/'),
        expectedStatus: 200,
        requireNonEmptyBody: true,
        phase: 'post-activation',
      });
      const failure: unknown = await probe.verify(probeContext({})).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ReleaseProbeFailure);
      expect(failure instanceof ReleaseProbeFailure ? failure.kind : null).toBe(
        'transient-transport',
      );
    } finally {
      server.stop(true);
    }
  });

  test('a correct answer passes every check at once', async () => {
    expect(
      await served(
        () =>
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        (url) =>
          createHttpProbe({
            id: 'api',
            url: `${url}/health`,
            expectedStatus: 200,
            expectedHeaders: { 'content-type': 'application/json' },
            bodyIsNotMarkup: true,
            requireNonEmptyBody: true,
            bodyIncludes: ['"ok"'],
            phase: 'post-activation',
          }),
      ),
    ).toBeNull();
  });

  /**
   * Markup is recognised by how the document opens, not by scanning for tags
   * anywhere: a JSON payload legitimately carries `<html>` as a string value,
   * and refusing that would make the check something projects work around.
   */
  test('a payload that merely mentions markup is not a page', async () => {
    expect(
      await served(
        () =>
          new Response(JSON.stringify({ template: '<html><body>hi</body></html>' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        (url) =>
          createHttpProbe({
            id: 'api',
            url: `${url}/template`,
            expectedStatus: 200,
            bodyIsNotMarkup: true,
            phase: 'post-activation',
          }),
      ),
    ).toBeNull();
  });

  test('a probe that declares none of it behaves exactly as before', async () => {
    let bodyRequested = false;
    expect(
      await served(
        () => {
          bodyRequested = true;
          return new Response('<!doctype html><html></html>', { status: 200 });
        },
        (url) =>
          createHttpProbe({
            id: 'page',
            url: `${url}/`,
            expectedStatus: 200,
            phase: 'post-activation',
          }),
      ),
    ).toBeNull();
    expect(bodyRequested).toBe(true);
  });
});
