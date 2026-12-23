import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMedia, classifySubtitle, embedRequestHeaders, mediaHeaders, DISCOVERY_FAILOVER_TIMEOUT } from '../src/media-discovery.cjs';
import { rewritePlaylist } from '../src/media-relay.cjs';
import { isPlayableSource } from '../src/playable.cjs';

test('an instant source is a direct stream or an embed, never a provider landing page', () => {
  assert.equal(isPlayableSource({ type: 'hls', url: 'http://127.0.0.1/relay/1.m3u8' }), true);
  assert.equal(isPlayableSource({ type: 'file', url: 'http://127.0.0.1/relay/1.mp4' }), true);
  assert.equal(isPlayableSource({ type: 'embed', url: 'https://vidfast.vc/movie/603' }), true);
  // A landing page cannot identify the episode, so it is not an answer on its own.
  assert.equal(isPlayableSource({ type: 'site', url: 'https://cno.to/movie/603' }), false);
  assert.equal(isPlayableSource({ type: 'embed' }), false);
  assert.equal(isPlayableSource(null), false);
});

test('a failover discovery attempt is bounded well below a first attempt', () => {
  assert.ok(DISCOVERY_FAILOVER_TIMEOUT >= 2_000);
  assert.ok(DISCOVERY_FAILOVER_TIMEOUT < 12_000);
});

test('media discovery accepts successful manifests and video responses, excluding HTML and segment requests', () => {
  const request = {
    method: 'GET', statusCode: 200, resourceType: 'xhr',
    url: 'https://cdn.example.com/watch?token=short-lived',
    responseHeaders: { 'Content-Type': ['application/vnd.apple.mpegurl'] },
  };
  assert.equal(classifyMedia(request), 'hls');
  assert.equal(classifyMedia({ ...request, url: 'https://cdn.example.com/play.m3u8', responseHeaders: { 'content-type': ['text/html'] } }), null);
  assert.equal(classifyMedia({ ...request, resourceType: 'script' }), null);
  assert.equal(classifyMedia({ ...request, url: 'https://127.0.0.1/stream.m3u8' }), null);
  assert.equal(classifyMedia({ ...request, statusCode: 403 }), null);
  const mp4 = { ...request, statusCode: 206, responseHeaders: { 'content-type': ['video/mp4'] } };
  assert.equal(classifyMedia(mp4), null, 'HLS XHR segments must not become progressive sources');
  assert.equal(classifyMedia({ ...mp4, resourceType: 'media' }), 'file');
});

test('discovery replays playback headers without cookies, authorization or browser byte ranges', () => {
  assert.deepEqual(mediaHeaders({
    Referer: 'https://player.example.com/watch',
    Origin: 'https://player.example.com',
    'User-Agent': 'browser',
    Cookie: 'private',
    Authorization: 'Bearer private',
    Range: 'bytes=100-',
  }), {
    referer: 'https://player.example.com/watch',
    origin: 'https://player.example.com',
    'user-agent': 'browser',
  });
});

test('HLS relay routes renditions, timed text, keys, initializations and segments through signed requests', () => {
  const upstream = new URL('https://cdn.example.com/show/master.m3u8');
  const mapped = [];
  function relay(url, resource) {
    mapped.push({ url: url.href, ...resource });
    return `http://127.0.0.1/signed/${mapped.length}`;
  }
  const master = rewritePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",URI="captions/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=640x360
video/index.m3u8`, upstream, relay);
  const variant = rewritePlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="/key"
#EXT-X-MAP:URI="init.mp4"
#EXT-X-BYTERANGE:32000@0
#EXTINF:6.0,
../chunk.bin`, new URL(mapped[1].url), relay);
  assert.match(master, /URI="http:\/\/127\.0\.0\.1\/signed\/1"/);
  assert.match(variant, /#EXT-X-KEY:METHOD=AES-128,URI="http:\/\/127\.0\.0\.1\/signed\/3"/);
  assert.match(variant, /#EXT-X-MAP:URI="http:\/\/127\.0\.0\.1\/signed\/4"/);
  assert.match(variant, /#EXT-X-BYTERANGE:32000@0/);
  assert.match(variant, /#EXTINF:6\.0,\nhttp:\/\/127\.0\.0\.1\/signed\/5/);
  assert.deepEqual(mapped, [
    { url: 'https://cdn.example.com/show/captions/en.m3u8', kind: 'playlist', format: 'vtt' },
    { url: 'https://cdn.example.com/show/video/index.m3u8', kind: 'playlist' },
    { url: 'https://cdn.example.com/key', kind: 'file' },
    { url: 'https://cdn.example.com/show/video/init.mp4', kind: 'initialization', format: 'fmp4' },
    { url: 'https://cdn.example.com/show/chunk.bin', kind: 'segment', format: 'fmp4' },
  ]);
  assert.throws(() => rewritePlaylist('#EXTM3U\n#EXTINF:6,\nhttp://127.0.0.1/segment', upstream, relay), /non-public/);
});

test('embedRequestHeaders sends iframe fetch metadata and safe referer for embed discovery', () => {
  const withRef = embedRequestHeaders({ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' }, 'https://cno.to/');
  assert.equal(withRef['Sec-Fetch-Dest'], 'iframe');
  assert.equal(withRef['Sec-Fetch-Site'], 'cross-site');
  assert.equal(withRef.Referer, 'https://cno.to/');

  const preservesExisting = embedRequestHeaders({ Referer: 'https://existing.example/' }, 'https://cno.to/');
  assert.equal(preservesExisting.Referer, 'https://existing.example/');

  const rejectsUnsafeRef = embedRequestHeaders({}, 'http://127.0.0.1/internal');
  assert.equal(rejectsUnsafeRef.Referer, undefined);
});

test('classifySubtitle captures public VTT/SRT tracks and ignores thumbnails and HTML', () => {
  assert.equal(classifySubtitle({
    method: 'GET', statusCode: 200, resourceType: 'xhr',
    url: 'https://cdn.example.com/subs/english.vtt',
    responseHeaders: { 'content-type': ['text/vtt; charset=utf-8'] },
  }), 'vtt');
  assert.equal(classifySubtitle({
    method: 'GET', statusCode: 200, resourceType: 'xhr',
    url: 'https://cdn.example.com/subs/en.srt',
    responseHeaders: { 'content-type': ['text/plain'] },
  }), 'srt');
  assert.equal(classifySubtitle({
    method: 'GET', statusCode: 200, resourceType: 'xhr',
    url: 'https://cdn.example.com/static/thumbnails.vtt',
    responseHeaders: { 'content-type': ['text/vtt'] },
  }), null);
  assert.equal(classifySubtitle({
    method: 'GET', statusCode: 200, resourceType: 'xhr',
    url: 'https://cdn.example.com/subs/en.vtt',
    responseHeaders: { 'content-type': ['text/html'] },
  }), null);
});

test('HLS relay recognizes modern CMAF and WebVTT segment extensions', () => {
  const mapped = [];
  rewritePlaylist('#EXTM3U\n#EXTINF:4.0,\nseg.cmfa\n#EXTINF:4.0,\nseg.cmfv\n#EXTINF:4.0,\nsub.webvtt',
    new URL('https://cdn.example.com/play/index.m3u8'),
    (url, resource) => { mapped.push({ url: url.href, ...resource }); return 'http://127.0.0.1/signed'; });
  assert.deepEqual(mapped.map(m => m.format), ['m4a', 'fmp4', 'vtt']);
});
