import { z } from 'zod';

export const AppTreeSnapshotSchema = z.strictObject({
  schema: z.literal('app-tree/v1'),
  files: z.record(z.string(), z.string().nullable()),
  globs: z.record(z.string(), z.array(z.string())),
  shippingPaths: z.array(z.string()).optional(),
});
/** The answers an expansion got from its tree, which the release runner built from it carries. */
export type AppTreeSnapshot = z.infer<typeof AppTreeSnapshotSchema>;
