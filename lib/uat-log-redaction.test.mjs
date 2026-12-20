import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLineRedactor, redactUatLine } from './uat-log-redaction.mjs';
test('masks development auth URLs without printing token fragments', () => {
  const output = [];
  const guard = createLineRedactor(s => output.push(s));
  guard.push('Clerk failed at https://localhost:3100/?__clerk_db_');
  guard.push('jwt=example-sensitive-token\n');
  guard.push('ordinary failure: HTTP 401\n');
  guard.flush();
  assert.equal(output.join(''), '[UAT output redacted: authentication credential or URL]\nordinary failure: HTTP 401\n');
});
test('masks bearer and encoded auth URL parameters', () => {
  assert.match(redactUatLine('Authorization: Bearer sample'), /redacted/);
  assert.match(redactUatLine('/?__clerk_db_jwt%3Dsample'), /redacted/);
  assert.equal(redactUatLine('132 tests passed'), '132 tests passed');
});

test('masks cookie, basic authentication, API key and connection URL log lines', () => {
  for (const fixture of [
    'Set-Cookie: __session=synthetic-cookie; HttpOnly',
    'Cookie: __session=synthetic-cookie',
    'Authorization: Basic synthetic-auth-header',
    'Proxy-Authorization: Bearer synthetic-auth-header',
    'X-Api-Key: synthetic-api-key',
    'DATABASE_URL=postgresql://synthetic-user:synthetic-password@db.example.test/private',
    'DIRECT_URL=synthetic-connection-string',
    'debug: postgres://synthetic-user:synthetic-password@db.example.test/private',
    'UAT_CLERK_SECRET_KEY=synthetic-key',
    'RESEND_API_KEY=synthetic-key',
    'invalid test key sk_live_synthetic-key',
    'https://localhost/?refresh_token=synthetic-token',
    'https://localhost/?token%3Dsynthetic-token',
  ]) {
    assert.equal(redactUatLine(fixture), '[UAT output redacted: authentication credential or URL]', fixture);
  }
});
test('keeps ordinary diagnostics and job totals visible', () => {
  for (const line of ['HTTP 401', '5 tests passed', 'Error: database connection timeout', 'npm test: 128 passed', 'compilation failed: TypeScript']) {
    assert.equal(redactUatLine(line), line);
  }
});
test('buffers split secret-bearing cookie and connection lines without leaking fragments', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const chunk of ['trace Set-Coo', 'kie: __sess', 'ion=synthetic-123', '\n', 'database=', 'postgresql://', 'synthetic:synthetic@db.example.test/test', '\n', 'ordinary status: 403', '\n']) guard.push(chunk);
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\n[UAT output redacted: authentication credential or URL]\nordinary status: 403\n');
});
test('redacts unfinished secret-bearing final line on flush', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  guard.push('Cookie: __session=synthetic-tail');
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]');
});

test('redacts quoted structured authentication headers', () => {
  for (const fixture of [
    '{"authorization":"Bearer synthetic-only"}',
    "{ 'Set-Cookie': 'synthetic-only' }",
    '{"x-api-key":"synthetic-only"}',
  ]) assert.match(redactUatLine(fixture), /redacted/);
});
test('redacts structured secret fields and bare session assignments', () => {
  for (const fixture of [
    '{"CLERK_SECRET_KEY":"synthetic-only"}',
    '{"access_token":"synthetic-only"}',
    '__session=synthetic-only',
    "{ 'refresh_token': 'synthetic-only' }",
  ]) assert.match(redactUatLine(fixture), /redacted/);
});
test('redacts encoded connection URLs and encoded query separators', () => {
  for (const fixture of [
    'postgresql%3A%2F%2Fsynthetic-only',
    'https%3A%2F%2Fexample.test%3Ftoken%3Dsynthetic-only',
  ]) assert.match(redactUatLine(fixture), /redacted/);
});
test('redacts compact JWT-shaped synthetic strings without a header', () => {
  assert.match(redactUatLine('trace eyJsynthetic.synthetic.synthetic'), /redacted/);
});
test('buffers split structured fields and redacts an unfinished line', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const part of ['{"auth', 'orization":"Bearer synthetic-only"}', '\n', '{"access_', 'token":"synthetic-only"}']) guard.push(Buffer.from(part));
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\n[UAT output redacted: authentication credential or URL]');
});
test('keeps unrelated JSON and ordinary dotted versions visible', () => {
  for (const line of ['{"status":401,"message":"request failed"}', 'token count: 7', 'version 1.2.3']) assert.equal(redactUatLine(line), line);
});

test('redacts credential values printed on the next line after a header', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  guard.push('Authorization:\n  Bearer synthetic-continuation\nHTTP 401\n');
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\n[UAT output redacted: authentication credential or URL]\nHTTP 401\n');
});
test('redacts a deferred structured secret even across blank lines and chunks', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const part of ['{\n  "access_', 'token":\r\n', ' \r\n', '  "synthetic-', 'continuation",\n  "status": 401\n}\n']) guard.push(Buffer.from(part));
  guard.flush();
  assert.equal(out.join(''), '{\n[UAT output redacted: authentication credential or URL]\n \r\n[UAT output redacted: authentication credential or URL]\n  "status": 401\n}\n');
});
test('redacts deferred environment assignment on final flush', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  guard.push('DIRECT_URL=\nsynthetic-continuation');
  guard.flush();
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\n[UAT output redacted: authentication credential or URL]');
});
test('re-arms deferred value guard for consecutive sensitive field markers', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  guard.push('Cookie:\nX-Api-Key:\nsynthetic-continuation\nHTTP 403\n');
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\n[UAT output redacted: authentication credential or URL]\n[UAT output redacted: authentication credential or URL]\nHTTP 403\n');
});
test('does not arm deferred guard on inline credentials or ordinary field labels', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  guard.push('Authorization: Bearer synthetic-inline\nHTTP 401\nstatus:\n403\n');
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\nHTTP 401\nstatus:\n403\n');
});
test('clears pending credential state after terminal flush', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  guard.push('Authorization:\n');
  guard.flush();
  guard.push('HTTP 401\n');
  guard.flush();
  assert.equal(out.join(''), '[UAT output redacted: authentication credential or URL]\nHTTP 401\n');
});

