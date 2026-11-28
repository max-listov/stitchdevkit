import { z } from 'zod';

export const JsonObjectSchema = z.record(z.string(), z.unknown());
