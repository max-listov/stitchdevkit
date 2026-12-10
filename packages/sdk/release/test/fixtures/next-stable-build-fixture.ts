import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../../src/index.ts';
import type {
  ReleaseBuildCache,
  ReleaseProcessSupervisor,
  ReleaseRuntimeAdapter,
} from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../../src/engine/options-schema.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { writeFixturePassport } from '../project-fixture.ts';
import { bindTestNodeFacts } from './bound-release-project.ts';

const WORKSPACE_NODE_MODULES = path.resolve(
  import.meta.dir,
  '../../../../../node_modules',
);
const tempRoot = temporaryRoots();

const WebpackCompilerCountSchema = z.object({
  compiler: z.string(),
  built: z.number(),
  stillValid: z.number(),
});
export type WebpackCompilerCount = z.infer<typeof WebpackCompilerCountSchema>;

const TraceEventListSchema = z.array(
  z.object({
    name: z.string(),
    duration: z.number().optional(),
  }),
);
const AppHealthResponseSchema = z.object({
  ok: z.boolean(),
  kind: z.string(),
  version: z.string(),
  cwd: z.string(),
});
const PagesHealthResponseSchema = z.object({
  ok: z.boolean(),
  kind: z.string(),
  version: z.string(),
});

export interface NextReleaseBench {
  root: string;
  publisherRoot: string;
  repositoryRoot: string;
  runtimeRoot: string;
  countsFile: string;
  commitApp: (input: {
    versionTag: string;
    lockContent: string;
    pageNote?: string;
    extraFile?: { relativePath: string; content: string };
  }) => Promise<string>;
  optionsFor: (sha: string) => ReleaseOptions;
  readWebpackCounts: () => Promise<WebpackCompilerCount[]>;
  resetWebpackCounts: () => Promise<void>;
  readTurbopackPersistenceSpans: (dotNextDir: string) => Promise<Record<string, number>>;
}

const fixtureRuntime: ReleaseRuntimeAdapter = {
  id: 'next-fixture-runtime',
  inspect: async () => ({
    name: 'bun',
    version: Bun.version,
    lockfileSha256: '0'.repeat(64),
  }),
  assertCurrent: async () => ({
    name: 'bun',
    version: Bun.version,
    lockfileSha256: '0'.repeat(64),
  }),
};

const noopSupervisor: ReleaseProcessSupervisor = {
  id: 'next-fixture-supervisor',
  inspect: async () => ({}),
  plan: async () => ({}),
  activate: async () => ({
    actions: {},
    after: {},
    observation: 'complete',
  }),
  assertHealthy: async () => undefined,
};

function nextConfigSource(bundler: 'webpack' | 'turbopack', countsFile: string): string {
  if (bundler === 'turbopack') {
    return 'module.exports = { experimental: { cpus: 1 }, turbopack: {} };\n';
  }
  return `const fs = require('node:fs');
module.exports = {
  experimental: { cpus: 1 },
  webpack(config, { isServer, nextRuntime }) {
    const name = isServer ? (nextRuntime === 'edge' ? 'edge' : 'server') : 'client';
    config.plugins.push({
      apply(compiler) {
        let built = 0;
        let stillValid = 0;
        compiler.hooks.thisCompilation.tap('count', (compilation) => {
          compilation.hooks.buildModule.tap('count', () => { built += 1; });
          compilation.hooks.stillValidModule.tap('count', () => { stillValid += 1; });
        });
        compiler.hooks.done.tap('count', () => {
          fs.appendFileSync(${JSON.stringify(countsFile)}, JSON.stringify({ compiler: name, built, stillValid }) + '\\n');
        });
      },
    });
    return config;
  },
};
`;
}

/**
 * Real Git repository + bare mirror + Next.js 16.5 application built through `prepareRelease`.
 * Each release gets its own independent `node_modules` directory at `releases/<sha>/node_modules`
 * (hard-linked from the workspace), matching `bun install --frozen-lockfile` without network access.
 */