const mask = '[UAT output redacted: authentication credential or URL]';
for (const key of ['UAT_TEST_INBOX_URL', 'UAT_TEST_INBOX_TOKEN', 'UAT_MFA_PASSWORD', 'UAT_TOTP_SECRET', 'UAT_EMAIL_ADDRESS', 'UAT_MFA_EMAIL']) {
  test(`redacts named fixture field ${key} in assignments and structured logs`, () => {
    for (const line of [`${key}=dummy-fixture-value`, `{"${key}":"dummy-fixture-value"}`, `${key.toLowerCase()}: dummy-fixture-value`]) {
      assert.equal(redactUatLine(line), mask);
    }
  });
}
test('masks deferred fixture fields across chunks without suppressing later diagnostics', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const part of ['UAT_MFA_', 'PASSWORD:\n', '\n', 'dummy-fixture-value\n', 'HTTP 403\n']) guard.push(Buffer.from(part));
  guard.flush();
  assert.equal(out.join(''), `${mask}\n\n${mask}\nHTTP 403\n`);
});
test('preserves fixture state flags and ordinary diagnostics', () => {
  for (const line of ['UAT_REAL_AUTH_ENABLED=false', 'UAT_AUTH_FIXTURE_CONFIRMED=false', 'HTTP 403', 'fixture check completed']) assert.equal(redactUatLine(line), line);
});

test('redacts credential header assignments including quoted and mixed-case names', () => {
  for (const line of ['Authorization=Bearer dummy-value', 'proxy-authorization = Basic dummy-value', 'Cookie=dummy-cookie', 'Set-Cookie=dummy-cookie', 'X-Api-Key=dummy-value', 'x-auth-token=dummy-value', '"AUTHORIZATION" = "dummy-value"']) {
    assert.equal(redactUatLine(line), mask);
  }
});
test('redacts deferred header assignment across chunks and blank lines', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const part of ['X-Api-', 'Key=\n', '\r\n', 'dummy-', 'value\nHTTP 403\n']) guard.push(Buffer.from(part));
  guard.flush();
  assert.equal(out.join(''), `${mask}\n\r\n${mask}\nHTTP 403\n`);
});
test('preserves unrelated assignment diagnostics', () => {
  for (const line of ['status=403', 'token count=7', 'UAT_REAL_AUTH_ENABLED=false', 'authorization check completed']) assert.equal(redactUatLine(line), line);
});

for (const [name, line] of [['assignment', 'UAT_DATABASE_URL=dummy-invalid-value'], ['quoted', '{"UAT_DATABASE_URL":"dummy-invalid-value"}'], ['case', 'uat_database_url: dummy-invalid-value']]) {
  test(`masks workflow database alias ${name}`, () => assert.equal(redactUatLine(line), mask));
}
test('masks deferred database alias and dummy value across chunks', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const chunk of ['UAT_DATA', 'BASE_URL=\r\n', '\r\n', 'dummy-', 'invalid-value\n', 'HTTP 403\n']) guard.push(Buffer.from(chunk));
  guard.flush();
  assert.equal(out.join(''), `${mask}\n\r\n${mask}\nHTTP 403\n`);
});
test('masks existing database names and intact connection strings', () => {
  for (const line of ['DATABASE_URL=dummy', 'DIRECT_URL=dummy', 'postgresql://dummy:dummy@db.example.test/test']) assert.equal(redactUatLine(line), mask);
});
test('preserves ordinary diagnostics and unrelated fixture flags', () => {
  for (const line of ['UAT_REAL_AUTH_ENABLED=false', 'UAT_DATABASE_URL_CHECK=passed', 'HTTP 403', 'database connection failed']) assert.equal(redactUatLine(line), line);
});

test('masks colour-formatted authentication fields without exposing dummy values', () => {
  for (const line of ['\x1b[31mAuthorization\x1b[0m: dummy-value', 'X-\x1b[1mApi\x1b[0m-Key=dummy-value', '\x1b[33mUAT_DATABASE_URL\x1b[0m=dummy-value']) assert.equal(redactUatLine(line), mask);
});
test('masks a formatted deferred value across stream chunks and colour-only blank lines', () => {
  const out = [];
  const guard = createLineRedactor(s => out.push(s));
  for (const part of ['\x1b[3', '1mAuthorization:\x1b[0m\n', '\x1b[0m\n', 'dummy-', 'value\nHTTP 403\n']) guard.push(Buffer.from(part));
  guard.flush();
  assert.equal(out.join(''), `${mask}\n\x1b[0m\n${mask}\nHTTP 403\n`);
});
test('preserves ordinary coloured diagnostics byte for byte', () => {
  const line = '\x1b[32mHTTP 200\x1b[0m';
  assert.equal(redactUatLine(line), line);
});
test('still checks raw terminal hyperlink content before normalizing formatting', () => {
  assert.equal(redactUatLine('\x1b]8;;https://example.test/?token=dummy-value\x07link\x1b]8;;\x07'), mask);
});
