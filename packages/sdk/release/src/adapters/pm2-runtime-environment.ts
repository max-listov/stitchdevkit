import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';

/**
 * The environment one PM2 application starts with, in layers whose order is the contract:
 *
 * 1. the private runtime file as the operation read it;
 * 2. the generation's own bindings over it, so an issued database or port replaces the file's;
 * 3. the activation's capture context, when the activation carries one.
 *
 * The private file cannot set the engine-reserved capture name (`readPrivateRuntimeEnvironment`
 * refuses it), so the third layer never hides a value from the first, and a process restored
 * without an activation carries no capture context at all.
 */
export function pm2ProcessEnvironment(input: {
  privateEnvironment: PrivateRuntimeEnvironment;
  generationEnvironment: Readonly<Record<string, string>>;
  activationEnvironment?: Readonly<Record<string, string>> | undefined;
}): Record<string, string> {
  const capture = input.activationEnvironment?.[APPLICATION_ACTIVATION_CONTEXT_ENV];
  return {
    ...input.privateEnvironment,
    ...input.generationEnvironment,
    ...(capture === undefined ? {} : { [APPLICATION_ACTIVATION_CONTEXT_ENV]: capture }),
  };
}
