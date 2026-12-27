import { createHash } from 'node:crypto';
import {
  appendFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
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
import { publishOnce } from './publish-once.ts';

const WORKSPACE_ROOT = path.resolve(import.meta.dir, '../../../../..');
const WORKSPACE_NODE_MODULES = path.join(WORKSPACE_ROOT, 'node_modules');
const NEXT_DIRECT_PACKAGES: readonly string[] = ['next', 'react', 'react-dom'];
const NEXT_NODE_MODULES_HOLD_LIMIT_MS = 60_000;
const tempRoot = temporaryRoots();

let minimalNodeModulesPromise: Promise<string> | null = null;

async function collectBunClosure(
  workspaceNodeModules: string,
  seeds: readonly string[],
): Promise<string[] | null> {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const name of seeds) {
    // tolerates: missing workspace dependency falls back to copying workspace node_modules.
    const resolved = await realpath(path.join(workspaceNodeModules, name)).catch(
      () => null,
    );
    if (resolved === null) return null;
    queue.push(resolved);
  }
  while (queue.length > 0) {
    const dir = queue.pop();
    if (dir === undefined) break;
    const bunMarker = `${path.sep}.bun${path.sep}`;
    const bunIndex = dir.indexOf(bunMarker);
    if (bunIndex < 0) return null;
    const nmMarker = `${path.sep}node_modules${path.sep}`;
    const endIndex = dir.indexOf(nmMarker, bunIndex + bunMarker.length);
    if (endIndex < 0) return null;
    const bunPkg = dir.slice(0, endIndex);
    if (visited.has(bunPkg)) continue;
    visited.add(bunPkg);
    const nmDir = path.join(bunPkg, 'node_modules');
    // tolerates: a leaf package without nested node_modules has no further edges.
    const entries = await readdir(nmDir).catch(() => null);
    if (entries === null) continue;
    for (const entry of entries) {
      if (entry.startsWith('@')) {
        // tolerates: unreadable or absent scope directory is skipped when walking closure.
        const scoped = await readdir(path.join(nmDir, entry)).catch(() => []);
        for (const sub of scoped) {
          // tolerates: optional peer symlink target absent on this host platform.
          const target = await realpath(path.join(nmDir, entry, sub)).catch(() => null);
          if (target !== null) queue.push(target);
        }
      } else {
        // tolerates: optional dependency symlink target absent on this host platform.
        const target = await realpath(path.join(nmDir, entry)).catch(() => null);
        if (target !== null) queue.push(target);
      }
    }
  }
  return [...visited].sort();
}

async function copyTreeHardLinked(source: string, destination: string): Promise<void> {
  const linked = await runProcess(['cp', '-al', source, destination], WORKSPACE_ROOT, {
    timeoutMs: 30_000,
  });
  if (linked.exitCode !== 0)
    await cp(source, destination, { recursive: true, verbatimSymlinks: true });
}

/**
 * Offline hard-linked minimal `node_modules` holding only Next.js, React and their transitive
 * `.bun` closure, published once per run so each test release avoids linking the full workspace.
 */
