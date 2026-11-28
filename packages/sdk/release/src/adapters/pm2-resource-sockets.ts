import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import {
  listProcessDescriptors,
  readDescriptorTarget,
  readTextOrNull,
} from '../../../src/index.ts';
import { ResourceListenerSchema, refusePm2Resource } from './pm2-resource-contract.ts';
export interface ResourceSocketReaders {
  descriptors?: typeof listProcessDescriptors;
  descriptor?: typeof readDescriptorTarget;
  tcpTables?: () => Promise<string[]>;
}

export async function resourceListeningSockets(readers: ResourceSocketReaders) {
  try {
    const tables = await (
      readers.tcpTables ??
      (async () => {
        const [v4, v6] = await Promise.all([
          readFile('/proc/net/tcp', 'utf8'),
          readTextOrNull('/proc/net/tcp6'),
        ]);
        return v6 === null ? [v4] : [v4, v6];
      })
    )();
    if (tables.length === 0) refusePm2Resource('listener-table-empty');
    const listeners = new Map<string, z.infer<typeof ResourceListenerSchema>>();
    for (const table of tables) {
      if (!table.includes('local_address')) refusePm2Resource('listener-table-invalid');
      for (const line of table.trimEnd().split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 10) refusePm2Resource('listener-table-invalid');
        if (fields[3] !== '0A') continue;
        const local = fields[1];
        const port = local?.slice(local.lastIndexOf(':') + 1);
        if (!port || !/^[0-9A-F]{4}$/i.test(port))
          refusePm2Resource('listener-table-invalid');
        const listener = ResourceListenerSchema.parse({
          inode: fields[9],
          port: Number.parseInt(port, 16),
        });
        listeners.set(listener.inode, listener);
      }
    }
    return [...listeners.values()];
  } catch (cause) {
    refusePm2Resource('listener-table-unavailable', cause);
  }
}

export async function resourceMemberSockets(pid: number, readers: ResourceSocketReaders) {
  const sockets: string[] = [];
  const descriptors = await (readers.descriptors ?? listProcessDescriptors)(pid);
  if (descriptors.state !== 'read') refusePm2Resource('descriptors-unavailable');
  for (const descriptor of descriptors.value) {
    const target = await (readers.descriptor ?? readDescriptorTarget)(pid, descriptor);
    if (target.state === 'refused')
      refusePm2Resource('descriptor-unreadable', target.code);
    const inode =
      target.state === 'read' ? /^socket:\[(\d+)\]$/.exec(target.value)?.[1] : undefined;
    if (inode) sockets.push(inode);
  }
  return sockets;
}
