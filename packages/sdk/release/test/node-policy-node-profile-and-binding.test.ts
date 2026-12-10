import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runNodePolicy, showNodePolicy } from '../src/node/policy/policy.ts';

const tempRoot = temporaryRoots();

async function machine() {
  const root = await tempRoot('node-policy-node-facts-');
  const to = path.join(root, 'etc');
  const history = path.join(root, 'history');
  await mkdir(to, { recursive: true });
  return { root, to, history, layout: path.join(root, 'absent-layout.json') };
}

async function candidate(root: string, name: string, document: unknown): Promise<string> {
  const file = path.join(root, name);
  await writeFile(file, `${JSON.stringify(document, null, 2)}\n`);
  return file;
}

function write(place: Awaited<ReturnType<typeof machine>>, file: string) {
  return runNodePolicy({
    mode: 'write',
    source: { kind: 'file', file },
    to: place.to,
    layout: place.layout,
    historyDir: place.history,
  });
}

describe('node-policy judges and writes the node profile and deployment bindings', () => {
  test('a sound node profile is written and an unsound one is refused without writing anything', async () => {
    const place = await machine();
    const unsound = await candidate(place.root, 'bad.json', {
      schema: 'node-profile/v1',
      appsRoot: 'srv',
      envRoot: '/etc/apps',
      service: { user: 'root; rm', group: 'apps' },
    });
    const refused = await write(place, unsound);
    expect(refused.exitCode).toBe(1);
    expect(refused.lines[0]).toStartWith(
      'node-profile.json: node-profile-unreadable: not a node-profile/v1 document: appsRoot',
    );
    expect(refused.lines.at(-1)).toBe(
      `node-policy-refused: nothing was written to ${place.to}`,
    );
    expect(await readdir(place.to)).toEqual([]);

    const sound = await candidate(place.root, 'good.json', {
      schema: 'node-profile/v1',
      appsRoot: '/srv/apps',
      envRoot: '/etc/apps',
      service: 'dynamic',
      defaults: { memoryMb: 512, cpuPercent: 100 },
      webServer: { user: 'www-data' },
    });
    const written = await write(place, sound);
    expect(written.exitCode).toBe(0);
    expect(written.lines[0]).toBe(
      'node-profile.json: applications under /srv/apps, environment files under /etc/apps, dynamic service account, default budget 512 MiB / 100%, web server www-data',
    );
    expect(
      JSON.parse(await readFile(path.join(place.to, 'node-profile.json'), 'utf8')),
    ).toMatchObject({
      appsRoot: '/srv/apps',
    });
  });

  test('a binding lands at the path its own fields name, a misplaced one is refused, and show lists it', async () => {
    const place = await machine();
    const binding = await candidate(place.root, 'binding.json', {
      schema: 'deployment-binding/v1',
      project: 'shop',
      environment: 'prod',
      node: 'prod-node',
    });
    expect((await write(place, binding)).lines).toEqual([
      'deployments/shop/prod.json: shop/prod is released to node prod-node',
      `${path.join(place.to, 'deployments/shop/prod.json')}: written from ${binding}`,
    ]);

    const misplacedDirectory = path.join(place.root, 'candidate');
    await mkdir(path.join(misplacedDirectory, 'deployments/shop'), { recursive: true });
    await writeFile(
      path.join(misplacedDirectory, 'deployments/shop/staging.json'),
      JSON.stringify({
        schema: 'deployment-binding/v1',
        project: 'shop',
        environment: 'prod',
        node: 'other-node',
      }),
    );
    const misplaced = await runNodePolicy({
      mode: 'write',
      source: { kind: 'directory', directory: misplacedDirectory },
      to: place.to,
      layout: place.layout,
      historyDir: place.history,
    });
    expect(misplaced.exitCode).toBe(1);
    expect(misplaced.lines[0]).toBe(
      'deployments/shop/staging.json: deployment-binding-misplaced: deployments/shop/staging.json holds the binding of shop/prod, which belongs at deployments/shop/prod.json',
    );
    expect(
      JSON.parse(
        await readFile(path.join(place.to, 'deployments/shop/prod.json'), 'utf8'),
      ).node,
    ).toBe('prod-node');

    const shown = await showNodePolicy({
      configDir: place.to,
      layout: place.layout,
      historyDir: null,
    });
    expect(
      shown.result.files
        .filter((entry) => entry.present)
        .map((entry) => [entry.name, entry.verdict]),
    ).toEqual([['deployments/shop/prod.json', 'sound']]);
  });
});
