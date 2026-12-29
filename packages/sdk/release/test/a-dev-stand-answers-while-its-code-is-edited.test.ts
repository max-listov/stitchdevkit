import { describe, expect, test } from 'bun:test';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest, streamText } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import packageJson from '../../package.json' with { type: 'json' };
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { reloadStart } from '../src/dev-stand/reload-cli.ts';
import {
  RELOAD_SETTINGS_ENVIRONMENT,
  ReloadSettingsSchema,
} from '../src/dev-stand/reload-contract.ts';
import { freePort } from '../src/dev-stand/reload-relay.ts';
import { sourcesNow } from '../src/dev-stand/reload-sources.ts';
import { keepAnswering } from '../src/dev-stand/reload-supervisor.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';

/*
 * The server of a stand started again at every saved file. With several agents writing in the tree it was starting
 * most of the time, and whoever used it was refused.
 */

const tempRoot = temporaryRoots();
const HOST = '127.0.0.1';
const RELOAD_PROGRAM = path.join(import.meta.dir, '../src/dev-stand/reload-cli.ts');

/** A server that takes a moment to start, says which code it is and ends at once when it is told to. */
const server = (answer: string, more = '') => `
import { answer } from './answer.ts';
await Bun.sleep(150);
${more}
Bun.serve({
  hostname: '${HOST}',
  port: Number(process.env.APP_PORT),
  routes: {
    '/slow': async () => { await Bun.sleep(600); return new Response(answer); },
    '/end': () => { setTimeout(() => process.exit(7), 20); return new Response('ending'); },
  },
  fetch: (request, server) =>
    server.upgrade(request) ? undefined : new Response(answer),
  websocket: { message: (socket, text) => { socket.send(answer + ' ' + text); } },
});
// ${answer}
`;

async function stand(
  options: { quietMs?: number; readyWithinMs?: number; servedLongEnoughMs?: number } = {},
) {
  const root = await tempRoot('stand-reload-');
  const source = path.join(root, 'src');
  await mkdir(source);
  const write = (name: string, text: string) => writeFile(path.join(source, name), text);
  await write('answer.ts', `export const answer = 'first';`);
  await write('index.ts', server('one'));
  const port = await freePort(HOST);
  const said: string[] = [];
  const stopping = new AbortController();
  const ended = keepAnswering({
    settings: {
      watch: [source],
      quietMs: options.quietMs ?? 100,
      portVariable: 'APP_PORT',
      readiness: {
        url: `http://${HOST}:${port}/`,
        timeoutMs: options.readyWithinMs ?? 10_000,
      },
      stopTimeoutMs: 5_000,
    },
    argv: [process.execPath, path.join(source, 'index.ts')],
    environment: { PATH: Bun.env.PATH },
    servedLongEnoughMs: options.servedLongEnoughMs ?? 10_000,
    signal: stopping.signal,
    say: (line) => said.push(line),
  });
  const ask = async (route = '') => {
    const response = await fetch(`http://${HOST}:${port}/${route}`, {
      /* A connection of its own for every request: one kept open would stay with the copy it was opened at. */
      headers: { connection: 'close' },
      keepalive: false,
    });
    return await response.text();
  };
  const count = (words: string) => said.filter((line) => line.includes(words)).length;
  return {
    source,
    port,
    write,
    said,
    ask,
    count,
    ended,
    stop: async () => {
      stopping.abort();
      return await ended;
    },
  };
}

