import type { HostAppRow } from '../contract.ts';
import type { HostAppsPm2Observation } from './observation.ts';
import { pm2ObservationFailure } from './observation-failure.ts';

type Binding = NonNullable<HostAppRow['binding']>;

/** Only measured metadata can contradict the declared binding. */
export function projectHostAppsPm2Binding(input: {
  observed: HostAppsPm2Observation;
  declaredBinding: Binding | null;
}): {
  observed: HostAppsPm2Observation;
  binding: Binding | null;
  state: HostAppRow['state'];
  incident: string;
} {
  const { observed, declaredBinding } = input;
  const binding = (status: Binding['status']) =>
    declaredBinding ? { ...declaredBinding, status } : null;
  if (observed.status === 'unavailable')
    return {
      observed,
      binding: binding('unknown'),
      state: 'observer-unknown',
      incident: 'adapter-unavailable',
    };
  if (observed.status === 'missing')
    return {
      observed,
      binding: binding('missing'),
      state: 'missing',
      incident: 'pm2',
    };
  if (observed.status === 'stopped')
    return {
      observed,
      binding: binding('unknown'),
      state: 'failed',
      incident: 'pm2',
    };
  if (
    declaredBinding &&
    ((observed.releaseSha != null &&
      observed.releaseSha !== declaredBinding.releaseSha) ||
      (observed.releaseRoot != null &&
        observed.releaseRoot !== declaredBinding.releaseRoot))
  )
    return {
      observed,
      binding: binding('drift'),
      state: 'degraded',
      incident: 'process-binding-drift',
    };
  const missingMetadata: ('releaseSha' | 'releaseRoot')[] = [];
  if (observed.releaseSha == null) missingMetadata.push('releaseSha');
  if (observed.releaseRoot == null) missingMetadata.push('releaseRoot');
  if (declaredBinding && (missingMetadata.length > 0 || observed.failure))
    return {
      observed: {
        ...observed,
        failure:
          observed.failure ??
          pm2ObservationFailure({ reason: 'metadata-missing', missingMetadata }),
      },
      binding: binding('unknown'),
      state: 'observer-unknown',
      incident: 'process-binding-unproven',
    };
  return {
    observed,
    binding: binding('verified'),
    state: 'running',
    incident: 'pm2',
  };
}
