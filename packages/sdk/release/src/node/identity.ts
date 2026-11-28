import { z } from 'zod';

export const ReleaseNodeIdSchema = z.string().regex(/^[a-z0-9-]+$/);