export async function createNextReleaseBench(input: {
  bundler: 'webpack' | 'turbopack';
  buildCaches?: ReleaseBuildCache[];
  buildScriptOverride?: string;
}): Promise<NextReleaseBench> {
  const root = await tempRoot(`devkit-next-stable-${input.bundler}-`);
  const publisherRoot = path.join(root, 'publisher');
  const repositoryRoot = path.join(root, 'repo.git');
  const runtimeRoot = path.join(root, 'runtime');
  const environmentFile = path.join(root, 'production.env');
  const countsFile = path.join(root, 'webpack-counts.jsonl');
  await mkdir(publisherRoot, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });
  await writeFileExactMode(environmentFile, 'APP_ENV=test\n', { mode: 0o600 });
  await writeFile(countsFile, '');

  await git(publisherRoot, 'init', '-b', 'main');
  await git(publisherRoot, 'config', 'user.email', 'test@example.invalid');
  await git(publisherRoot, 'config', 'user.name', 'Release Test');
  await git(root, 'init', '--bare', repositoryRoot);
  await git(publisherRoot, 'remote', 'add', 'origin', repositoryRoot);

  const buildCommand =
    input.buildScriptOverride ??
    (input.bundler === 'webpack'
      ? `${JSON.stringify(process.execPath)} ./node_modules/next/dist/bin/next build --webpack`
      : `${JSON.stringify(process.execPath)} ./node_modules/next/dist/bin/next build`);

  const writeAppFiles = async (spec: {
    versionTag: string;
    lockContent: string;
    pageNote?: string;
    extraFile?: { relativePath: string; content: string };
  }) => {
    await mkdir(path.join(publisherRoot, 'app/api/app-health'), { recursive: true });
    await mkdir(path.join(publisherRoot, 'app/about'), { recursive: true });
    await mkdir(path.join(publisherRoot, 'pages/api'), { recursive: true });
    await mkdir(path.join(publisherRoot, 'public'), { recursive: true });
    await writeFile(path.join(publisherRoot, '.gitignore'), 'node_modules/\n.next/\n');
    await writeFixturePassport(publisherRoot, []);
    await writeFile(
      path.join(publisherRoot, 'package.json'),
      JSON.stringify(
        {
          name: 'next-stable-fixture',
          private: true,
          scripts: { build: buildCommand },
        },
        null,
        2,
      ),
    );
    await writeFile(path.join(publisherRoot, 'bun.lock'), `${spec.lockContent}\n`);
    await writeFile(
      path.join(publisherRoot, 'next.config.js'),
      nextConfigSource(input.bundler, countsFile),
    );
    await writeFile(
      path.join(publisherRoot, 'app/layout.jsx'),
      'export default function RootLayout({ children }) { return <html lang="en"><body>{children}</body></html>; }\n',
    );
    await writeFile(
      path.join(publisherRoot, 'app/counter.jsx'),
      `'use client';\nimport { useState } from 'react';\nexport default function Counter() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>clicks:{n}</button>; }\n`,
    );
    await writeFile(
      path.join(publisherRoot, 'app/page.jsx'),
      `import Counter from './counter.jsx';\nexport const dynamic = 'force-dynamic';\nexport default function HomePage() { return <main><h1>home-${spec.versionTag}</h1><p>${spec.pageNote ?? 'default-note'}</p><p>{process.env.RELEASE_MARKER ?? 'none'}</p><Counter /></main>; }\n`,
    );
    await writeFile(
      path.join(publisherRoot, 'app/about/page.jsx'),
      `export default function AboutPage() { return <main><h1>about-${spec.versionTag}</h1></main>; }\n`,
    );
    await writeFile(
      path.join(publisherRoot, 'app/api/app-health/route.js'),
      `export const dynamic = 'force-dynamic';\nexport async function GET() { return Response.json({ ok: true, kind: 'app-route', version: ${JSON.stringify(spec.versionTag)}, cwd: process.cwd() }); }\n`,
    );
    await writeFile(
      path.join(publisherRoot, 'pages/api/pages-health.js'),
      `export default function handler(_req, res) { res.status(200).json({ ok: true, kind: 'pages-api', version: ${JSON.stringify(spec.versionTag)} }); }\n`,
    );
    await writeFile(
      path.join(publisherRoot, 'public/asset.txt'),
      `ASSET_${spec.versionTag}\n`,
    );
    if (spec.extraFile) {
      const target = path.join(publisherRoot, spec.extraFile.relativePath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, spec.extraFile.content);
    }
  };

  const installScript = `
    const { cp } = require('node:fs/promises');
    const { spawnSync } = require('node:child_process');
    const res = spawnSync('cp', ['-al', ${JSON.stringify(WORKSPACE_NODE_MODULES)}, 'node_modules']);
    if (res.status !== 0) {
      cp(${JSON.stringify(WORKSPACE_NODE_MODULES)}, 'node_modules', { recursive: true, verbatimSymlinks: true }).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
    }
  `;
  const stateDirectories = [
    'logs',
    'runtime',
    ...(input.buildCaches?.length ? ['build-cache'] : []),
  ];
  const project = bindTestNodeFacts(
    defineReleaseProject({
      id: `next-stable-${input.bundler}`,
      branch: 'main',
      environmentLink: '.env',
      verificationReportFile: 'runtime/verify.json',
      attemptReportFile: 'runtime/attempt.json',
      bootstrapSeedMarkerFile: 'runtime/seed.json',
      stateDirectories,
      retainedReleases: 3,
      lockWaitSeconds: 60,
      runtime: fixtureRuntime,
      processSupervisor: noopSupervisor,
      commands: {
        gates: { executable: process.execPath, args: ['-e', 'process.exit(0)'] },
        install: { executable: process.execPath, args: ['-e', installScript] },
        build: { executable: process.execPath, args: ['run', 'build'] },
      },
      componentCommands: {
        gates: {
          'web-gate': {
            executable: process.execPath,
            args: ['-e', 'process.exit(0)'],
            phase: 'validate',
            dependsOn: [],
          },
        },
        builds: {
          'web-build': {
            executable: process.execPath,
            args: ['run', 'build'],
            dependsOn: [],
          },
        },
      },
      ...(input.buildCaches ? { buildCaches: input.buildCaches } : {}),
      candidate: {
        ttlSeconds: 3600,
        identityFiles: ['package.json', 'bun.lock'],
      },
      runtimeErrorSignals: {
        errorLog: ['\\bReferenceError\\b'],
        combinedLog: ['\\bError\\b'],
      },
      processes: [
        {
          name: 'fixture-web',
          cwd: '.',
          executable: 'node_modules/.bin/next',
          args: ['start'],
          outputs: ['.next'],
          runtimeStatePaths: ['.next/cache', '.next/server/route-cache'],
          stateRootEnv: [],
          logs: {
            out: 'logs/web.out.log',
            error: 'logs/web.err.log',
            combined: 'logs/web.combined.log',
          },
        },
      ],
      probes: [],
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'manual',
          withDatabaseChanges: 'manual',
        },
      },
    }),
    { repositoryRoot, runtimeRoot, environmentFile },
  );

  const commitApp: NextReleaseBench['commitApp'] = async (spec) => {
    await writeAppFiles(spec);
    await git(publisherRoot, 'add', '.');
    await git(publisherRoot, 'commit', '-m', `release ${spec.versionTag}`);
    await git(publisherRoot, 'push', 'origin', 'main');
    return await git(publisherRoot, 'rev-parse', 'HEAD');
  };

  const optionsFor = (sha: string): ReleaseOptions =>
    ReleaseOptionsSchema.parse({
      command: 'deploy',
      sha,
      project,
      plan: ComponentReleasePlanSchema.parse({
        schemaVersion: 5,
        kind: 'full',
        reason: 'next stable build test',
        changedPaths: ['app/page.jsx'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: ['web'],
        gates: ['web-gate'],
        builds: ['web-build'],
        outputs: ['.next'],
        reusedOutputs: [],
        processes: ['fixture-web'],
        processOutputs: { 'fixture-web': ['.next'] },
        probes: [],
        databaseImpact: false,
      }),
    });

  return {
    root,
    publisherRoot,
    repositoryRoot,
    runtimeRoot,
    countsFile,
    commitApp,
    optionsFor,
    async readWebpackCounts() {
      const raw = await readFile(countsFile, 'utf8');
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => WebpackCompilerCountSchema.parse(JSON.parse(line)));
    },
    async resetWebpackCounts() {
      await writeFile(countsFile, '');
    },
    async readTurbopackPersistenceSpans(dotNextDir: string) {
      const spans: Record<string, number> = {};
      const trace = await readFile(path.join(dotNextDir, 'trace'), 'utf8').catch(
        () => '',
      );
      for (const line of trace.split('\n')) {
        if (!line.trim()) continue;
        for (const event of TraceEventListSchema.parse(JSON.parse(line))) {
          if (/cache|persist|restore|snapshot|compact/i.test(event.name)) {
            spans[event.name] =
              (spans[event.name] ?? 0) + Math.round((event.duration ?? 0) / 1000);
          }
        }
      }
      return spans;
    },
  };
}

