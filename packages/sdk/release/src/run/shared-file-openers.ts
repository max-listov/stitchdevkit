import { LIBC_LIBRARY } from '../../../src/libc.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  PROC_ALL_PIDS,
  PROC_PIDFDVNODEINFO,
  PROC_PIDLISTFDS,
  PROC_PPID_ONLY,
  PROX_FDTYPE_VNODE,
  VNODE_FDINFO,
} from '../system/darwin-proc-info.ts';

/*
 * Which processes have a file open, asked of macOS file by file. `proc_listpidspath` answers it in
 * one call and takes half a second of CPU, because it also reads the memory map of every process.
 * The open files of one process take 0.02 ms, and those of 1,695 processes 35 ms.
 */

const MAX_PIDS = 16_384;
const MAX_FILES = 16_384;

export interface OpenFile {
  readonly device: number;
  readonly inode: bigint;
}

export interface FileOpeners {
  /** Those of `pids` that have the file open; a process of another account is not answered for. */
  among(pids: readonly number[], file: OpenFile): number[];
  everyone(): number[];
  /** Every process `root` started, directly or through others. */
  below(root: number): number[];
}

/** `null` on a system that is not macOS. */
export async function loadFileOpeners(): Promise<FileOpeners | null> {
  const library = LIBC_LIBRARY[process.platform];
  if (process.platform !== 'darwin' || library === undefined) return null;
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const { i32, ptr, u32, u64 } = FFIType;
  const { symbols: libc } = dlopen(library, {
    proc_listpids: { args: [u32, u32, ptr, i32], returns: i32 },
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
    proc_pidfdinfo: { args: [i32, i32, i32, ptr, i32], returns: i32 },
  });
  const pids = new Int32Array(MAX_PIDS);
  /* Pairs of a descriptor and its type. */
  const files = new Int32Array(MAX_FILES * 2);
  const info = new Uint8Array(VNODE_FDINFO.size);
  const view = new DataView(info.buffer);
  const list = (type: number, of: number): number[] => {
    const bytes = libc.proc_listpids(type, of, pids, pids.byteLength);
    return [...pids.subarray(0, Math.max(0, bytes) / 4)].filter((pid) => pid > 0);
  };
  const has = (pid: number, { device, inode }: OpenFile): boolean => {
    const bytes = libc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, files, files.byteLength);
    for (let at = 0; at < Math.max(0, bytes) / 4; at += 2) {
      const descriptor = files[at];
      if (descriptor === undefined || files[at + 1] !== PROX_FDTYPE_VNODE) continue;
      const read = libc.proc_pidfdinfo(
        pid,
        descriptor,
        PROC_PIDFDVNODEINFO,
        info,
        VNODE_FDINFO.size,
      );
      if (
        read === VNODE_FDINFO.size &&
        view.getUint32(VNODE_FDINFO.device, true) === device &&
        view.getBigUint64(VNODE_FDINFO.inode, true) === inode
      )
        return true;
    }
    return false;
  };
  return {
    among: (asked, file) => asked.filter((pid) => has(pid, file)),
    everyone: () => list(PROC_ALL_PIDS, 0),
    below: (root) => {
      const found = new Set<number>();
      const open = [root];
      for (let pid = open.pop(); pid !== undefined; pid = open.pop())
        for (const child of list(PROC_PPID_ONLY, pid))
          if (!found.has(child)) {
            found.add(child);
            open.push(child);
          }
      return [...found];
    },
  };
}
