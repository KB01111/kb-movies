const https = require('node:https');
const { lookup } = require('node:dns/promises');
const { pipeline } = require('node:stream/promises');
const { createBrotliDecompress, createGunzip, createInflate } = require('node:zlib');
const { publicHttpsUrl, isPrivateIp, parseHlsMaster } = require('./providers/http.mjs');

const agent = new https.Agent({ keepAlive: true, maxSockets: 8, maxTotalSockets: 48 });
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const PLAYLIST_MIME = 'application/vnd.apple.mpegurl';
const MEDIA_MIME = /^(?:video\/|audio\/|text\/(?:vtt|plain)(?:;|$)|application\/(?:ogg|octet-stream)(?:;|$))/i;
const SEGMENT_MIME = { aac: 'audio/aac', fmp4: 'video/mp4', m4a: 'audio/mp4', mpegts: 'video/mp2t', vtt: 'text/vtt' };
const PLAYLIST_TAGS = new Set([
  '#EXT-X-MEDIA', '#EXT-X-I-FRAME-STREAM-INF', '#EXT-X-IMAGE-STREAM-INF', '#EXT-X-RENDITION-REPORT',
]);

async function lookupPublic(host, options, callback) {
  try {
    const addresses = await lookup(host, { all: true, family: options.family || 0 });
    if (!addresses.length || addresses.some(({ address }) => isPrivateIp(address))) {
      callback(new Error('Media host does not resolve to public addresses'));
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  } catch (error) {
    callback(error);
  }
}

function requestMedia(url, { method = 'GET', headers, signal, blocked }, hops = 0) {
  const safe = publicHttpsUrl(url.href);
  if (!safe || blocked(url, headers)) throw new Error('Blocked media target');
  return new Promise((resolve, reject) => {
    const request = https.request(safe, {
      method, headers: { ...headers, 'accept-encoding': 'identity' }, signal, agent, lookup: lookupPublic,
    }, response => {
      const { statusCode, headers: responseHeaders } = response;
      if (statusCode >= 300 && statusCode < 400 && responseHeaders.location) {
        response.destroy();
        try {
          if (hops >= 3) throw new Error('Too many media redirects');
          resolve(requestMedia(new URL(responseHeaders.location, safe), { method, headers, signal, blocked }, hops + 1));
        } catch (error) { reject(error); }
      } else {
        resolve({ response, url: new URL(safe) });
      }
    });
    request.setTimeout(20_000, () => request.destroy(new Error('Media request timed out')));
    request.on('error', reject);
    request.end();
  });
}

function decodeStream(response) {
  const encoding = String(response?.headers?.['content-encoding'] || '').trim().toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(createGunzip());
  if (encoding === 'deflate') return response.pipe(createInflate());
  if (encoding === 'br') return response.pipe(createBrotliDecompress());
  return response;
}

async function readText(response, limit) {
  const stream = decodeStream(response);
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error('Media metadata too large');
      chunks.push(chunk);
    }
  } finally {
    if (stream !== response) stream.destroy();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readPlaylist(stream) {
  const text = (await readText(stream, MAX_PLAYLIST_BYTES)).trimStart();
  if (!/^#EXTM3U(?:\r?\n|$)/.test(text)) throw new Error('Invalid HLS playlist');
  return text;
}

function rewritePlaylist(text, parent, relayUrl, format) {
  const segments = /^#(?:EXTINF:|EXT-X-(?:TARGETDURATION|PART|MAP):)/m.test(text);
  const rewrite = (uri, kind, childFormat) => {
    const url = new URL(uri, parent);
    if (!publicHttpsUrl(url.href)) throw new Error('Playlist contains a non-public media URL');
    if (kind === 'segment') {
      const ext = /\.(aac|vtt|webvtt|mp4|m4s|m4v|cmfv|m4a|cmfa)$/i.exec(url.pathname)?.[1]?.toLowerCase();
      childFormat ??= ext === 'aac' ? 'aac'
        : ext === 'vtt' || ext === 'webvtt' ? 'vtt'
        : ext === 'm4a' || ext === 'cmfa' ? 'm4a'
        : ext ? 'fmp4' : 'mpegts';
    }
    return relayUrl(url, childFormat ? { kind, format: childFormat } : { kind });
  };
  return text.split(/\r?\n/).map(line => {
    const value = line.trim();
    if (!value) return line;
    if (!value.startsWith('#')) return rewrite(value, segments ? 'segment' : 'playlist', format);
    const tag = value.split(':', 1)[0];
    if (tag === '#EXT-X-MAP' && format !== 'vtt') format = 'fmp4';
    return line.replace(/([:,])URI="([^"]+)"/g, (_match, prefix, uri) => {
      let child;
      if (PLAYLIST_TAGS.has(tag)) {
        child = rewrite(uri, 'playlist', /(?:[:,])TYPE=SUBTITLES(?:,|$)/.test(value) ? 'vtt' : format);
      } else if (tag === '#EXT-X-MAP' || /#EXT-X-PRELOAD-HINT:TYPE=MAP,/.test(value)) {
        child = rewrite(uri, 'initialization', format || 'fmp4');
      } else if (tag === '#EXT-X-PART' || tag === '#EXT-X-PRELOAD-HINT') {
        child = rewrite(uri, 'segment', format);
      } else {
        child = rewrite(uri, 'file');
      }
      return `${prefix}URI="${child}"`;
    });
  }).join('\n');
}