async function allocateLoopbackPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to allocate loopback port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

export async function verifyRelocatedNextServer(input: {
  releaseRoot: string;
  expectedVersion: string;
  marker: string;
}): Promise<{
  homeStatus: number;
  homeHtml: string;
  staticAssetStatus: number;
  appHealth: { ok: boolean; kind: string; version: string; cwd: string };
  pagesHealth: { ok: boolean; kind: string; version: string };
  publicAsset: string;
}> {
  const port = await allocateLoopbackPort();
  const nextBin = path.join(input.releaseRoot, 'node_modules/next/dist/bin/next');
  const child = spawnUnderTest(
    [process.execPath, nextBin, 'start', '--hostname', '127.0.0.1', '--port', `${port}`],
    {
      cwd: input.releaseRoot,
      env: {
        ...Bun.env,
        NODE_ENV: 'production',
        RELEASE_MARKER: input.marker,
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdout: 'ignore',
      stderr: 'ignore',
    },
  );
  const base = `http://127.0.0.1:${port}`;
  try {
    const homeResponse = await untilRead(
      async () => {
        try {
          return await fetch(`${base}/`);
        } catch {
          // tolerates: server is still binding its loopback listener.
          return null;
        }
      },
      (response) => response !== null,
      15_000,
      `next start listening on ${base}`,
    );
    if (homeResponse === null) throw new Error(`next start never answered on ${base}`);
    const homeHtml = await homeResponse.text();
    const assetMatch = homeHtml.match(/\/_next\/static\/[^"'\s<>]+/);
    const staticAssetStatus = assetMatch
      ? (await fetch(`${base}${assetMatch[0]}`)).status
      : 0;
    const appHealth = AppHealthResponseSchema.parse(
      await (await fetch(`${base}/api/app-health`)).json(),
    );
    const pagesHealth = PagesHealthResponseSchema.parse(
      await (await fetch(`${base}/api/pages-health`)).json(),
    );
    const publicAsset = (await (await fetch(`${base}/asset.txt`)).text()).trim();
    return {
      homeStatus: homeResponse.status,
      homeHtml,
      staticAssetStatus,
      appHealth,
      pagesHealth,
      publicAsset,
    };
  } finally {
    await stopProcessGroup(child);
  }
}

export function releaseRootFor(options: ReleaseOptions): string {
  return createReleaseLayout(options).releaseRoot;
}
