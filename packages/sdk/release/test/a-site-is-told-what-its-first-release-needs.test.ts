import { expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import { initializeProductReleaseRegistry } from '../src/product/product-release-registry.ts';
import { releaseDeployConfigOf } from '../src/release/project-declaration.ts';
import {
  inspectStaticSiteHost,
  type SiteRouteSurface,
} from '../src/static-site/static-site-host-readiness.ts';
import { inspectStaticSiteProducer } from '../src/static-site/static-site-producer-readiness.ts';
import { boundStaticSiteRelease } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();
const identity = {
  schemaVersion: 1,
  projectId: 'landing',
  deploymentId: 'primary',
  environment: 'production',
};

function site(runtimeRoot: string) {
  return boundStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**', 'package.json', 'bun.lock'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
      verification: { domain: 'landing.invalid', pages: ['/'] },
    },
    project: {
      branch: 'main',
      sshHost: 'node.invalid',
      runtimeRoot,
    },
  });
}

/** nginx as it prints itself: the node's own directory, and one hand-written file beside it. */
function surface(input: {
  includeRoot: string | null;
  handWritten?: string;
  grant?: { predecessor?: { file: string; sha256: string } };
  addresses?: { public?: string };
}): SiteRouteSurface {
  return {
    ownership: {
      includeRoot: input.includeRoot,
      exposureAddresses: input.addresses ?? { public: '0.0.0.0' },
      domainPolicies: input.grant
        ? [
            NodeRouteDomainPolicySchema.parse({
              identity,
              domains: ['landing.invalid'],
              ...input.grant,
            }),
          ]
        : [],
    },
    driver: {
      effectiveConfig: async () => ({
        status: 'ok',
        text: input.handWritten
          ? `# configuration file /etc/nginx/nginx.conf:\nhttp { include ${input.handWritten}; }\n# configuration file ${input.handWritten}:\nserver { listen 80; server_name landing.invalid; root /srv/old; }\n`
          : '# configuration file /etc/nginx/nginx.conf:\nhttp { }\n',
      }),
    },
  };
}

test('a node with nothing prepared is told every gap at once, with what to run', async () => {
  const root = await tempRoot('devkit-site-first-host-');
  const runtimeRoot = path.join(root, 'srv/landing');
  const readiness = await inspectStaticSiteHost({
    project: site(runtimeRoot).project,
    domains: ['landing.invalid'],
    profileFile: path.join(root, 'profile.json'),
    surface: surface({ includeRoot: null }),
  });
  /* The run's own temporary root is closed to others, which the served directory check names too. */
  expect(
    Object.fromEntries(
      readiness.checks
        .filter((check) => check.id !== 'served-directory')
        .map((check) => [check.id, check.status]),
    ),
  ).toEqual({
    repository: 'missing',
    'git-version': 'ready',
    'runtime-root': 'missing',
    'domain-grant': 'missing',
    'route-logging': 'ready',
  });
  expect(readiness.checks[0]?.remediation).toBe(
    `git init --bare --initial-branch=main ${runtimeRoot}/repo.git`,
  );
  /* The whole section is given: a section without its other fields is a profile nobody reads. */
  const grant = readiness.checks.find((check) => check.id === 'domain-grant');
  const section = /"routes": (\{.*\})\. Make/.exec(grant?.remediation ?? '')?.[1];
  const routes: unknown = JSON.parse(section ?? 'null');
  expect(HostAppsProfileSchema.shape.routes.safeParse(routes)).toMatchObject({
    success: true,
    data: {
      exposureAddresses: { public: '0.0.0.0' },
      domainPolicies: [{ identity, domains: ['landing.invalid'] }],
    },
  });
});

