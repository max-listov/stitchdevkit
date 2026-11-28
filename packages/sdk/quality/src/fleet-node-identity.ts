/**
 * The shape of a private fleet-style node identity (an upper-case host name with an environment suffix, `<host>-dev` or `<host>-prod-2` written in capitals), the one form both
 * the outbox check and the publication privacy gate look for. A technical role written the same
 * way (`API-SERVER`, `DB-HOST`) names a part of a system, not a machine, and is passed over.
 */
export const FLEET_NODE_IDENTITY_SOURCE =
  '\\b(?!(?:API|MCP|HTTPS?|WEB|DNS|SMTP|IMAP|SSH|S?FTP|DB|SQL|G?RPC|WS|LSP|LDAP|PROXY|APP|MAIL|MEDIA|FILE|DEV)-(?:HOST|SERVER)\\b)[A-Z][A-Z0-9]+-(?:DEV|PROD|PRODUCTION|STAGING|HOST|SERVER|NODE)(?:-[A-Z0-9]+)*\\b';