describe('a role that reloads', () => {
  test('answers every request while its files are saved again and again', async () => {
    const { write, ask, count, said, stop } = await stand();
    await until(() => count('serving') === 1);
    const answers: string[] = [];
    const failures: unknown[] = [];
    let asking = true;
    const asked = (async () => {
      while (asking) {
        try {
          answers.push(await ask());
        } catch (error) {
          failures.push(error);
        }
        // sleeps: the pause between two requests of a client; every one of them has to be answered.
        await Bun.sleep(10);
      }
    })();
    const slow = ask('slow');
    for (let save = 1; save <= 10; save += 1) {
      await write('answer.ts', `export const answer = 'save ${save}';`);
      // sleeps: the time between two saves of an editor, longer and shorter than the pause a copy waits for.
      await Bun.sleep(save % 2 === 0 ? 260 : 30);
    }
    await until(() => answers.at(-1) === 'save 10');
    asking = false;
    await asked;
    expect(failures).toEqual([]);
    /* A request begun at the first copy ends there. */
    expect(await slow).toBe('first');
    /* Saves that follow each other are one start. */
    expect(count('serving the new code')).toBeGreaterThan(0);
    expect(count('serving the new code')).toBeLessThan(10);
    expect(await stop()).toBe(0);
    expect(said.filter((line) => !line.startsWith('serving'))).toEqual([]);
    await expect(ask()).rejects.toThrow();
  });

  test('starts once for saves that follow each other', async () => {
    const { write, ask, count, stop } = await stand({ quietMs: 500 });
    await until(() => count('serving') === 1);
    for (let save = 1; save <= 20; save += 1) {
      await write('answer.ts', `export const answer = 'save ${save}';`);
      // sleeps: the saves go on for longer than the pause, so that a start without one falls among them.
      await Bun.sleep(50);
    }
    await until(async () => (await ask()) === 'save 20');
    expect(count('serving the new code')).toBe(1);
    expect(await stop()).toBe(0);
  });

  test('passes an open WebSocket on, and leaves it with the copy it was opened at', async () => {
    const { source, write, ask, count, port, stop } = await stand();
    const farewell = path.join(source, '..', 'farewell');
    await until(() => count('serving') === 1);
    await write(
      'index.ts',
      server(
        'one',
        `process.on('SIGTERM', async () => {
           await Bun.sleep(200);
           await Bun.write(${JSON.stringify(farewell)}, 'said');
           process.exit(0);
         });`,
      ),
    );
    await until(() => count('serving the new code') === 1);
    const talk = async () => {
      const socket = new WebSocket(`ws://${HOST}:${port}/`);
      const said: string[] = [];
      socket.onmessage = ({ data }) => said.push(String(data));
      await new Promise((resolve) => socket.addEventListener('open', resolve));
      return { socket, said };
    };
    const early = await talk();
    early.socket.send('one');
    await until(() => early.said.length === 1);
    await write('answer.ts', `export const answer = 'second';`);
    await until(async () => (await ask()) === 'second');
    const late = await talk();
    late.socket.send('two');
    await until(() => late.said.length === 1);
    expect([early.said, late.said]).toEqual([['first one'], ['second two']]);
    /* A program that has something to finish when it is told to end has the time for it. */
    await until(() => Bun.file(farewell).exists());
    late.socket.close();
    expect(await stop()).toBe(0);
    await until(() => early.socket.readyState === WebSocket.CLOSED);
  });

  test('goes on with the earlier copy when the new code does not start, and takes the repaired one', async () => {
    const { write, ask, count, stop } = await stand({ readyWithinMs: 1_500 });
    await until(() => count('serving') === 1);
    await write('answer.ts', 'export const answer = ;');
    await until(() => count('the new code did not start') === 1);
    expect(await ask()).toBe('first');
    /* Code that starts and never answers is broken too. */
    await write(
      'answer.ts',
      `export const answer = 'silent'; await new Promise((r) => setInterval(r, 1e9));`,
    );
    await until(() => count('not ready within 1500 ms') === 1);
    expect(await ask()).toBe('first');
    await write('answer.ts', `export const answer = 'repaired';`);
    await until(() => count('serving the new code') === 1);
    expect(await ask()).toBe('repaired');
    expect(await stop()).toBe(0);
  });

  test('starts a program again that ended after it had served, and its clients wait for that', async () => {
    const { ask, count, stop } = await stand({ servedLongEnoughMs: 0 });
    await until(() => count('serving') === 1);
    expect(await ask('end')).toBe('ending');
    await until(() => count('the program ended by itself: exit 7') === 1);
    /* Nothing serves at this moment. */
    expect(count('serving')).toBe(1);
    expect(await ask()).toBe('first');
    expect(count('serving')).toBe(2);
    expect(await stop()).toBe(0);
  });

  test('ends when nothing serves, so that the service manager starts it again', async () => {
    const broken = await stand();
    await until(() => broken.count('serving') === 1);
    expect(await broken.ask('end')).toBe('ending');
    expect(await broken.ended).toBe(1);
    expect(broken.said.at(-1)).toBe('the program ended by itself: exit 7');

    const never = await stand();
    await never.write('index.ts', 'process.exit(3);');
    expect(await never.ended).toBe(1);
    expect(never.said).toEqual([
      'the program did not start, and nothing serves: it ended: exit 3',
    ]);
  });
});

