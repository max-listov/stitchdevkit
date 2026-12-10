import { z } from 'zod';

/**
 * The parts of a unit's default sandbox an application may give up, each by name. What the
 * profile holds without exception (no new privileges, a private `/tmp`, a read-only system, no
 * set-uid files, no realtime scheduling, one personality, the host name) is not on this list.
 */
export const SystemdIsolationSettingSchema = z.enum([
  /** `ProtectHome=read-only`: home directories are readable and never writable. */
  'home',
  /** `PrivateDevices=true`: only the pseudo devices (`null`, `zero`, `random`, …). */
  'devices',
  /** Kernel tunables, modules, logs, control groups and the clock are not the unit's to change. */
  'kernel',
  /** `RestrictNamespaces=true`: no new user, network or mount namespace. */
  'namespaces',
  /** `SystemCallFilter=@system-service` on the native architecture; a refused call answers EPERM. */
  'system-calls',
  /** `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK`. */
  'address-families',
  /** `CapabilityBoundingSet=` empty: no capability, even for a unit that runs as root. */
  'capabilities',
  /** `ProtectProc=invisible`: the processes of other users are not visible. */
  'processes',
]);
export type SystemdIsolationSetting = z.infer<typeof SystemdIsolationSettingSchema>;

/**
 * Where an application weakens its unit's sandbox: each relaxed setting with the reason it needs
 * to be, so the weakening is a word in the declaration a reviewer reads and `doctor` repeats.
 */
export const SystemdIsolationSchema = z
  .strictObject({
    relax: z
      .array(
        z.strictObject({
          setting: SystemdIsolationSettingSchema,
          reason: z
            .string()
            .trim()
            .min(1, 'a relaxed isolation setting says why')
            .max(256)
            .refine((value) => !/[\0\r\n]/.test(value), 'the reason is one line'),
        }),
      )
      .max(8),
  })
  .refine(
    (isolation) =>
      new Set(isolation.relax.map((entry) => entry.setting)).size ===
      isolation.relax.length,
    'each isolation setting is relaxed once',
  );
export type SystemdIsolation = z.infer<typeof SystemdIsolationSchema>;