function nextFixtureNodeModules(): Promise<string> {
  minimalNodeModulesPromise ??= (async () => {
    const closure = await collectBunClosure(WORKSPACE_NODE_MODULES, NEXT_DIRECT_PACKAGES);
    if (closure === null || closure.length === 0) return WORKSPACE_NODE_MODULES;
    // tolerates: workspace without bun.lock keys the minimal template by resolved package paths.
    const lockBytes = await readFile(path.join(WORKSPACE_ROOT, 'bun.lock')).catch(
      () => null,
    );
    const key = createHash('sha256')
      .update('next-min-node-modules-v1\0')
      .update(process.platform)
      .update('\0')
      .update(process.arch)
      .update('\0')
      .update(lockBytes ?? closure.join('\0'))
      .digest('hex')
      .slice(0, 16);
    const target = path.join(
      os.tmpdir(),
      `devkit-next-node-modules-${process.getuid?.() ?? 'shared'}`,
      `nm-${key}`,
    );
    await publishOnce(
      target,
      async (scratch) => {
        const nm = path.join(scratch, 'node_modules');
        const bunRoot = path.join(nm, '.bun');
        const binRoot = path.join(nm, '.bin');
        await mkdir(bunRoot, { recursive: true });
        await mkdir(binRoot, { recursive: true });
        await Promise.all(
          closure.map((pkgDir) =>
            copyTreeHardLinked(pkgDir, path.join(bunRoot, path.basename(pkgDir))),
          ),
        );
        for (const name of NEXT_DIRECT_PACKAGES) {
          const sourceLink = path.join(WORKSPACE_NODE_MODULES, name);
          const stat = await lstat(sourceLink);
          if (stat.isSymbolicLink()) {
            await symlink(await readlink(sourceLink), path.join(nm, name));
          } else {
            await copyTreeHardLinked(sourceLink, path.join(nm, name));
          }
        }
        const nextBinSource = path.join(WORKSPACE_NODE_MODULES, '.bin', 'next');
        // tolerates: absent .bin/next shim when invoking next/dist/bin/next directly.
        const nextBinStat = await lstat(nextBinSource).catch(() => null);
        if (nextBinStat?.isSymbolicLink()) {
          await symlink(await readlink(nextBinSource), path.join(binRoot, 'next'));
        }
      },
      NEXT_NODE_MODULES_HOLD_LIMIT_MS,
    );
    return path.join(target, 'node_modules');
  })().catch((error: unknown) => {
    minimalNodeModulesPromise = null;
    throw error;
  });
  return minimalNodeModulesPromise;
}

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