test('a hand-written vhost is named with its digest, and the grant that takes it over is ready', async () => {
  const root = await tempRoot('devkit-site-first-host-');
  const runtimeRoot = path.join(root, 'srv/landing');
  await mkdir(runtimeRoot, { recursive: true });
  await git(root, 'init', '--bare', '--initial-branch=main', `${runtimeRoot}/repo.git`);
  const handWritten = path.join(root, 'sites/landing.conf');
  await mkdir(path.dirname(handWritten), { recursive: true });
  await writeFile(handWritten, 'server { server_name landing.invalid; }\n');
  const sha256 = await fileSha256(handWritten);
  const includeRoot = path.join(root, 'stitchdevkit-routes');
  const ask = (grant?: { predecessor?: { file: string; sha256: string } }) =>
    inspectStaticSiteHost({
      project: site(runtimeRoot).project,
      domains: ['landing.invalid'],
      profileFile: path.join(root, 'profile.json'),
      surface: surface({ includeRoot, handWritten, ...(grant ? { grant } : {}) }),
    });
  const ungranted = await ask();
  const grantCheck = ungranted.checks.find((check) => check.id === 'domain-grant');
  expect(grantCheck?.status).toBe('missing');
  /* The entry to write is printed whole, with the bytes of the file it takes over. */
  expect(grantCheck?.remediation).toContain(`"file": "${handWritten}"`);
  expect(grantCheck?.remediation).toContain(`"sha256": "${sha256}"`);
  const stale = await ask({ predecessor: { file: handWritten, sha256: 'f'.repeat(64) } });
  expect(stale.checks.find((check) => check.id === 'domain-grant')?.status).toBe(
    'conflicting',
  );
  const ready = await ask({ predecessor: { file: handWritten, sha256 } });
  expect(
    ready.checks
      .filter((check) => check.id !== 'served-directory')
      .map((check) => check.status),
  ).toEqual(['ready', 'ready', 'ready', 'ready', 'ready']);
  expect(ready.checks.find((check) => check.id === 'domain-grant')?.detail).toBe(
    `landing.invalid is granted to this deployment, taking over ${handWritten} with nothing it did lost`,
  );
});

test('a granted site on a node that names no address for it is told so before anything is built', async () => {
  const root = await tempRoot('devkit-site-first-host-');
  const readiness = await inspectStaticSiteHost({
    project: site(path.join(root, 'srv/landing')).project,
    domains: ['landing.invalid'],
    profileFile: path.join(root, 'profile.json'),
    surface: surface({
      includeRoot: path.join(root, 'stitchdevkit-routes'),
      grant: {},
      addresses: {},
    }),
  });
  const check = readiness.checks.find((one) => one.id === 'domain-grant');
  expect(check?.status).toBe('missing');
  expect(check?.remediation).toEndWith('{"public":"0.0.0.0"}');
});

test('a directory the server cannot pass is named, with the mode that lets it', async () => {
  const root = await tempRoot('devkit-site-first-host-');
  const closed = path.join(root, 'home');
  const runtimeRoot = path.join(closed, 'srv/landing');
  await mkdir(runtimeRoot, { recursive: true });
  await chmod(closed, 0o750);
  try {
    const readiness = await inspectStaticSiteHost({
      project: site(runtimeRoot).project,
      domains: ['landing.invalid'],
      profileFile: path.join(root, 'profile.json'),
      surface: surface({ includeRoot: null }),
    });
    const check = readiness.checks.find((one) => one.id === 'served-directory');
    expect(check?.status).toBe('conflicting');
    /* Every closed directory is named, the nearest first: the temporary root above is closed too. */
    expect(check?.remediation).toStartWith(`chmod o+x ${closed} `);
  } finally {
    await chmod(closed, 0o755);
  }
});

/** A repository of the site, on the machine that releases it. */
async function producer(input: {
  manifest: Record<string, unknown>;
  ignore: string;
}): Promise<string> {
  const root = await tempRoot('devkit-site-producer-');
  await writeFile(path.join(root, 'package.json'), JSON.stringify(input.manifest));
  await writeFile(path.join(root, '.gitignore'), input.ignore);
  await git(root, 'init', '-b', 'main');
  return root;
}

