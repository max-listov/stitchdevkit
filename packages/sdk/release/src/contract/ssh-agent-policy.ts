import { z } from 'zod';

/** Whether an ssh agent may authenticate DevKit to the release host (`transports/target-ssh.ts`). */
export const SshAgentPolicySchema = z.enum(['none', 'allowed']);
