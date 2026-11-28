import path from 'node:path';
import { z } from 'zod';

export const RelativePathSchema = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value) && !value.split('/').includes('..'), {
    error: 'path must stay inside its configured root',
  });

export function getRootDirectory(relativePath: string): string {
  const [root] = relativePath.split('/');
  if (!root) throw new Error(`Relative path has no root directory: ${relativePath}`);
  return root;
}
