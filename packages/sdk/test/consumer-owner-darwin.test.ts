import { expect, test } from 'bun:test';
import {
  darwinDescriptorSnapshotHoldsFile,
  parseDarwinProcessArguments,
  readDarwinArgumentBudget,
  readDarwinKernelArguments,
} from '../src/consumer-update/owner-native-darwin.ts';

function argumentsRecord(args: string[]) {
  const header = new Uint8Array(4);
  new DataView(header.buffer).setInt32(0, args.length, true);
  return new Uint8Array(
    Buffer.concat([
      header,
      Buffer.from(`/native/bun\0\0\0${args.join('\0')}\0PATH=/fixture\0`),
    ]),
  );
}

test('Darwin argv allocation follows measured KERN_ARGMAX instead of a larger fixed buffer', () => {
  const expected = ['bun', '/updater', '/consumer'];
  const record = argumentsRecord(expected);
  const kernelLimit = 1_048_576;
  const read = (mib: number[], bytes: Int32Array | Uint8Array) => {
    if (mib[1] === 8) {
      expect(mib).toEqual([1, 8]);
      bytes[0] = kernelLimit;
      return { code: 0, byteLength: 4, errno: null };
    }
    expect(mib).toEqual([1, 49, 58089]);
    if (bytes.byteLength > kernelLimit)
      return { code: -1, byteLength: bytes.byteLength, errno: 22 };
    bytes.set(record);
    return { code: 0, byteLength: record.byteLength, errno: null };
  };
  expect(readDarwinKernelArguments(read, 58089, readDarwinArgumentBudget(read))).toEqual(
    expected,
  );
  expect(() => readDarwinKernelArguments(read, 58089, 2 * kernelLimit)).toThrow(
    'errno 22',
  );
});

test.each([0, -1, 2_097_153])(
  'Darwin rejects invalid native ARG_MAX %s without allocating argv',
  (limit) => {
    expect(() =>
      readDarwinArgumentBudget((_mib, bytes) => {
        bytes[0] = limit;
        return { code: 0, byteLength: 4, errno: null };
      }),
    ).toThrow('ARG_MAX budget or shape');
  },
);

test('Darwin refuses short or unavailable ARG_MAX and truncated argv without fallback', () => {
  expect(() =>
    readDarwinArgumentBudget((_mib, bytes) => {
      bytes[0] = 1_048_576;
      return { code: 0, byteLength: 3, errno: null };
    }),
  ).toThrow('shape');
  expect(() =>
    readDarwinArgumentBudget(() => ({ code: -1, byteLength: 4, errno: 13 })),
  ).toThrow('errno 13');
  expect(() =>
    readDarwinKernelArguments(
      () => ({ code: 0, byteLength: 8192, errno: null }),
      1,
      4096,
    ),
  ).toThrow('truncated');
});

test('Darwin native argv preserves spaces and empty argument boundaries, while incomplete snapshots refuse', () => {
  const expected = [
    '/native/bun',
    '/path with spaces/update.js',
    '/consumer with spaces',
    '',
    '--owner-launch',
    'id',
  ];
  expect(parseDarwinProcessArguments(argumentsRecord(expected))).toEqual(expected);
  const full = argumentsRecord(['/native/bun', '/target', '/consumer']);
  const end = Buffer.from(full).indexOf(Buffer.from('/consumer')) + 3;
  expect(() => parseDarwinProcessArguments(full.subarray(0, end))).toThrow('incomplete');
  expect(() => parseDarwinProcessArguments(new Uint8Array(4))).toThrow('shape');
  const badCount = argumentsRecord(['bun']);
  new DataView(badCount.buffer).setInt32(0, 99999, true);
  expect(() => parseDarwinProcessArguments(badCount)).toThrow('argc');
});

test('Darwin lsof full field snapshot requires numeric writable FD and exact device+inode', () => {
  const identity = { device: '16777234', inode: '424242' };
  const writable = 'p991\0\nf64\0au\0D0x1000012\0i424242\0';
  expect(darwinDescriptorSnapshotHoldsFile(writable, identity)).toBe(true);
  expect(darwinDescriptorSnapshotHoldsFile(writable.replace('au', 'ar'), identity)).toBe(
    false,
  );
  expect(
    darwinDescriptorSnapshotHoldsFile(writable.replace('f64', 'ftxt'), identity),
  ).toBe(false);
  expect(
    darwinDescriptorSnapshotHoldsFile(writable.replace('424242', '424243'), identity),
  ).toBe(false);
  expect(
    darwinDescriptorSnapshotHoldsFile(
      writable.replace('0x1000012', '0x1000013'),
      identity,
    ),
  ).toBe(false);
  expect(darwinDescriptorSnapshotHoldsFile('p991\0f64\0au\0D0x1000012\0', identity)).toBe(
    false,
  );
  expect(() => darwinDescriptorSnapshotHoldsFile('f64\0au\0D0x0x1\0', identity)).toThrow(
    'device',
  );
});
