/*
 * The numbers of `<sys/proc_info.h>` DevKit asks macOS about processes with. The system answers with
 * how much it wrote, and a size that is not the expected one is no answer.
 */

export const PROC_ALL_PIDS = 1;
export const PROC_PPID_ONLY = 6;
export const PROC_PIDLISTFDS = 1;
export const PROC_PIDTASKALLINFO = 2;
export const PROC_PIDVNODEPATHINFO = 9;
export const PROC_PIDT_SHORTBSDINFO = 13;
export const PROC_PIDFDVNODEINFO = 1;
export const PROC_PIDFDVNODEPATHINFO = 2;
export const PROX_FDTYPE_VNODE = 1;
/** `struct vnode_fdinfo`: `proc_fileinfo` of 24 bytes, then `vinfo_stat` with the device and the inode. */
export const VNODE_FDINFO = { size: 176, device: 24, inode: 32 };
/** `struct vnode_fdinfowithpath`: `vnode_fdinfo`, then the path. */
export const VNODE_FDINFO_PATH = { size: 1200, path: 176 };
/** `struct proc_vnodepathinfo`: the working directory, then the root directory. */
export const PROCESS_DIRECTORIES = { size: 2352, workingDirectory: 152 };
/** `struct proc_bsdshortinfo`, the one answer macOS gives about a process of any account. */
export const PROCESS_SHORT_INFO = {
  size: 64,
  pid: 0,
  parent: 4,
  group: 8,
  status: 12,
  command: 16,
  commandBytes: 16,
  account: 36,
};
/** `struct proc_taskallinfo`: `proc_bsdinfo` of 136 bytes, then `proc_taskinfo`. */
export const PROCESS_TASK_INFO = {
  size: 232,
  pid: 12,
  parent: 16,
  command: 48,
  commandBytes: 16,
  name: 64,
  nameBytes: 32,
  group: 100,
  startSeconds: 120,
  startMicroseconds: 128,
  residentSize: 144,
  userTime: 152,
  systemTime: 160,
};
/** `RUSAGE_INFO_V0` of `<sys/resource.h>`, and its `struct rusage_info_v0`. */
export const RUSAGE_INFO_V0 = 0;
export const PROCESS_USAGE = { size: 96, footprint: 72 };
/** `MAXPATHLEN`: the room a path has in these structures. */
export const DARWIN_PATH_BYTES = 1024;
/** `SZOMB` of `<sys/proc.h>`: it ended and holds nothing. */
export const ENDED_PROCESS_STATUS = 5;
