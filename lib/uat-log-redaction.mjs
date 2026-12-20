import { stripVTControlCharacters } from 'node:util';

// CI output guard: never print credential-bearing UAT log lines.
// Keep complete lines buffered across stream chunks to prevent partial-token leaks.
// Include HTTP auth/cookie headers and connection URLs, not only Clerk development JWTs.
// Match both plain-text diagnostics and quoted structured log fields.
const sensitive = /(?:__clerk_db_jwt|(?:[?&]|%3f|%26)(?:__session|__clerk_ticket|ticket|token|access_token|refresh_token|session_token)(?:=|%3d)|\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)["']?\s*[:=]|\b(?:DATABASE_URL|UAT_DATABASE_URL|DIRECT_URL|CLERK_SECRET_KEY|UAT_CLERK_SECRET_KEY|UAT_TEST_INBOX_URL|UAT_TEST_INBOX_TOKEN|UAT_MFA_PASSWORD|UAT_TOTP_SECRET|UAT_EMAIL_ADDRESS|UAT_MFA_EMAIL|RESEND_API_KEY|__session|__clerk_ticket|access_token|refresh_token|session_token)["']?\s*[:=]|postgres(?:ql)?(?::|%3a)(?:\/|%2f){2}|\b(?:sk_(?:test|live)_|rk_live_)|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b)/i;
export function redactUatLine(line) {
  return (sensitive.test(line) || sensitive.test(stripVTControlCharacters(line))) ? '[UAT output redacted: authentication credential or URL]' : line;
}
export function createLineRedactor(write) {
  let pending = '';
  let awaitingValue = false;
  function redactBufferedLine(line) {
    const masked = redactUatLine(line);
    // A sensitive field may be formatted with its scalar value on a later line.
    // Retain the guard across blank lines and consume the next nonblank line.
    const visible = stripVTControlCharacters(line);
    if (!visible.trim()) return masked;
    const redactContinuation = awaitingValue;
    awaitingValue = (sensitive.test(line) || sensitive.test(visible)) && /[:=]\s*$/.test(visible);
    return redactContinuation ? '[UAT output redacted: authentication credential or URL]' : masked;
  }
  return {
    push(chunk) {
      pending += chunk.toString('utf8');
      let index;
      while ((index = pending.indexOf('\n')) !== -1) {
        write(redactBufferedLine(pending.slice(0, index)) + '\n');
        pending = pending.slice(index + 1);
      }
    },
    flush() {
      if (pending) write(redactBufferedLine(pending));
      pending = '';
      awaitingValue = false;
    },
  };
}
