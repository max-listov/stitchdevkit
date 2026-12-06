import path from 'node:path';
import type { ReleaseProcessBinding } from './process-binding.ts';

/** A binding names an immutable release directly under the releases root, by its own SHA. */
export function assertBindingRoot(
  releasesRoot: string,
  subject: { readonly kind: 'Process' | 'Reusable output'; readonly name: string },
  binding: Pick<ReleaseProcessBinding, 'sha' | 'releaseRoot'>,
): void {
  if (
    path.dirname(binding.releaseRoot) !== releasesRoot ||
    path.basename(binding.releaseRoot) !== binding.sha
  ) {
    throw new Error(
      `${subject.kind} binding escapes immutable releases: ${subject.name}`,
    );
  }
}