interface NextReleaseBench {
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
    return `module.exports = {
  images: { unoptimized: true },
  productionBrowserSourceMaps: false,
  // Fixture verifies next start (not standalone NFT packaging); skip tracing node_modules.
  outputFileTracingExcludes: { '*': ['**/*'] },
  experimental: {
    cpus: 1,
    serverMinification: false,
    turbopackMinify: false,
    turbopackSourceMaps: false,
  },
  turbopack: {},
};
`;
  }
  return `const fs = require('node:fs');
module.exports = {
  images: { unoptimized: true },
  productionBrowserSourceMaps: false,
  // Fixture verifies next start (not standalone NFT packaging); skip tracing node_modules.
  outputFileTracingExcludes: { '*': ['**/*'] },
  experimental: { cpus: 1, serverMinification: false },
  webpack(config, { isServer, nextRuntime }) {
    config.optimization.minimize = false;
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
  /** Directories of `.next` whose previous build files the release keeps serving. */
  previousBuildAssets?: readonly string[];
}): Promise<NextReleaseBench> {
  const root = await tempRoot(`devkit-next-stable-${input.bundler}-`);
  const publisherRoot = path.join(root, 'publisher');
  const repositoryRoot = path.join(root, 'repo.git');
  const runtimeRoot = path.join(root, 'runtime');
  const environmentFile = path.join(root, 'production.env');
  const countsFile = path.join(root, 'webpack-counts.jsonl');
  await mkdir(publisherRoot, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });
  await writeFileExactMode(environmentFile, 'APP_ENV=test\nNEXT_TELEMETRY_DISABLED=1\n', {
    mode: 0o600,
  });
  await writeFile(countsFile, '');

  await Promise.all([
    git(publisherRoot, 'init', '-b', 'main'),
    git(root, 'init', '--bare', repositoryRoot),
  ]);
  await appendFile(
    path.join(publisherRoot, '.git', 'config'),
    `[user]\n\temail = test@example.invalid\n\tname = Release Test\n[remote "origin"]\n\turl = ${repositoryRoot}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );

  const buildCommand =
    input.buildScriptOverride ??
    (input.bundler === 'webpack'
      ? `NEXT_TELEMETRY_DISABLED=1 ${JSON.stringify(process.execPath)} ./node_modules/next/dist/bin/next build --webpack`
      : `NEXT_TELEMETRY_DISABLED=1 ${JSON.stringify(process.execPath)} ./node_modules/next/dist/bin/next build`);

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

  const nodeModulesSource =
    input.buildScriptOverride !== undefined ? null : await nextFixtureNodeModules();
  const installCommand: { executable: string; args: string[] } =
    nodeModulesSource === null
      ? { executable: 'true', args: [] }
      : {
          executable: 'sh',
          args: [
            '-c',
            'cp -al "$1" node_modules || cp -a "$1" node_modules',
            '_',
            nodeModulesSource,
          ],
        };
  const buildCommandSpec =
    input.buildScriptOverride !== undefined
      ? { executable: process.execPath, args: ['run', 'build'] }
      : {
          executable: process.execPath,
          args: [
            './node_modules/next/dist/bin/next',
            'build',
            ...(input.bundler === 'webpack' ? ['--webpack'] : []),
          ],
        };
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
        gates: { executable: 'true', args: [] },
        install: installCommand,
        build: buildCommandSpec,
      },
      componentCommands: {
        gates: {
          'web-gate': {
            executable: 'true',
            args: [],
            phase: 'validate',
            dependsOn: [],
          },
        },
        builds: {
          'web-build': {
            ...buildCommandSpec,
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
          ...(input.previousBuildAssets
            ? { previousBuildAssets: [...input.previousBuildAssets] }
            : {}),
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

/**
 * `next start` from a release root on a loopback port, once its home page renders the expected
 * version: `use` gets the base URL and that page. The server is stopped when `use` returns; a
 * server that exits before it answers is started again, up to three times.
 */
export async function withStartedNextServer<T>(
  input: { releaseRoot: string; expectedVersion: string; marker: string },
  use: (base: string, homeHtml: string, homeStatus: number) => Promise<T>,
): Promise<T> {
  let lastFailure: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = await allocateLoopbackPort();
    const nextBin = path.join(input.releaseRoot, 'node_modules/next/dist/bin/next');
    const child = spawnUnderTest(
      [
        process.execPath,
        nextBin,
        'start',
        '--hostname',
        '127.0.0.1',
        '--port',
        `${port}`,
      ],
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
      type ReadyProbe = { exited: number } | { status: number; html: string };
      const ready = await untilRead(
        async (): Promise<ReadyProbe | null> => {
          if (child.exitCode !== null) return { exited: child.exitCode };
          try {
            const response = await fetch(`${base}/`);
            const html = await response.text();
            if (response.status === 200 && html.includes(input.expectedVersion))
              return { status: response.status, html };
            return null;
          } catch {
            // tolerates: server is still binding its loopback listener.
            return null;
          }
        },
        (result) => result !== null,
        15_000,
        `next start listening on ${base}`,
      );
      if (ready === null) throw new Error(`next start never answered on ${base}`);
      if ('exited' in ready) {
        lastFailure = new Error(
          `next start exited early with code ${ready.exited} on ${base}`,
        );
        continue;
      }
      return await use(base, ready.html, ready.status);
    } catch (error) {
      lastFailure = error;
      if (child.exitCode === null || attempt === 2) throw error;
    } finally {
      await stopProcessGroup(child);
    }
  }
  throw lastFailure ?? new Error('next start never became ready');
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
  return withStartedNextServer(input, async (base, homeHtml, homeStatus) => {
    const assetMatch = homeHtml.match(/\/_next\/static\/[^"'\s<>]+/);
    const [staticAssetStatus, appHealthJson, pagesHealthJson, publicAssetText] =
      await Promise.all([
        assetMatch
          ? fetch(`${base}${assetMatch[0]}`).then((response) => response.status)
          : Promise.resolve(0),
        fetch(`${base}/api/app-health`).then((response) => response.json()),
        fetch(`${base}/api/pages-health`).then((response) => response.json()),
        fetch(`${base}/asset.txt`).then((response) => response.text()),
      ]);
    return {
      homeStatus,
      homeHtml,
      staticAssetStatus,
      appHealth: AppHealthResponseSchema.parse(appHealthJson),
      pagesHealth: PagesHealthResponseSchema.parse(pagesHealthJson),
      publicAsset: publicAssetText.trim(),
    };
  });
}

export function releaseRootFor(options: ReleaseOptions): string {
  return createReleaseLayout(options).releaseRoot;
}
