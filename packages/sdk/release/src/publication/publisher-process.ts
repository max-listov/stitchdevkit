import { observeProcessInstance } from 'stitchkit/process';
import {
  type PublicationPublisher,
  PublicationPublisherSchema,
} from './publisher-contract.ts';

/**
 * How the conductor names itself to the `publication-observe` it starts. An environment variable
 * and not an option: the installed command may be older than the conductor that calls it, and an
 * older command refuses an option it does not know, while a variable it does not read is nothing.
 */
const PUBLICATION_PUBLISHER_ENVIRONMENT = 'DEVKIT_PUBLICATION_PUBLISHER';

/** The environment addition that names this process; empty when the platform cannot say who it is. */
export async function publisherEnvironment(): Promise<Record<string, string>> {
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed') return {};
  const publisher: PublicationPublisher = {
    pid: process.pid,
    process: observed.instance,
  };
  return { [PUBLICATION_PUBLISHER_ENVIRONMENT]: JSON.stringify(publisher) };
}

export function publisherFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): PublicationPublisher | undefined {
  const raw = environment[PUBLICATION_PUBLISHER_ENVIRONMENT];
  if (raw === undefined || raw === '') return undefined;
  try {
    return PublicationPublisherSchema.parse(JSON.parse(raw));
  } catch {
    // tolerates: a malformed name of the publisher leaves the run without one; the transition is still recorded.
    return undefined;
  }
}
