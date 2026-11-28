import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import { descriptor, node, POLICY, SERVICE } from './fixtures/wire-service-node.ts';

const tempRoot = temporaryRoots();

const MANIFEST = {
  serviceSuffix: 'campaigns',
  endpointPath: '/wire',
  socketEnvironment: 'KIT_SOCKET',
  descriptor: {
    bin: 'fixture-kit',
    args: ['descriptor', '{projectId}', '--out', '{out}'],
  },
};

/* The kit's own command, run by the declaration: it writes the descriptor of the service it is told. */
function kitBin(service: string, exitCode = 0): string {
  return `
const [, , verb, project, flag, out] = process.argv;
if (verb !== 'descriptor' || flag !== '--out' || project !== 'fixture-app') process.exit(64);
if (${exitCode} !== 0) { console.error('kit refused'); process.exit(${exitCode}); }
require('node:fs').writeFileSync(out, ${JSON.stringify(JSON.stringify(descriptor({ service })))});
`;
}

async function stand(bin = kitBin(SERVICE)) {
  const root = await tempRoot('kit-stand-');
  const kit = path.join(root, 'node_modules', 'fixture-kit');
  await mkdir(path.join(kit, 'bin'), { recursive: true });
  await writeFile(path.join(kit, 'bin', 'kit.js'), bin);
  await writeFile(
    path.join(kit, 'package.json'),
    JSON.stringify({
      name: 'fixture-kit',
      version: '4.1.0',
      bin: { 'fixture-kit': './bin/kit.js' },
      stitchdevkit: { wireService: MANIFEST },
    }),
  );
  return root;
}

async function declare(
  n: Awaited<ReturnType<typeof node>>,
  args: string[],
  environment: Record<string, string | undefined> = {},
) {
  const output: string[] = [];
  await runNodeServiceDeclare({
    targetRoot: n.root,
    args,
    environment,
    write: (value) => output.push(value),
  });
  return JSON.parse(output.join(''));
}

const kitArgs = (root: string, extra: string[] = []) => [
  '--kit',
  'fixture-kit',
  '--project',
  'fixture-app',
  '--from',
  root,
  ...extra,
];

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

describe('node-service-declare --kit', () => {
  test('one command writes the kit descriptor and declares what the explicit form declares', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const root = await stand();
      const answer = await declare(
        n,
        kitArgs(root, [
          '--descriptor-root',
          path.join(root, 'stand'),
          '--socket',
          n.socketPath,
        ]),
      );
      expect(answer).toMatchObject({
        status: 'published',
        service: SERVICE,
        listing: 'listed',
      });
      /* The kit's command wrote the descriptor where the manifest and the root put it. */
      expect(
        JSON.parse(
          await readFile(path.join(root, 'stand', '.wire', `${SERVICE}.json`), 'utf8'),
        ).service,
      ).toBe(SERVICE);
      const written = JSON.parse(
        await readFile(path.join(n.paths.serviceRoot, `${SERVICE}.json`), 'utf8'),
      );
      expect(written.binding).toMatchObject({
        service: SERVICE,
        endpointPath: '/wire',
        socketPath: n.socketPath,
      });
      expect(written.callers).toHaveLength(2);
    } finally {
      n.listener.stop(true);
    }
  });

  test('the socket is the variable the kit names when --socket is not given, and --check writes nothing on the node', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const root = await stand();
      expect(
        await declare(n, kitArgs(root, ['--check']), { KIT_SOCKET: n.socketPath }),
      ).toMatchObject({ status: 'would-publish', service: SERVICE });
      expect(await exists(path.join(n.paths.serviceRoot, `${SERVICE}.json`))).toBe(false);
      /* The negative control: neither the option nor the variable names a socket. */
      await expect(declare(n, kitArgs(root, ['--check']))).rejects.toThrow(
        'wire-kit-socket-unnamed: pass --socket, or set KIT_SOCKET',
      );
    } finally {
      n.listener.stop(true);
    }
  });

  test('the options the kit replaces, and options without a kit, are refused by name', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const root = await stand();
      await expect(
        declare(n, [...kitArgs(root), '--service', SERVICE, '--socket', n.socketPath]),
      ).rejects.toThrow('wire-kit-option-conflict');
      await expect(
        declare(n, ['--project', 'fixture-app', '--socket', n.socketPath]),
      ).rejects.toThrow('wire-kit-option-without-kit: --project');
      await expect(
        declare(n, ['--kit', 'fixture-kit', '--from', root, '--socket', n.socketPath]),
      ).rejects.toThrow('wire-kit-project-unnamed');
    } finally {
      n.listener.stop(true);
    }
  });

  test('a kit that is not installed, that fails or that describes another service stops before the node is touched', async () => {
    const n = await node();
    try {
      await n.writeProfile({
        ...POLICY,
        policies: [{ service: '*.campaigns', readers: ['reader-node'], writers: [] }],
      });
      const socket = ['--socket', n.socketPath, '--check'];
      const empty = await tempRoot('kit-empty-');
      await expect(declare(n, kitArgs(empty, socket))).rejects.toThrow(
        'wire-kit-not-installed',
      );
      await expect(
        declare(n, kitArgs(await stand(kitBin(SERVICE, 3)), socket)),
      ).rejects.toThrow(
        'wire-kit-descriptor-failed: fixture-app.campaigns: exit 3: kit refused',
      );
      await expect(
        declare(n, kitArgs(await stand(kitBin('fixture-app.other')), socket)),
      ).rejects.toThrow('wire-service-descriptor-service-differs');
      expect(await exists(path.join(n.paths.serviceRoot, `${SERVICE}.json`))).toBe(false);
    } finally {
      n.listener.stop(true);
    }
  });

  test('a compiled DevKit command runs the kit with Bun, not with itself', async () => {
    const root = await stand();
    const binary = path.join(await tempRoot('kit-compiled-'), 'kit-descriptor');
    const built = await runProcess(
      [
        process.execPath,
        'build',
        '--compile',
        path.join(import.meta.dir, 'fixtures/kit-descriptor-compiled.fixture.ts'),
        '--outfile',
        binary,
      ],
      process.cwd(),
      { timeoutMs: 55_000 },
    );
    expect(built.exitCode).toBe(0);
    /* In 0.239.1 the binary ran itself on the kit's bin: `unknown node command`. */
    const ran = await runProcess([binary, root, path.join(root, 'stand')], root, {
      timeoutMs: 30_000,
    });
    expect(ran.stderr).toBe('');
    expect(ran.exitCode).toBe(0);
    expect(JSON.parse(ran.stdout)).toMatchObject({ service: SERVICE });
    expect(
      JSON.parse(
        await readFile(path.join(root, 'stand', '.wire', `${SERVICE}.json`), 'utf8'),
      ).service,
    ).toBe(SERVICE);
  }, 90_000);
});
