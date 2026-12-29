import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { allowClerkOrigin } = require('../src/clerk-origin.cjs');

const FAPI = 'example.clerk.accounts.dev';
const ORIGIN = 'kb-app://library';

function createSession() {
  const handlers = {};
  return {
    handlers,
    webRequest: {
      onBeforeSendHeaders(filter, listener) { handlers.filter = filter; handlers.beforeSend = listener; },
      onErrorOccurred(filter, listener) {
        if (!listener) { listener = filter; filter = undefined; }
        handlers.errorFilter = filter;
        handlers.error = listener;
      },
      onCompleted(filter, listener) {
        if (!listener) { listener = filter; filter = undefined; }
        handlers.completedFilter = filter;
        handlers.completed = listener;
      },
      onHeadersReceived(filter, listener) { handlers.headersFilter = filter; handlers.headers = listener; },
    },
    before(id, requestHeaders) {
      let result;
      handlers.beforeSend({ id, requestHeaders }, value => { result = value; });
      return result.requestHeaders;
    },
    headers(id, responseHeaders) {
      let result;
      handlers.headers({ id, responseHeaders }, value => { result = value; });
      return result;
    },
    error(id) { handlers.error({ id }); },
    completed(id) { handlers.completed({ id }); },
  };
}

function header(headers, name) {
  const key = Object.keys(headers || {}).find(item => item.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

test('allowClerkOrigin does nothing when no frontend API host is configured', () => {
  const session = createSession();
  allowClerkOrigin(session, '', ORIGIN);
  assert.deepEqual(session.handlers, {});
});

test('allowClerkOrigin strips the renderer Origin and adds CORS headers only for renderer requests', () => {
  const session = createSession();
  allowClerkOrigin(session, FAPI, ORIGIN);
  assert.deepEqual(session.handlers.filter, { urls: [`https://${FAPI}/*`] });
  assert.equal(session.handlers.errorFilter, undefined);
  assert.equal(session.handlers.completedFilter, undefined);

  const sent = session.before(1, {
    Origin: ORIGIN,
    Authorization: 'Bearer token',
    'content-type': 'application/json',
  });
  assert.equal(header(sent, 'origin'), undefined);
  assert.equal(header(sent, 'authorization'), 'Bearer token');

  const received = session.headers(1, { 'Content-Type': ['application/json'] });
  assert.equal(header(received.responseHeaders, 'access-control-allow-origin')[0], ORIGIN);
  assert.equal(header(received.responseHeaders, 'access-control-allow-credentials')[0], 'true');
  assert.match(header(received.responseHeaders, 'access-control-allow-methods')[0], /OPTIONS/);
  assert.equal(header(received.responseHeaders, 'access-control-allow-headers')[0], 'authorization, content-type, clerk-db-jwt');
  assert.equal(header(received.responseHeaders, 'access-control-expose-headers')[0], 'Authorization, Clerk-Db-Jwt');
  assert.deepEqual(header(received.responseHeaders, 'content-type'), ['application/json']);

  session.completed(1);
  const after = session.headers(1, { 'Content-Type': ['application/json'] });
  assert.equal(after.responseHeaders, undefined);
});

test('allowClerkOrigin echoes preflight requested headers and cleans up on failure', () => {
  const session = createSession();
  allowClerkOrigin(session, FAPI, ORIGIN);

  session.before(2, {
    Origin: ORIGIN,
    'Access-Control-Request-Headers': 'authorization, x-clerk-client',
  });
  const preflight = session.headers(2, {});
  assert.equal(header(preflight.responseHeaders, 'access-control-allow-headers')[0], 'authorization, x-clerk-client');

  session.before(3, { Origin: ORIGIN });
  session.error(3);
  assert.equal(session.headers(3, {}).responseHeaders, undefined);
});

test('allowClerkOrigin leaves requests from other origins untouched', () => {
  const session = createSession();
  allowClerkOrigin(session, FAPI, ORIGIN);

  const sent = session.before(4, {
    Origin: 'https://challenges.cloudflare.com',
    'Access-Control-Request-Headers': 'authorization',
  });
  assert.equal(header(sent, 'origin'), 'https://challenges.cloudflare.com');
  assert.equal(header(sent, 'access-control-request-headers'), 'authorization');

  const received = session.headers(4, { 'Content-Type': ['text/html'] });
  assert.equal(received.responseHeaders, undefined);
  session.completed(4);
});

test('allowClerkOrigin stops tracking a request whose redirect hop changes Origin', () => {
  const session = createSession();
  allowClerkOrigin(session, FAPI, ORIGIN);

  session.before(5, { Origin: ORIGIN });
  assert.notEqual(session.headers(5, {}).responseHeaders, undefined);

  session.before(5, { Origin: 'https://other.example' });
  assert.equal(session.headers(5, {}).responseHeaders, undefined);

  session.before(5, { Origin: ORIGIN });
  assert.notEqual(session.headers(5, {}).responseHeaders, undefined);
  session.completed(5);
});

test('allowClerkOrigin merges and deduplicates existing CORS response headers', () => {
  const session = createSession();
  allowClerkOrigin(session, FAPI, ORIGIN);

  session.before(6, { Origin: ORIGIN });
  const received = session.headers(6, {
    'Access-Control-Allow-Headers': ['Content-Type, X-Existing'],
    'Access-Control-Expose-Headers': ['Clerk-Db-Jwt, X-Custom'],
  });
  assert.equal(
    header(received.responseHeaders, 'access-control-allow-headers')[0],
    'Content-Type, X-Existing, authorization, clerk-db-jwt',
  );
  assert.equal(
    header(received.responseHeaders, 'access-control-expose-headers')[0],
    'Clerk-Db-Jwt, X-Custom, Authorization',
  );
  session.completed(6);
});