function createMediaRelay(router, relay, blocked) {
  router.get('/hls-relay/:signature/:payload/:filename', async (req, res) => {
    const target = relay.resolveTarget(req.params.signature, req.params.payload);
    if (!target) return res.sendStatus(403);
    const { kind, format } = target.resource;
    if (!['file', 'playlist', 'segment', 'initialization'].includes(kind)) return res.sendStatus(403);
    const playlist = kind === 'playlist';
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const headers = { ...target.headers };
    if (!playlist && req.headers.range) headers.Range = req.headers.range;
    const { response, url } = await requestMedia(target.url, { method: req.method, headers, signal: controller.signal, blocked });
    try {
      if (![200, 206].includes(response.statusCode)) {
        return res.sendStatus(response.statusCode === 416 ? 416 : 502);
      }
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Security-Policy', "default-src 'none'; sandbox");
      const mime = response.headers['content-type'] || '';
      if (playlist || /mpegurl/i.test(mime)) {
        res.set('Content-Type', PLAYLIST_MIME);
        res.set('Cache-Control', 'no-store');
        if (req.method === 'HEAD') return res.end();
        const text = await readPlaylist(response);
        return res.send(rewritePlaylist(text, url, (child, resource) =>
          relay.createUrl(`http://${req.headers.host}`, { url: child, headers: target.headers, resource }).href, format));
      }
      if (/^(?:text\/html|application\/(?:json|xml))/i.test(mime)) return res.sendStatus(502);
      const segmentMime = (kind === 'segment' || kind === 'initialization') ? SEGMENT_MIME[format] : '';
      res.status(response.statusCode);
      res.set('Content-Type', segmentMime || (MEDIA_MIME.test(mime) ? mime : 'application/octet-stream'));
      res.set('Cache-Control', 'private, no-store');
      for (const name of ['content-length', 'content-range', 'accept-ranges']) {
        if (response.headers[name]) res.set(name, response.headers[name]);
      }
      if (req.method === 'HEAD') return res.end();
      await pipeline(response, res);
    } finally {
      response.destroy();
    }
  });
}

async function probePlaylist(url, headers, signal, blocked) {
  const { response } = await requestMedia(new URL(url), { headers, signal, blocked });
  try {
    if (response.statusCode !== 200) return null;
    const text = await readPlaylist(response);
    if (!/^#(?:EXTINF:|EXT-X-STREAM-INF:)/m.test(text)) return null;
    const duration = [...text.matchAll(/^#EXTINF:([\d.]+)/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
    if (duration && /#EXT-X-ENDLIST/.test(text) && duration < 90) return null;
    return parseHlsMaster(text);
  } finally {
    response.destroy();
  }
}

async function readSubtitle(url, headers, blocked) {
  const { response } = await requestMedia(new URL(url), { headers, blocked, signal: AbortSignal.timeout(7000) });
  try {
    if (response.statusCode !== 200 || /text\/html/i.test(response.headers['content-type'] || '')) return null;
    return await readText(response, 2 * 1024 * 1024);
  } finally {
    response.destroy();
  }
}

module.exports = { createMediaRelay, probePlaylist, readSubtitle, rewritePlaylist };
