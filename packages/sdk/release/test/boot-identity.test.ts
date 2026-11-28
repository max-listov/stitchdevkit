import { expect } from 'bun:test';
import { observeProcessInstance } from 'stitchkit/process';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { readBootIdentity, readLinuxBootId } from '../src/system/boot-identity.ts';

linuxTest(
  'the Linux boot id is the one the process lifetime of this very process carries',
  async () => {
    const own = await observeProcessInstance(process.pid);
    if (own.state !== 'observed') throw new Error('own lifetime unavailable');
    const bootId = await readLinuxBootId();
    expect(bootId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(bootId).toBe(own.instance.bootId);
    expect(await readBootIdentity('linux')).toBe(bootId);
  },
);
