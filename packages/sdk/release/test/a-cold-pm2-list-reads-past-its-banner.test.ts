import { expect, test } from 'bun:test';
import { parsePm2Jlist } from '../src/foreign-text/pm2.ts';

/*
 * `pm2 jlist` against a daemon that was not running spawns it and prints its banner on stdout
 * before the list. Read whole, the first call looked unparseable and the inventory unavailable;
 * the second, with the daemon up, was fine. Seen on a Mac whose PM2 had not started yet.
 */

const LIST = JSON.stringify([
  { pm_id: 0, name: 'api', pid: 42, pm2_env: { status: 'online' } },
]);

test('the list is read past the daemon banner', () => {
  expect(
    parsePm2Jlist(
      `[PM2] Spawning PM2 daemon with pm2_home=/tmp/pm2\n[PM2] PM2 Successfully daemonized\n${LIST}\n`,
    ),
  ).toEqual(JSON.parse(LIST));
});

test('a warm daemon, an empty list and output with no list', () => {
  expect(parsePm2Jlist(LIST)).toEqual(JSON.parse(LIST));
  expect(parsePm2Jlist('[]\n')).toEqual([]);
  expect(() => parsePm2Jlist('[PM2] Spawning PM2 daemon\n')).toThrow(
    'pm2-jlist-unparseable',
  );
  expect(() => parsePm2Jlist('{"not":"a list"}')).toThrow('pm2-jlist-unparseable');
});
