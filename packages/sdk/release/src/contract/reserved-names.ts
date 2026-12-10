/**
 * The scope of the node's own reservations for the traffic switch's standby ports
 * (`deployment/standby-reservation.ts`). A role is never declared under it, so a reservation key in
 * it can only be a standby port.
 */
export const TRAFFIC_SWITCH_STANDBY_SCOPE = 'devkit-standby';

/**
 * Whether `name` collides with a name DevKit or StitchWire keeps for itself: its own units and
 * slices, its build scratch, and the scope of the standby ports the traffic switch reserves.
 *
 * The one list. A unit, a slice, a stand, a target or a port scope a project declares under one of
 * these names is refused, because the node would read it as its own.
 */
export function isReservedInfrastructureName(name: string): boolean {
  return (
    name === 'stitchdevkit' ||
    name === 'stitchdevkit.service' ||
    name.startsWith('stitchdevkit-') ||
    name.startsWith('stitchdevkit.') ||
    name.startsWith('stitchdevkit_') ||
    name.startsWith('stitchwire') ||
    name.startsWith('devkitbuild') ||
    name === TRAFFIC_SWITCH_STANDBY_SCOPE ||
    name.startsWith(`${TRAFFIC_SWITCH_STANDBY_SCOPE}-`)
  );
}

/** The suffix of a role's standby systemd unit: `api.service` stands beside as `api-standby.service`. */
export const STANDBY_UNIT_SUFFIX = '-standby.service';

/** The suffix of the name a role's standby binding environment is written under: `api.standby`. */
export const STANDBY_BINDING_SUFFIX = '.standby';

/**
 * Whether a unit or a process name a project declares is in the namespace of the standby instances
 * the traffic switch derives from its roles (`supervisor/systemd-standby-names.ts`).
 *
 * A standby name is a declared name with the suffix appended, so a declared name that already ends
 * with it is the standby of another role: `api-standby.service` declared beside `api.service` would
 * be overwritten by the standby of `api` at the first release through the switch. Refusing the
 * suffix keeps the two namespaces apart whatever the roles are called.
 */
export function isReservedStandbyName(name: string): boolean {
  return name.endsWith(STANDBY_UNIT_SUFFIX) || name.endsWith(STANDBY_BINDING_SUFFIX);
}
