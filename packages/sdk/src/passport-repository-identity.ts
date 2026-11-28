import { z } from 'zod';

/** Portable passport identity shared by document validation and installed node readers.
 * Extra identity fields belong to the full passport; this projection strips them.
 * Membership does not name a deployment or grant permission to control a runtime.
 */
export const PassportRepositoryIdentitySchema = z
  .object({
    repositoryId: z.string().min(1).max(200),
    project: z
      .string()
      .min(1)
      .max(200)
      .refine((value) => !value.includes('/'), {
        error:
          'is a product key and carries no slash: a value shaped like owner/name is a repository key, and the product a repository belongs to is not one',
      })
      .optional(),
    productName: z.string().min(1).max(200).optional(),
    supersededBy: z.string().min(1).max(200).optional(),
  })
  .superRefine((identity, context) => {
    if (identity.project === identity.repositoryId)
      context.addIssue({
        code: 'custom',
        path: ['project'],
        message:
          'is this repository; omit it because membership is written only when the product differs from the repository key',
      });
    if (identity.productName !== undefined && identity.productName === identity.project)
      context.addIssue({
        code: 'custom',
        path: ['productName'],
        message:
          'repeats identity.project; a display name is written only when it differs from the key',
      });
    if (identity.productName !== undefined && identity.project === undefined)
      context.addIssue({
        code: 'custom',
        path: ['productName'],
        message:
          'names a product this repository does not declare membership of; add identity.project or drop the name',
      });
    if (identity.supersededBy === identity.repositoryId)
      context.addIssue({
        code: 'custom',
        path: ['supersededBy'],
        message: 'names this repository, which would say it replaced itself',
      });
  });
