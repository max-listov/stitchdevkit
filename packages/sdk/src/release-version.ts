import { z } from 'zod';

/** A release version as the package states it: three SemVer numeric identifiers without leading zeros, no pre-release and no build part. */
export const RELEASE_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export const ReleaseVersionSchema = z.string().regex(RELEASE_VERSION_PATTERN);
