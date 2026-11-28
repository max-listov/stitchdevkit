import path from 'node:path';
import { z } from 'zod';

/** An absolute filesystem path; the message names what the path is for when the caller says so. */
export function absolutePath(message = 'path must be absolute') {
  return z.string().refine(path.isAbsolute, { error: message });
}

export const AbsolutePathSchema = absolutePath();
