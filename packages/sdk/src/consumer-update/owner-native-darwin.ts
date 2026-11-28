import { createRequire } from 'node:module';
import { z } from 'zod';
import {
  DARWIN_QUICK_TOOL_TIMEOUT_MS,
  DARWIN_TOOL_TIMEOUT_MS,
  NATIVE_ARGV_MAX_BYTES,
  PROCESS_LISTING_MAX_BYTES,
} from './budgets.ts';
import {
  DarwinProcessUnavailableError,
  darwinToolOutput,
} from './owner-darwin-process-state.ts';

// The untyped native adapter is loaded only by a Darwin operation, keeping ordinary Node imports neutral.
const NativeModuleSchema = z.object({
  ptr: z.custom<(view: ArrayBufferView) => number>(
    (value) => typeof value === 'function',
  ),
  read: z.object({
    i32: z.custom<(pointer: number) => number>((value) => typeof value === 'function'),
  }),
  dlopen: z.custom<
    (
      file: string,
      symbols: Record<string, { args: string[]; returns: string }>,
    ) => unknown
  >((value) => typeof value === 'function'),
});
const NativeLibrarySchema = z.object({
  symbols: z.object({
    sysctl: z.custom<
      (
        mib: number,
        mibSize: number,
        bytes: number,
        size: number,
        next: null,
        nextSize: number,
      ) => number
    >((value) => typeof value === 'function'),
    proc_pidpath: z.custom<(pid: number, bytes: number, size: number) => number>(
      (value) => typeof value === 'function',
    ),
    __error: z.custom<() => number>((value) => typeof value === 'function'),
  }),
  close: z.custom<() => void>((value) => typeof value === 'function'),
});

function darwinLibrary() {
  const native = NativeModuleSchema.parse(createRequire(import.meta.url)('bun:ffi'));
  const library = NativeLibrarySchema.parse(
    native.dlopen('/usr/lib/libSystem.B.dylib', {
      sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'u64'], returns: 'i32' },
      proc_pidpath: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
      __error: { args: [], returns: 'ptr' },
    }),
  );
  return { ...library, ptr: native.ptr, readInt32: native.read.i32 };
}

type DarwinKernelReader = (
  mib: number[],
  bytes: Int32Array | Uint8Array,
) => {
  code: number;
  byteLength: number;
  errno: number | null;
};

/** KERN_ARGMAX is a native int32; a larger KERN_PROCARGS2 buffer can return EINVAL. */
export function readDarwinArgumentBudget(read: DarwinKernelReader): number {
  const bytes = new Int32Array(1);
  const result = read([1, 8], bytes);
  if (result.code !== 0)
    throw new Error(
      `Consumer updater native ARG_MAX unavailable (sysctl errno ${result.errno})`,
    );
  if (
    result.byteLength !== 4 ||
    bytes[0] === undefined ||
    bytes[0] <= 0 ||
    bytes[0] > NATIVE_ARGV_MAX_BYTES
  )
    throw new Error('Consumer updater native ARG_MAX budget or shape refused');
  return bytes[0];
}

function kernelRead(library: ReturnType<typeof darwinLibrary>): DarwinKernelReader {
  return (mibValues, bytes) => {
    const mib = new Int32Array(mibValues);
    const size = new BigUint64Array([BigInt(bytes.byteLength)]);
    const code = library.symbols.sysctl(
      library.ptr(mib),
      mib.length,
      library.ptr(bytes),
      library.ptr(size),
      null,
      0,
    );
    const errno = code === 0 ? null : library.readInt32(library.symbols.__error());
    return { code, byteLength: Number(size[0]), errno };
  };
}

/** KERN_PROCARGS2 begins with argc and a separately padded executable before exact NUL-delimited argv. */
export function parseDarwinProcessArguments(bytes: Uint8Array): string[] {
  if (bytes.byteLength < 5 || bytes.byteLength > NATIVE_ARGV_MAX_BYTES)
    throw new Error('Consumer updater native argv budget or shape refused');
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(
    0,
    true,
  );
  if (count < 1 || count > 4096) throw new Error('Consumer updater native argc refused');
  let offset = 4;
  while (offset < bytes.byteLength && bytes[offset] !== 0) offset++;
  while (offset < bytes.byteLength && bytes[offset] === 0) offset++;
  const argv: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let index = 0; index < count; index++) {
    const start = offset;
    while (offset < bytes.byteLength && bytes[offset] !== 0) offset++;
    if (offset >= bytes.byteLength)
      throw new Error('Consumer updater native argv is incomplete');
    argv.push(decoder.decode(bytes.subarray(start, offset++)));
  }
  return argv;
}

