import { expect, test } from 'bun:test';
import { readApplicationRuntimeContext } from '../src/runtime.ts';

test('runtime context distinguishes local, partial, invalid and managed identities', () => {
  expect(readApplicationRuntimeContext({})).toEqual({ status: 'local' });
  const environment = {
    DEVKIT_RELEASE_SHA: 'a'.repeat(40),
    DEVKIT_RELEASE_ROOT: '/runtime/releases/source',
    DEVKIT_RELEASE_STATE_ROOT: '/runtime/state',
    DEVKIT_RELEASE_IDENTITY_FILE: '/runtime/releases/source/identity.json',
  };
  expect(readApplicationRuntimeContext(environment).status).toBe('managed');
  for (const name of Object.keys(environment)) {
    expect(readApplicationRuntimeContext({ [name]: '' }).status).toBe('invalid');
    const partial: Record<string, string> = { ...environment };
    delete partial[name];
    expect(readApplicationRuntimeContext(partial).status).toBe('invalid');
  }
  expect(
    readApplicationRuntimeContext({ ...environment, DEVKIT_RELEASE_ROOT: 'relative' })
      .status,
  ).toBe('invalid');
  expect(
    readApplicationRuntimeContext({ ...environment, DEVKIT_RELEASE_SHA: 'bad' }).status,
  ).toBe('invalid');
});
