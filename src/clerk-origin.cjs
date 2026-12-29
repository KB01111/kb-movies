// Clerk's native Electron client authenticates with an Authorization header, while
// Chromium automatically adds the renderer's Origin header. Clerk rejects requests
// that carry both unless the custom-scheme origin is allowlisted in the instance
// settings. Treat the renderer as a native client instead: remove Origin on Clerk
// FAPI requests from the app origin and supply the CORS response headers the
// sandboxed renderer needs.
function allowClerkOrigin(targetSession, fapiHost, origin) {
  if (!fapiHost) return;
  const filter = { urls: [`https://${fapiHost}/*`] };
  const tracked = new Map();
  const webRequest = targetSession.webRequest;
  webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const headers = { ...details.requestHeaders };
    let matchedOrigin = false;
    let requestedHeaders = '';
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'origin') {
        if (String(headers[key]) === origin) {
          delete headers[key];
          matchedOrigin = true;
        }
      } else if (lower === 'access-control-request-headers') {
        requestedHeaders = String(headers[key]);
      }
    }
    if (matchedOrigin) tracked.set(details.id, requestedHeaders);
    else tracked.delete(details.id);
    callback({ requestHeaders: headers });
  });
  webRequest.onErrorOccurred(({ id }) => {
    tracked.delete(id);
  });
  webRequest.onCompleted(({ id }) => {
    tracked.delete(id);
  });
  webRequest.onHeadersReceived(filter, (details, callback) => {
    if (!tracked.has(details.id)) return callback({});
    const headers = {};
    for (const [key, value] of Object.entries(details.responseHeaders || {})) {
      headers[key] = Array.isArray(value) ? [...value] : [String(value)];
    }
    const put = (name, value) => {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
      }
      headers[name] = [String(value)];
    };
    const merge = (name, value) => {
      const existingKey = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
      const values = existingKey
        ? headers[existingKey].flatMap(item => String(item).split(',')).map(item => item.trim()).filter(Boolean)
        : [];
      if (!values.some(item => item.toLowerCase() === value.toLowerCase())) values.push(value);
      put(name, values.join(', '));
    };
    put('Access-Control-Allow-Origin', origin);
    put('Access-Control-Allow-Credentials', 'true');
    put('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    const requested = tracked.get(details.id);
    if (requested) {
      put('Access-Control-Allow-Headers', requested);
    } else {
      merge('Access-Control-Allow-Headers', 'authorization');
      merge('Access-Control-Allow-Headers', 'content-type');
      merge('Access-Control-Allow-Headers', 'clerk-db-jwt');
    }
    merge('Access-Control-Expose-Headers', 'Authorization');
    merge('Access-Control-Expose-Headers', 'Clerk-Db-Jwt');
    callback({ responseHeaders: headers });
  });
}

module.exports = { allowClerkOrigin };