test('the program a unit starts holds the port, hides its settings from the server and ends with it', async () => {
  const root = await tempRoot('stand-reload-program-');
  const program = path.join(root, 'index.ts');
  await writeFile(
    program,
    `console.log('server ' + process.pid);
     Bun.serve({ hostname: '${HOST}', port: Number(process.env.APP_PORT),
       fetch: () => new Response(process.env.KEPT + ' ' + process.env.${RELOAD_SETTINGS_ENVIRONMENT}) });`,
  );
  const port = await freePort(HOST);
  const url = `http://${HOST}:${port}/`;
  const settings = {
    watch: [program],
    quietMs: 100,
    portVariable: 'APP_PORT',
    readiness: { url, timeoutMs: 10_000 },
    stopTimeoutMs: 5_000,
  };
  const child = spawnUnderTest(
    [process.execPath, '--no-env-file', '--config=/dev/null', RELOAD_PROGRAM, program],
    {
      cwd: root,
      env: {
        PATH: Bun.env.PATH,
        KEPT: 'kept',
        [RELOAD_SETTINGS_ENVIRONMENT]: JSON.stringify(settings),
      },
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  const output = streamText(child.stdout);
  await until(async () => (await fetch(url).catch(() => null))?.ok === true);
  expect(await (await fetch(url)).text()).toBe('kept undefined');
  child.kill('SIGTERM');
  expect(await child.exited).toBe(0);
  const said = await output;
  expect(said).toContain('[devkit reload] serving after');
  const server = Number(/server (\d+)/.exec(said)?.[1]);
  expect(server).toBeGreaterThan(0);
  expect(() => process.kill(server, 0)).toThrow();

  /* Started by hand it has nothing to go by, and says who starts it. */
  expect(() => reloadStart({}, ['index.ts'])).toThrow('devkit dev up');
  expect(
    reloadStart({ A: '1', [RELOAD_SETTINGS_ENVIRONMENT]: JSON.stringify(settings) }, [
      'x.ts',
    ]),
  ).toEqual({ settings, argv: [process.execPath, 'x.ts'], environment: { A: '1' } });
});

test('the sources differ after a file was written, added, moved or removed, and not after what no program reads', async () => {
  const root = await tempRoot('stand-reload-sources-');
  const at = (name: string) => path.join(root, name);
  await writeFile(at('a.ts'), 'one');
  const seen = [sourcesNow([root])];
  const changed = () => {
    seen.push(sourcesNow([root]));
    return seen.at(-1) !== seen.at(-2);
  };
  expect(changed()).toBe(false);
  await writeFile(at('a.ts'), 'other');
  expect(changed()).toBe(true);
  await mkdir(at('new/deep'), { recursive: true });
  await writeFile(at('new/deep/b.sql'), 'select 1');
  expect(changed()).toBe(true);
  await rename(at('new/deep/b.sql'), at('new/c.sql'));
  expect(changed()).toBe(true);
  await rm(at('new/c.sql'));
  expect(changed()).toBe(true);
  await mkdir(at('node_modules'));
  for (const name of [
    'a.test.ts',
    '.a.ts.swp',
    'a.ts~',
    'a.ts.tmp.81',
    'node_modules/x.js',
  ])
    await writeFile(at(name), 'x');
  expect(changed()).toBe(false);
  /* A file named by itself is read whatever it is called, and one that does not exist yet is no error. */
  const named = sourcesNow([at('.env')]);
  await writeFile(at('.env'), 'A=1');
  expect(sourcesNow([at('.env')])).not.toBe(named);
});

describe('the declaration of a role that reloads', () => {
  type DeclaredRole = Parameters<typeof defineDevStand>[0]['roles'][number];
  const reload = { watch: ['packages/api/src'], portVariable: 'APP_PORT' };
  const plain: DeclaredRole = {
    id: 'api',
    cwd: 'packages/api',
    command: { executable: 'bun', args: ['src/index.ts'] },
    environment: { NODE_ENV: 'development' },
    memoryPause: { mode: 'pausable', reason: 'example' },
    readiness: { kind: 'http', url: 'http://127.0.0.1:4100/health', timeoutMs: 9_000 },
  };
  const role: DeclaredRole = { ...plain, reload };
  const render = (declared: DeclaredRole) =>
    renderDevStandPlan({
      declaration: defineDevStand({ id: 'example', roles: [declared] }),
      repoRoot: '/srv/example',
      namesPlace: '/var/lib/example',
      user: 'dev',
      group: 'dev',
      resolvedExecutables: { api: '/usr/local/bin/bun' },
    }).units[0];

  test('starts the supervisor of the installed DevKit, which is told what to watch and where to ask', () => {
    const unit = render(role);
    expect(unit?.args).toEqual([
      '--no-env-file',
      '--config=/dev/null',
      '/srv/example/node_modules/stitchdevkit/release/src/dev-stand/reload-cli.js',
      'src/index.ts',
    ]);
    /* The package ships the supervisor where the unit starts it. */
    expect(`./${unit?.args[2]?.split('/node_modules/stitchdevkit/')[1]}`).toBe(
      packageJson.entrypoints['dev-stand-reload'].replace(/\.ts$/, '.js'),
    );
    expect(unit?.contents).toContain('KillMode=mixed\n');
    const text = unit?.environmentFile?.contents ?? '';
    expect(text).toContain('NODE_ENV');
    expect(text).toContain(RELOAD_SETTINGS_ENVIRONMENT);
    expect(render(plain)?.args).toEqual(['src/index.ts']);
    expect(render(plain)?.contents).toContain('KillMode=control-group\n');
    expect(render(plain)?.environmentFile?.contents).not.toContain(
      RELOAD_SETTINGS_ENVIRONMENT,
    );
    expect(
      ReloadSettingsSchema.safeParse({ watch: [], quietMs: 1, portVariable: 'A' })
        .success,
    ).toBe(false);
  });

  test('is refused where a copy could not be asked, or would start again by itself', () => {
    const silent = { ...role, readiness: undefined };
    const command = (...args: string[]) => ({
      ...role,
      command: { executable: 'bun', args },
    });
    const refused: [DeclaredRole, string][] = [
      [silent, 'declares no readiness'],
      [command('--watch', 'src/index.ts'), 'has --watch or --hot'],
      [command('run', 'dev'), 'starts a package script'],
      [
        { ...role, command: { executable: 'python3', args: ['a.py'] } },
        'is not started with bun',
      ],
      [{ ...role, reload: { ...reload, watch: ['../other'] } }, 'canonical path inside'],
      [{ ...role, reload: { ...reload, watch: [] } }, 'reload.watch'],
    ];
    for (const [declared, words] of refused)
      expect(() => render(declared)).toThrow(words);
  });
});
