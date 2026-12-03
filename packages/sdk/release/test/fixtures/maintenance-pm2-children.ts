import { expect } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import type { Pm2MaintenanceQuiescence } from '../../src/supervisor/pm2-maintenance-quiescence-contract.ts';

const BrowserOwnerSchema = z.strictObject({
  helperPid: z.number().int().positive(),
  helperStartId: z.string().regex(/^\d+$/),
  browserPid: z.number().int().positive(),
  browserStartId: z.string().regex(/^\d+$/),
  wsEndpoint: z.string(),
});
/**
 * The helper that owns the browser, once it has said so. A late browser is started while its app
 * stops, and the app's stop deadline does not wait for Chromium: the helper's record can appear after
 * the release has already refused, so it is waited for, not read at once.
 */
async function browserOwner(stateRoot: string, pid: number) {
  const record = path.join(stateRoot, `data/browser-${pid}.json`);
  await until(() => Bun.file(record).exists(), 60_000, `browser helper record ${record}`);
  return BrowserOwnerSchema.parse(JSON.parse(await readFile(record, 'utf8')));
}
/**
 * The late writer is started inside its app's stop and publishes its record from there, so the record
 * can appear after the release has already refused: it is waited for, not read at once.
 */
export async function assertFixtureWriterAlive(stateRoot: string) {
  const ready = path.join(stateRoot, 'data/orphan-ready.json');
  await until(() => Bun.file(ready).exists(), 60_000, `late writer record ${ready}`);
  const orphan = Number(await readFile(path.join(stateRoot, 'data/orphan-pid'), 'utf8'));
  const writer = z
    .strictObject({
      pid: z.number().int().positive(),
      port: z.number().int().positive(),
    })
    .parse(await Bun.file(ready).json());
  expect(writer.pid).toBe(orphan);
  const response = await fetch(`http://127.0.0.1:${writer.port}`, {
    signal: AbortSignal.timeout(2000),
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('writer');
}
export async function assertFixtureBrowserAlive(stateRoot: string, pid: number) {
  const browser = await browserOwner(stateRoot, pid);
  for (const [nativePid, start] of [
    [browser.helperPid, browser.helperStartId],
    [browser.browserPid, browser.browserStartId],
  ]) {
    if (typeof nativePid !== 'number' || typeof start !== 'string')
      throw new Error('Browser fixture identity is incomplete');
    const stat = await readFile(`/proc/${nativePid}/stat`, 'utf8');
    expect(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]).toBe(start);
  }
  const connected = await chromium.connect(browser.wsEndpoint);
  try {
    const page = await connected.newPage();
    expect(await page.evaluate('2 + 2')).toBe(4);
  } finally {
    await connected.close();
  }
}
export async function assertFixtureBrowserReleased(
  stateRoot: string,
  pid: number,
  quiescence: Pm2MaintenanceQuiescence,
) {
  const browser = await browserOwner(stateRoot, pid);
  const entry = quiescence.entries['maintenance-backend'];
  if (!entry) throw new Error('Browser backend quiescence missing');
  expect(entry.resources.groups.length).toBeGreaterThanOrEqual(3);
  expect(entry.resources.members.length).toBeGreaterThan(entry.resources.groups.length);
  expect(entry.released.scopeUnknownRemaining).toBe(0);
  expect(entry.released.admittedSuccessors).toEqual([]);
  for (const nativePid of [browser.helperPid, browser.browserPid]) {
    const member = entry.resources.members.find((one) => one.pid === nativePid);
    if (!member) throw new Error('Actual browser lifetime absent from native capture');
    expect((await probeProcessOwner(nativePid, member.instance)).identity).toBe(
      'pid-gone',
    );
  }
}
function killFixtureChild(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'ESRCH'))
      throw cause;
  }
}
export async function stopMaintenanceFixtureChildren(stateRoot: string) {
  for (const name of await readdir(path.join(stateRoot, 'data'))) {
    if (!/^browser-\d+\.json$/.test(name)) continue;
    const browser = BrowserOwnerSchema.parse(
      JSON.parse(await readFile(path.join(stateRoot, 'data', name), 'utf8')),
    );
    const helper = `/proc/${browser.helperPid}/stat`;
    if (!(await Bun.file(helper).exists())) continue;
    const stat = await readFile(helper, 'utf8');
    if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] !== browser.helperStartId)
      throw new Error('Fixture helper epoch changed before cleanup');
    process.kill(browser.helperPid, 'SIGTERM');
    await until(
      async () => !(await Bun.file(helper).exists()),
      10000,
      'Fixture browser helper did not exit',
    );
  }
  const orphanFile = path.join(stateRoot, 'data/orphan-pid');
  if (await Bun.file(orphanFile).exists()) {
    const orphan = Number(await readFile(orphanFile, 'utf8'));
    if (!Number.isSafeInteger(orphan) || orphan <= 0)
      throw new Error('Fixture orphan PID invalid');
    killFixtureChild(orphan);
    await until(
      async () => !(await Bun.file(`/proc/${orphan}/stat`).exists()),
      5000,
      'Fixture orphan did not exit',
    );
  }
}
