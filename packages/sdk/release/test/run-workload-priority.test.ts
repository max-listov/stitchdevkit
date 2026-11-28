import { expect, test } from 'bun:test';
import { normalizeWorkloadPriority } from '../src/run/workload/priority.ts';

test('a protected inherited score is changed and verified before returning', async () => {
  let score = '-900\n';
  const writes: string[] = [];
  await normalizeWorkloadPriority(0, {
    read: async () => score,
    write: async (value) => {
      writes.push(value);
      score = value;
    },
  });
  expect(writes).toEqual(['0\n']);
  expect(score).toBe('0\n');
  await normalizeWorkloadPriority(0, {
    read: async () => score,
    write: async (value) => {
      writes.push(value);
    },
  });
  expect(writes).toEqual(['0\n']);
});

test('denied writes and wrong kernel readback carry the named refusal and cause', async () => {
  const denied = new Error('EACCES');
  let writes = 0;
  try {
    await normalizeWorkloadPriority(0, {
      read: async () => '-900\n',
      write: async () => {
        writes++;
        throw denied;
      },
    });
    throw new Error('a denied write was accepted');
  } catch (error) {
    expect(error).toMatchObject({
      code: 'run-workload-oom-priority-unavailable',
      cause: denied,
    });
  }
  expect(writes).toBe(1);
  await expect(
    normalizeWorkloadPriority(0, {
      read: async () => '-900\n',
      write: async () => {},
    }),
  ).rejects.toThrow('run-workload-oom-priority-unavailable');
});

test('node policy refuses negative protection before touching the kernel', async () => {
  let reads = 0;
  await expect(
    normalizeWorkloadPriority(-900, {
      read: async () => {
        reads++;
        return '0\n';
      },
      write: async () => {},
    }),
  ).rejects.toThrow();
  expect(reads).toBe(0);
});
