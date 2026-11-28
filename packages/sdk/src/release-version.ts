import { z } from 'zod';

/** A release version as the package states it: three numbers, no pre-release and no build part. */
export const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

export const ReleaseVersionSchema = z.string().regex(RELEASE_VERSION_PATTERN);