export function readDarwinKernelArguments(
  read: DarwinKernelReader,
  pid: number,
  budget: number,
): string[] {
  if (!Number.isInteger(budget) || budget <= 0 || budget > NATIVE_ARGV_MAX_BYTES)
    throw new Error('Consumer updater native argv budget refused');
  const bytes = new Uint8Array(budget);
  const result = read([1, 49, pid], bytes);
  if (result.code !== 0)
    throw new DarwinProcessUnavailableError(pid, 'argv', result.errno);
  const length = result.byteLength;
  if (!Number.isSafeInteger(length) || length > bytes.byteLength)
    throw new Error('Consumer updater native argv was truncated');
  return parseDarwinProcessArguments(bytes.subarray(0, length));
}

/** Cwd lookup is reserved for processes whose exact native argv identifies an updater. */
export async function readDarwinProcess(pid: number) {
  const library = darwinLibrary();
  try {
    const read = kernelRead(library);
    const argv = readDarwinKernelArguments(read, pid, readDarwinArgumentBudget(read));
    const executableBytes = new Uint8Array(4096);
    if (
      library.symbols.proc_pidpath(
        pid,
        library.ptr(executableBytes),
        executableBytes.byteLength,
      ) <= 0
    )
      throw new DarwinProcessUnavailableError(
        pid,
        'executable',
        library.readInt32(library.symbols.__error()),
      );
    const end = executableBytes.indexOf(0);
    if (end <= 0) throw new Error('Consumer updater native executable is incomplete');
    const executable = new TextDecoder('utf-8', { fatal: true }).decode(
      executableBytes.subarray(0, end),
    );
    const parents = await darwinToolOutput(
      ['/bin/ps', '-p', String(pid), '-o', 'ppid='],
      { timeoutMs: DARWIN_QUICK_TOOL_TIMEOUT_MS, maxBytes: 16384 },
    );
    if (parents.exitCode !== 0) throw new DarwinProcessUnavailableError(pid, 'parent');
    if (!/^\d+$/.test(parents.stdout))
      throw new Error('Consumer updater native parent unavailable');
    const opened = await darwinToolOutput(
      ['/usr/sbin/lsof', '-nP', '-a', '-p', String(pid), '-d', 'cwd', '-F0n'],
      { timeoutMs: DARWIN_TOOL_TIMEOUT_MS, maxBytes: 65536 },
    );
    const cwd = opened.stdout
      .split('\0')
      .find((entry) => entry.startsWith('n'))
      ?.slice(1);
    if (opened.exitCode !== 0) throw new DarwinProcessUnavailableError(pid, 'cwd');
    if (!cwd?.startsWith('/')) throw new Error('Consumer updater native cwd unavailable');
    return { pid, parentPid: Number(parents.stdout), argv, cwd, executable };
  } finally {
    library.close();
  }
}

/** lsof -F fields carry access separately from the numeric file descriptor and hexadecimal device. */
export function darwinDescriptorSnapshotHoldsFile(
  snapshot: string,
  identity: { device: string; inode: string },
): boolean {
  let numeric = false;
  let writable = false;
  let device: string | undefined;
  let inode: string | undefined;
  for (const raw of snapshot.split('\0')) {
    const field = raw.trimStart();
    if (field.startsWith('f')) {
      numeric = /^f\d+$/.test(field);
      writable = false;
      device = undefined;
      inode = undefined;
    }
    if (field.startsWith('a')) writable = field === 'au' || field === 'aw';
    if (field.startsWith('D')) {
      const rawDevice = field.slice(1);
      if (!/^(?:0x)?[a-f0-9]+$/i.test(rawDevice))
        throw new Error('Consumer updater native descriptor device is invalid');
      device = String(BigInt(rawDevice.startsWith('0x') ? rawDevice : `0x${rawDevice}`));
    }
    if (field.startsWith('i')) inode = /^i\d+$/.test(field) ? field.slice(1) : undefined;
    if (numeric && writable && device === identity.device && inode === identity.inode)
      return true;
  }
  return false;
}

export async function darwinHoldsFile(
  pid: number,
  identity: { device: string; inode: string },
): Promise<boolean> {
  const result = await darwinToolOutput(
    ['/usr/sbin/lsof', '-nP', '-a', '-p', String(pid), '-F0faDi'],
    { timeoutMs: DARWIN_TOOL_TIMEOUT_MS, maxBytes: PROCESS_LISTING_MAX_BYTES },
  );
  if (result.exitCode !== 0)
    throw new Error('Consumer updater held descriptor inventory unavailable');
  return darwinDescriptorSnapshotHoldsFile(result.stdout, identity);
}
