export const CONSUMER_UPDATE_AUTHORITY_SERVICE = 'stitchdevkit.consumer-update-authority';
export const CONSUMER_UPDATE_AUTHORITY_REVISION = '1';
export const CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH = '/v1/consumer-update-authority';
export const CONSUMER_UPDATE_AUTHORITY_SOCKET =
  '/run/stitchdevkit/consumer-update-authority.sock';
export const CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT =
  'DEVKIT_CONSUMER_UPDATE_AUTHORITY_SOCKET';
export const CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES = 4096;
export const CONSUMER_UPDATE_AUTHORITY_MAX_RESPONSE_BYTES = 262_144;
export const CONSUMER_UPDATE_AUTHORITY_MAX_INGRESS_BYTES = 8192;
// The declared Wire service contract bounds unary operations to thirty seconds.
export const CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS = 30_000;
export const CONSUMER_UPDATE_AUTHORITY_MAX_INFLIGHT = 2;
