import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  PM2_MODULE_CONF_FILE,
  PM2_SYSMONIT_DISABLED_VALUE,
  pm2SysmonitRemediation,
  pm2VersionHasSysMetrics,
  readPm2SysmonitConfig,
  writePm2SysmonitDisabled,
} from '../src/supervisor/pm2-sysmonit.ts';

const tempRoot = temporaryRoots();

describe('PM2 7.1+ SysMetrics configuration guard', () => {
  test('detects PM2 versions that run the built-in SysMetrics worker', () => {
    expect(pm2VersionHasSysMetrics('7.0.3')).toBe(false);
    expect(pm2VersionHasSysMetrics('7.0.4')).toBe(false);
    expect(pm2VersionHasSysMetrics('6.0.8')).toBe(false);
    expect(pm2VersionHasSysMetrics('7.1.0')).toBe(true);
    expect(pm2VersionHasSysMetrics('7.1.2')).toBe(true);
    expect(pm2VersionHasSysMetrics('7.2.0-beta.1')).toBe(true);
    expect(pm2VersionHasSysMetrics('8.0.0')).toBe(true);
    expect(pm2VersionHasSysMetrics('not-a-version')).toBe(false);
  });

  test('reads missing, string false, boolean false trap, explicit true and malformed module_conf.json', async () => {
    const home = await tempRoot('pm2-sysmonit-read-');
    const file = path.join(home, PM2_MODULE_CONF_FILE);

    expect(await readPm2SysmonitConfig(home)).toEqual({
      status: 'enabled-by-default',
      file,
    });

    await writeFile(file, JSON.stringify({ 'pm2-logrotate': { retain: '30' } }));
    expect(await readPm2SysmonitConfig(home)).toEqual({
      status: 'enabled-by-default',
      file,
    });

    await writeFile(file, JSON.stringify({ pm2: { sysmonit: false } }));
    const boolState = await readPm2SysmonitConfig(home);
    expect(boolState.status).toBe('enabled');
    if (boolState.status !== 'enabled') throw new Error('expected enabled');
    expect(boolState.reason).toContain("!= 'false'");

    await writeFile(file, JSON.stringify({ pm2: { sysmonit: 'true' } }));
    expect((await readPm2SysmonitConfig(home)).status).toBe('enabled');

    await writeFile(file, JSON.stringify({ pm2: { sysmonit: 'false' } }));
    expect(await readPm2SysmonitConfig(home)).toEqual({
      status: 'disabled',
      file,
    });

    await writeFile(file, '{not-json');
    expect((await readPm2SysmonitConfig(home)).status).toBe('unreadable');

    await writeFile(file, JSON.stringify(['not-an-object']));
    expect((await readPm2SysmonitConfig(home)).status).toBe('unreadable');
  });

  test('writes string false atomically while preserving existing module_conf.json entries and refusing malformed files', async () => {
    const home = await tempRoot('pm2-sysmonit-write-');
    const file = path.join(home, PM2_MODULE_CONF_FILE);

    const first = await writePm2SysmonitDisabled(home);
    expect(first).toEqual({ changed: true, file });
    expect(await readPm2SysmonitConfig(home)).toEqual({ status: 'disabled', file });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      pm2: { sysmonit: PM2_SYSMONIT_DISABLED_VALUE },
    });

    const repeat = await writePm2SysmonitDisabled(home);
    expect(repeat).toEqual({ changed: false, file });

    await writeFile(
      file,
      JSON.stringify({
        'pm2-logrotate': { max_size: '10M', retain: '30' },
        pm2: { sysmonit: false, customKey: 'keep' },
      }),
    );
    const repaired = await writePm2SysmonitDisabled(home);
    expect(repaired.changed).toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      'pm2-logrotate': { max_size: '10M', retain: '30' },
      pm2: { sysmonit: 'false', customKey: 'keep' },
    });

    const malformed = '{broken';
    await writeFile(file, malformed);
    await expect(writePm2SysmonitDisabled(home)).rejects.toThrow(
      'pm2-sysmonit-config-unreadable',
    );
    expect(await readFile(file, 'utf8')).toBe(malformed);
  });

  test('formats operator remediation with or without custom PM2_HOME', () => {
    expect(pm2SysmonitRemediation()).toBe('pm2 set pm2:sysmonit false && pm2 update');
    expect(pm2SysmonitRemediation('/srv/pm2')).toBe(
      'PM2_HOME="/srv/pm2" pm2 set pm2:sysmonit false && PM2_HOME="/srv/pm2" pm2 update',
    );
  });
});
