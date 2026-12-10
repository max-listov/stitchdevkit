import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';
import type { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { NodePortReconcileSchema } from '../src/node/port-reconcile.ts';
import { NodeRouteRegistrySchema } from '../src/node/route/registry.ts';

const tempRoot = temporaryRoots();
const operator: ReturnType<typeof createHostAppsOperator> = Object.create(null);
const identity = (projectId: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId,
  deploymentId: 'primary',
  environment: 'production',
});

/* What `nginx -T` prints for the hand-written servers of the node: one server per name. */
function nginx(servers: Record<string, number>): string {
  return `# configuration file /etc/nginx/sites-enabled/hand.conf:\n${Object.entries(
    servers,
  )
    .map(
      ([domain, port]) =>
        `server { listen 80; server_name ${domain}; location / { proxy_pass http://127.0.0.1:${port}; } }`,
    )
    .join('\n')}\n`;
}

async function fixture() {
  const root = await tempRoot('ports-reconcile-');
  const stateRoot = path.join(root, 'state');
  const project = path.join(root, 'projects', 'shop');
  await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
  await mkdir(project, { recursive: true });
  const site = (domain: string, target: string, port?: number) => ({
    domain,
    environment: 'production',
    target,
    ...(port === undefined ? {} : { port }),
  });
  await writeFile(
    path.join(project, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/shop' },
      domain: {
        sites: [
          site('free.shop.example', 'api', 3085),
          site('taken.shop.example', 'api', 3071),
          site('shop.example', 'web'),
          site('drift.shop.example', 'api', 3080),
          site('hand.shop.example', 'admin'),
        ],
      },
    }),
  );
  const broken = path.join(root, 'projects', 'broken');
  await mkdir(broken, { recursive: true });
  await writeFile(path.join(broken, '.passport.json'), '{ "domain": { "sites": 1 } }');
  await importDeploymentReservation({
    stateRoot,
    identity: identity('neighbour'),
    variable: 'PORT',
    port: 3071,
  });
  await importDeploymentReservation({
    stateRoot,
    identity: identity('shop'),
    variable: 'web:PORT',
    port: 41_000,
  });
  await writeFile(
    path.join(stateRoot, 'runtime', 'routes.json'),
    JSON.stringify(
      NodeRouteRegistrySchema.parse({
        schema: 'node-routes/v1',
        revision: 1,
        routes: [
          {
            schema: 'node-route-fragment/v1',
            identity: identity('shop'),
            routeId: 'web',
            file: '/etc/nginx/devkit/shop-web.conf',
            sha256: 'c'.repeat(64),
            exposure: 'public',
            bindAddress: '0.0.0.0',
            domains: ['shop.example'],
            listeners: [{ port: 80, tls: false }],
            upstream: 'http://127.0.0.1:41000',
          },
        ],
      }),
    ),
  );
  return { root, stateRoot };
}

async function reconcile(stateRoot: string, args: string[], nginxText: string | null) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runHostAppsCli({
    args: ['ports-reconcile', ...args],
    operator,
    portStateRoot: async () => stateRoot,
    portNginx: async () => nginxText,
    write: (value) => {
      stdout += value;
    },
    stderr: (value) => {
      stderr += value;
    },
  });
  return { exitCode, stdout, stderr };
}

test('each site reads passport, registry, node route and nginx, and says what the release does', async () => {
  const { root, stateRoot } = await fixture();
  const registry = await readFile(
    path.join(stateRoot, 'deployment-reservations.json'),
    'utf8',
  );
  const served = nginx({
    'free.shop.example': 3085,
    'taken.shop.example': 3071,
    'shop.example': 41_000,
    'drift.shop.example': 3081,
    'hand.shop.example': 3090,
  });
  const { exitCode, stdout, stderr } = await reconcile(
    stateRoot,
    [path.join(root, 'projects'), '--json'],
    served,
  );
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  const answer = NodePortReconcileSchema.parse(JSON.parse(stdout));
  const row = (domain: string) => answer.rows.find((entry) => entry.domain === domain);

  expect(row('free.shop.example')?.release).toMatchObject({
    action: 'adopt',
    port: 3085,
  });
  expect(row('free.shop.example')?.mismatches).toEqual([]);
  expect(row('shop.example')).toMatchObject({
    nodeRoute: { deployment: 'shop/primary/production', port: 41_000 },
    release: { action: 'keep', port: 41_000 },
    mismatches: [],
  });
  expect(row('taken.shop.example')?.release).toMatchObject({
    action: 'held',
    port: 3071,
  });
  expect(row('taken.shop.example')?.mismatches).toEqual([
    '3071 is held by neighbour/primary/production (PORT)',
  ]);
  expect(row('drift.shop.example')?.mismatches).toEqual([
    '3080 is declared, and nginx proxies drift.shop.example to 3081',
  ]);
  /* The case this exists for: a product nginx serves that the release would move. */
  expect(row('hand.shop.example')?.release.action).toBe('issue');
  expect(row('hand.shop.example')?.mismatches[0]).toContain(
    'the first release would issue a new port from 41000–41999 and move the product. Add "port": 3090 to the site',
  );
  expect(
    answer.unreadable.map((entry) => path.basename(path.dirname(entry.file))),
  ).toEqual(['broken']);
  /* The neighbour's reservation is the holder on the taken site's row, and not a row again. */
  expect(
    answer.rows.some(
      (entry) => entry.project === null && entry.release.detail.startsWith('neighbour/'),
    ),
  ).toBe(false);
  expect(row('taken.shop.example')?.held).toEqual([
    { port: 3071, kind: 'deployment', holder: 'neighbour/primary/production (PORT)' },
  ]);
  /* Read only: the registry is byte for byte what it was. */
  expect(
    await readFile(path.join(stateRoot, 'deployment-reservations.json'), 'utf8'),
  ).toBe(registry);

  const text = await reconcile(stateRoot, [path.join(root, 'projects')], served);
  expect(text.stdout).toContain('nginx read');
  expect(text.stdout).toMatch(
    /^! taken\.shop\.example \[production api\] {2}3071 \/ 3071 neighbour/m,
  );
  expect(text.stdout).toContain('5 rows · 3 with a discrepancy · 1 unreadable passports');
  /* Unknown is not empty: without nginx the answer says it could not read it. */
  const blind = await reconcile(stateRoot, [path.join(root, 'projects')], null);
  expect(blind.stdout).toContain('nginx unavailable');
});

test('without a scanned passport every port the node holds is still a row', async () => {
  const { stateRoot } = await fixture();
  const { stdout } = await reconcile(stateRoot, ['--json'], null);
  const answer = NodePortReconcileSchema.parse(JSON.parse(stdout));
  expect(
    answer.rows.map((entry) => [entry.domain, entry.release.action, entry.release.port]),
  ).toEqual([
    ['shop.example', 'keep', 41_000],
    [null, 'keep', 3071],
  ]);
});