const readinessOf = async (projectRoot: string) =>
  Object.fromEntries(
    (
      await inspectStaticSiteProducer(
        releaseDeployConfigOf({ staticSiteRelease: site('/srv/landing') }, projectRoot),
      )
    ).map((check) => [check.id, check.status]),
  );

test('one command names every requirement a repository misses before its first release', async () => {
  const bare = await producer({
    manifest: {
      name: 'landing',
      scripts: { build: 'astro build' },
      dependencies: { zod: 'latest' },
    },
    ignore: 'node_modules\n',
  });
  expect(await readinessOf(bare)).toEqual({
    'package-manager': 'missing',
    'peer-dependencies': 'conflicting',
    scripts: 'missing',
    'gate-declaration': 'missing',
    'ignored-artifacts': 'missing',
    'release-tree': 'missing',
    'git-lfs': 'ready',
  });
  /* The advice is a command that exists: it writes the file from the gates the release runs. */
  const gateAdvice = (
    await inspectStaticSiteProducer(
      releaseDeployConfigOf({ staticSiteRelease: site('/srv/landing') }, bare),
    )
  ).find((check) => check.id === 'gate-declaration')?.remediation;
  expect(gateAdvice).toBe(`devkit gate-declaration '${bare}' --scripts check`);
  const prepared = await producer({
    manifest: {
      name: 'landing',
      packageManager: `bun@${Bun.version}`,
      scripts: { build: 'astro build', check: 'astro check' },
      dependencies: { zod: '^4.6.7' },
    },
    ignore: 'node_modules\n.release-artifacts/\n',
  });
  await mkdir(path.join(prepared, '.devkit'), { recursive: true });
  await writeFile(
    path.join(prepared, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun run check'] }),
  );
  /* The node reads the manifest and the lockfile from every release: the commit holds them. */
  await writeFile(path.join(prepared, 'bun.lock'), 'lock\n');
  await git(prepared, 'add', 'package.json', 'bun.lock', '.gitignore');
  await commit(prepared, 'site');
  expect(Object.values(await readinessOf(prepared))).toEqual([
    'ready',
    'ready',
    'ready',
    'ready',
    'ready',
    'ready',
    'ready',
  ]);
  /* A file that names a gate the release does not run is named against the release's own. */
  await writeFile(
    path.join(prepared, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun run check', 'bun run lint'] }),
  );
  expect((await readinessOf(prepared))['gate-declaration']).toBe('conflicting');
});

test('first-host checks product-release-registry readiness when a static site declares productRelease', async () => {
  const root = await tempRoot('devkit-site-first-host-product-');
  const runtimeRoot = path.join(root, 'srv/landing');
  const versioned = boundStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**', 'package.json', 'bun.lock'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
      verification: { domain: 'landing.invalid', pages: ['/'] },
    },
    project: {
      branch: 'main',
      sshHost: 'node.invalid',
      runtimeRoot,
      productRelease: {
        unit: { versionStrategy: { kind: 'calendar', timeZone: 'UTC' } },
      },
    },
  });
  const missing = await inspectStaticSiteHost({
    project: versioned.project,
    domains: ['landing.invalid'],
    profileFile: path.join(root, 'profile.json'),
    surface: surface({ includeRoot: null }),
  });
  expect(
    missing.checks.find((check) => check.id === 'product-release-registry')?.status,
  ).toBe('missing');

  const registryFile = versioned.project.productRelease?.registryFile;
  if (!registryFile) throw new Error('expected derived registryFile');
  await mkdir(path.dirname(registryFile), { recursive: true });
  await initializeProductReleaseRegistry(registryFile);
  const ready = await inspectStaticSiteHost({
    project: versioned.project,
    domains: ['landing.invalid'],
    profileFile: path.join(root, 'profile.json'),
    surface: surface({ includeRoot: null }),
  });
  expect(
    ready.checks.find((check) => check.id === 'product-release-registry')?.status,
  ).toBe('ready');
});
