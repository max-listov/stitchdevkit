import { z } from 'zod';

/** Pure absolute-path check without importing `node:path`. */
export function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

/** An absolute filesystem path; the message names what the path is for when the caller says so. */
export function absolutePath(message = 'path must be absolute') {
  return z.string().refine(isAbsolutePath, { error: message });
}

export const AbsolutePathSchema = absolutePath();
