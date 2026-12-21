import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import {
  parseSubtitleCues, cuesToVtt, transformCues, estimateSync, sampleCues, autoScaleForFps,
  fpsScaleForCues, chooseCandidate, modernSearchUrl, legacySearchUrl, legacyCandidate, createSubtitleService,
  decodeSubtitleBytes, normalizeLanguage, searchKey, approvedSubtitleUrl,
} from '../src/subtitles.cjs';
import { MAX_SYNC_CUES } from '../src/subtitle-limits.cjs';

const clock = seconds => {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};

function srt(cues) {
  return cues.map((cue, index) => `${index + 1}\n${clock(cue.start)} --> ${clock(cue.end)}\n${cue.text}`).join('\n\n');
}

function vtt(cues) {
  return `WEBVTT\n\n${cues.map(cue =>
    `${clock(cue.start).replace(',', '.')} --> ${clock(cue.end).replace(',', '.')}\n${cue.text}`).join('\n\n')}`;
}

// A dialogue pattern with enough spread to detect both a constant offset and a
// frame-rate drift: 400 cues over roughly two hours.
function dialogue({ scale = 1, offset = 0 } = {}) {
  const cues = [];
  for (let index = 0; index < 400; index += 1) {
    const start = (index * 17.5 + 12) * scale + offset;
    const length = (2.2 + (index % 4) * 0.7) * scale;
    cues.push({ start, end: start + length, text: `Line ${index + 1}` });
  }
  return cues;
}

test('subtitle parsing converts SRT, WebVTT and ASS cues into one model', () => {
  const parsed = parseSubtitleCues(srt([
    { start: 1.5, end: 4, text: '<i>Hello</i>' },
    { start: 5, end: 7.25, text: 'World' },
  ]));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].start, 1.5);
  assert.equal(parsed[0].end, 4);
  assert.equal(parsed[0].text, '<i>Hello</i>');

  const web = parseSubtitleCues('WEBVTT\n\n00:01.000 --> 00:03.500\nShort form\n\n00:00:05.000 --> 00:00:07.000\nLong form');
  assert.equal(web.length, 2);
  assert.equal(web[0].start, 1);
  assert.equal(web[1].start, 5);

  const ass = parseSubtitleCues(`[Script Info]
Title: Test
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:02.00,0:00:04.00,Default,,0,0,0,,{\\an8}Ass line\\Nsecond row
Dialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,Another, with comma`);
  assert.equal(ass.length, 2);
  assert.equal(ass[0].text, 'Ass line\nsecond row');
  assert.equal(ass[1].text, 'Another, with comma');
});

test('SRT parsing accepts whitespace-only separators and reordered ASS fields', () => {
  const srtCues = parseSubtitleCues('1\n00:00:01,000 --> 00:00:02,000\nOne\n \t\n2\n00:00:03,000 --> 00:00:04,000\nTwo');
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[1].text, 'Two');

  const many = `1\n00:00:01,000 --> 00:00:02,000\nOne${'\n \n'.repeat(10_000)}`;
  assert.equal(parseSubtitleCues(many).length, 1);

  const ass = parseSubtitleCues(`[Events]
Format: Start, End, Text, Layer, Style, Name, MarginL, MarginR, MarginV, Effect
Dialogue: 0:00:05.00,0:00:07.00,Reordered text,0,Default,,0,0,0,
`);
  assert.equal(ass.length, 1);
  assert.equal(ass[0].start, 5);
  assert.equal(ass[0].end, 7);
  assert.equal(ass[0].text, 'Reordered text');
});

test('converted WebVTT is regenerated, timing transformed and unsafe tags removed', () => {
  const cues = parseSubtitleCues(srt([{ start: 10, end: 12, text: '<script>alert(1)</script><i>Safe</i>' }]));
  const shifted = transformCues(cues, { scale: 1, offset: 2.5 });
  const output = cuesToVtt(shifted);
  assert.match(output, /^WEBVTT/);
  assert.match(output, /00:00:12\.500 --> 00:00:14\.500/);
  assert.match(output, /<i>Safe<\/i>/);
  assert.doesNotMatch(output, /script/i);
});

test('automatic sync finds a constant offset against an existing subtitle', () => {
  const reference = dialogue();
  const candidate = dialogue({ offset: 7.5 });
  const estimate = estimateSync(candidate, reference);
  assert.equal(estimate.confident, true);
  assert.ok(Math.abs(estimate.offset + 7.5) <= 0.25, `offset ${estimate.offset}`);
  assert.ok(Math.abs(estimate.scale - 1) < 0.001);
});

test('automatic sync keeps a valid offset when frame-rate scaling matches too few cues', () => {
  const long = [100, 330, 630, 940].map(start => ({ start, end: start + 10 }));
  const short = [210, 500, 810].map(start => ({ start, end: start + 2 }));
  const reference = [...long, ...short].sort((a, b) => a.start - b.start);
  // Scaling matches four long lines. The offset matches five lines, including
  // the shorter cues, and is the only correction with enough matches.
  const candidate = [
    ...long.map(({ start, end }) => ({ start: start * 23.976 / 25 + 3, end: end * 23.976 / 25 + 3 })),
    ...[...long.slice(0, 2), ...short].map(({ start, end }) => ({ start: start + 30, end: end + 30 })),
  ].sort((a, b) => a.start - b.start);

  const estimate = estimateSync(candidate, reference);
  assert.equal(estimate.confident, true);
  assert.equal(estimate.scale, 1);
  assert.equal(estimate.offset, -30);
});

test('automatic sync corrects 25fps and 23.976fps subtitle drift', () => {
  const reference = dialogue();
  const candidate = dialogue({ scale: 23.976 / 25, offset: 3 });
  const estimate = estimateSync(candidate, reference);
  assert.equal(estimate.confident, true);
  assert.ok(Math.abs(estimate.scale - 25 / 23.976) < 0.002, `scale ${estimate.scale}`);
  assert.ok(Math.abs(estimate.offset + 3) <= 0.25, `offset ${estimate.offset}`);
});

test('automatic sync accepts a partial reference track', () => {
  const reference = dialogue().slice(0, 40);
  const candidate = dialogue({ offset: 12 });
  const estimate = estimateSync(candidate, reference);
  assert.equal(estimate.confident, true);
  assert.ok(Math.abs(estimate.offset + 12) <= 0.25, `offset ${estimate.offset}`);
});

test('automatic sync leaves unrelated or one-sided subtitles alone', () => {
  const reference = dialogue();
  const unrelated = Array.from({ length: 40 }, (_, index) => ({
    start: index * 97 + 11, end: index * 97 + 13, text: `Other ${index}`,
  }));
  assert.equal(estimateSync(unrelated, reference).confident, false);
  const sparse = [{ start: 10, end: 12, text: 'One line' }];
  assert.equal(estimateSync(dialogue({ offset: 20 }), sparse).confident, false);
});

test('sync sampling bounds dense cue lists and keeps the whole timeline', () => {
  const dense = Array.from({ length: 20_000 }, (_, index) => ({
    start: index * 10, end: index * 10 + 2, text: `Line ${index}`,
  }));
  const sampled = sampleCues(dense);
  assert.equal(sampled.length, MAX_SYNC_CUES);
  assert.equal(sampled[0].start, dense[0].start);
  assert.equal(sampled.at(-1).end, dense.at(-1).end);
  for (let index = 1; index < sampled.length; index += 1) {
    assert.ok(sampled[index].start > sampled[index - 1].end);
  }
  const short = dense.slice(0, 100);
  assert.equal(sampleCues(short), short);
});

test('automatic sync still finds an offset in a 20k-cue pair', () => {
  const dense = Array.from({ length: 20_000 }, (_, index) => ({
    start: index * 10, end: index * 10 + 2, text: `Line ${index}`,
  }));
  const shifted = dense.map(cue => ({ ...cue, start: cue.start + 7.5, end: cue.end + 7.5 }));
  const estimate = estimateSync(shifted, dense);
  assert.equal(estimate.confident, true);
  assert.ok(Math.abs(estimate.offset + 7.5) <= 0.25, `offset ${estimate.offset}`);
});

test('dense tracks with different cue counts retain coverage at the correct offset', () => {
  let end = 0;
  const reference = Array.from({ length: 2300 }, (_, index) => {
    const start = end + 0.5 + ((index * index + 19 * index) % 97) / 32;
    end = start + 1;
    return { start, end };
  });
  const candidate = reference.flatMap(({ start, end }) => [
    { start: start + 7.5, end: start + 7.9375 },
    { start: start + 8.0625, end: end + 7.5 },
  ]);
  const estimate = estimateSync(candidate, reference);
  assert.ok(estimate.coverage >= 0.5, `coverage ${estimate.coverage}`);
  assert.equal(estimate.confident, true);
  assert.equal(estimate.scale, 1);
  assert.ok(Math.abs(estimate.offset + 7.5) <= 0.05, `offset ${estimate.offset}`);
});

test('sync worker bounds dense reference work and exits', { timeout: 20_000 }, async () => {
  const dense = Array.from({ length: 20_000 }, (_, index) => ({
    start: index * 10, end: index * 10 + 2, text: `Line ${index}`,
  }));
  const reference = dense.map(cue => ({ ...cue, start: cue.start + 7.5, end: cue.end + 7.5 }));
  const worker = new Worker(new URL('../src/subtitle-sync-worker.cjs', import.meta.url), {
    workerData: {
      cues: dense,
      references: [vtt(reference)],
      options: {},
    },
  });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const result = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  assert.equal(await exited, 0);
  assert.ok(result);
  assert.equal(result.confident, true);
  assert.ok(Math.abs(result.offset - 7.5) <= 0.25, `offset ${result.offset}`);
});

test('frame-rate helper only returns plausible corrections', () => {
  assert.ok(Math.abs(autoScaleForFps(23.976, 25) - 23.976 / 25) < 1e-6);
  assert.ok(Math.abs(autoScaleForFps(25, 23.976) - 25 / 23.976) < 1e-6);
  assert.equal(autoScaleForFps(25, 25), 0);
  assert.equal(autoScaleForFps(240, 25), 0);
});

test('frame-rate correction only moves the final cue closer to the video end', () => {
  assert.ok(fpsScaleForCues(23.976, 25, [{ start: 0, end: 7500, text: '' }], 7200) > 0);
  assert.equal(fpsScaleForCues(23.976, 25, [{ start: 0, end: 6900, text: '' }], 7200), 0);
  assert.equal(fpsScaleForCues(23.976, 25, [{ start: 0, end: 7210, text: '' }], 7200), 0);
  assert.ok(fpsScaleForCues(23.976, 25, [{ start: 0, end: 6900, text: '' }], 0) > 0);
});

test('candidate ranking prefers English, non-SDH, popular and matching episodes', () => {
  const base = {
    id: '1', language: 'en', downloads: 1000, rating: 8, format: 'srt',
    season: 1, episode: 2, year: 2010,
  };
  const ranked = chooseCandidate([
    { ...base, id: 'fr', language: 'fr', downloads: 99999 },
    { ...base, id: 'hi', name: 'Show.S01E02.HI.srt', downloads: 5000 },
    { ...base, id: 'good', downloads: 800 },
    { ...base, id: 'wrong-episode', episode: 9, downloads: 9000 },
    { ...base, id: 'ai', machineTranslated: true, downloads: 7000 },
  ], { language: 'en', episode: { season: 1, episode: 2 }, year: 2010, fps: 24 });
  assert.equal(ranked[0].id, 'good');
  assert.ok(ranked.findIndex(item => item.id === 'hi') > 0);
  assert.ok(!ranked.some(item => item.id === 'fr'));
  assert.deepEqual(chooseCandidate([{ ...base, id: 'fr-only', language: 'fr', downloads: 99_999 }], {
    language: 'en', episode: { season: 1, episode: 2 }, year: 2010, fps: 24,
  }), []);
});

test('search URLs use IMDb and episode filters for both APIs', () => {
  const target = {
    title: { id: 'tt0903747', imdbId: 'tt0903747', tmdbId: 1396, title: 'Breaking Bad', year: '2008' },
    episode: { season: 1, episode: 2 },
  };
  const modern = new URL(modernSearchUrl({ ...target, language: 'en' }));
  assert.equal(modern.pathname, '/api/v1/subtitles');
  assert.equal(modern.searchParams.get('parent_imdb_id'), '903747');
  assert.equal(modern.searchParams.get('season_number'), '1');
  assert.equal(modern.searchParams.get('episode_number'), '2');
  assert.equal(modern.searchParams.get('languages'), 'en');
  assert.equal(new URL(modernSearchUrl({ ...target, language: 'en', page: 2 })).searchParams.get('page'), '2');
  assert.equal(legacySearchUrl({ ...target, language: 'en' }),
    'https://rest.opensubtitles.org/search/imdbid-0903747/season-1/episode-2/sublanguageid-eng');

  const movie = new URL(modernSearchUrl({
    title: { imdbId: 'tt1375666', title: 'Inception', year: '2010' }, language: 'en',
  }));
  assert.equal(movie.searchParams.get('imdb_id'), '1375666');
  assert.equal(movie.searchParams.get('year'), '2010');
  assert.equal(legacySearchUrl({ title: { imdbId: 'tt1375666', title: 'Inception' }, language: 'en' }),
    'https://rest.opensubtitles.org/search/imdbid-1375666/sublanguageid-eng');
});

test('language codes map service codes and preserve unknown selections', () => {
  assert.equal(normalizeLanguage('slo'), 'sk');
  assert.equal(normalizeLanguage('sk'), 'sk');
  assert.equal(normalizeLanguage('xx'), 'xx');
  assert.equal(normalizeLanguage('Spanish'), 'es');
  assert.equal(legacySearchUrl({ title: { imdbId: 'tt1375666' }, language: 'sk' }),
    'https://rest.opensubtitles.org/search/imdbid-1375666/sublanguageid-slo');
  assert.equal(legacySearchUrl({ title: { imdbId: 'tt1375666' }, language: 'xx' }),
    'https://rest.opensubtitles.org/search/imdbid-1375666/sublanguageid-xx');
});

test('search keys separate IMDb and TMDb namespaces', () => {
  const imdb = searchKey({ title: { imdbId: 'tt1234567', year: '2010' }, episode: { season: 1, episode: 1 } });
  const tmdb = searchKey({ title: { tmdbId: 1234567, year: '2010' }, episode: { season: 1, episode: 1 } });
  assert.notEqual(imdb, tmdb);
  assert.match(imdb, /^imdb:1234567\|/);
  assert.match(tmdb, /^tmdb:1234567\|/);
});

test('only OpenSubtitles download hosts are accepted', () => {
  assert.equal(approvedSubtitleUrl('https://dl.opensubtitles.org/file.gz'), 'https://dl.opensubtitles.org/file.gz');
  assert.equal(approvedSubtitleUrl('https://dl.opensubtitles.com/file.srt'), 'https://dl.opensubtitles.com/file.srt');
  assert.equal(approvedSubtitleUrl('https://sub.opensubtitles.com/file.srt'), 'https://sub.opensubtitles.com/file.srt');
  assert.equal(approvedSubtitleUrl('https://evil.example/file.srt'), '');
  assert.equal(approvedSubtitleUrl('http://dl.opensubtitles.org/file.gz'), '');
});

test('an aborted lookup stops before downloading', async () => {
  const controller = new AbortController();
  let downloads = 0;
  const service = createSubtitleService({
    apiKey: 'test-key',
    request: async url => {
      if (url.includes('/subtitles?')) {
        controller.abort();
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({ data: [{ attributes: { language: 'en', files: [{ file_id: 7 }] } }] }),
        };
      }
      downloads += 1;
      throw new Error('should not download');
    },
  });
  const result = await service.find({ title: { title: 'Test' }, signal: controller.signal });
  assert.equal(result, null);
  assert.equal(downloads, 0);
});

test('modern search falls back to a later result page', async () => {
  const requests = [];
  const request = async (url, options = {}) => {
    const parsed = new URL(url);
    requests.push(parsed);
    if (parsed.pathname === '/api/v1/subtitles') {
      const page = Number(parsed.searchParams.get('page'));
      return {
        ok: true,
        status: 200,
        text: JSON.stringify({
          page,
          total_pages: 2,
          data: [{
            attributes: {
              language: 'en', download_count: 10,
              files: [{ file_id: page, file_name: 'movie.srt', file_format: 'srt' }],
            },
          }],
        }),
      };
    }
    if (url.endsWith('/login')) {
      return { ok: true, text: JSON.stringify({ token: 'token', base_url: 'api.opensubtitles.com' }) };
    }
    if (options.method === 'POST' && url.endsWith('/download')) {
      const fileId = JSON.parse(options.body).file_id;
      return { ok: true, status: 200, text: JSON.stringify({ link: `https://dl.opensubtitles.com/${fileId}.srt` }) };
    }
    if (url === 'https://dl.opensubtitles.com/1.srt') {
      return { ok: true, status: 200, bytes: Buffer.from('not subtitles') };
    }
    if (url === 'https://dl.opensubtitles.com/2.srt') {
      return { ok: true, status: 200, bytes: Buffer.from(srt([{ start: 1, end: 3, text: 'Second page' }])) };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const service = createSubtitleService({ apiKey: 'key', username: 'user', password: 'pass', request });
  const result = await service.find({ title: { title: 'Test' } });
  assert.match(result?.text, /Second page/);
  assert.ok(requests.some(url => url.pathname === '/api/v1/subtitles' && url.searchParams.get('page') === '2'));
});

test('provider failures surface as failed lookups', async () => {
  const service = createSubtitleService({
    request: async () => { throw new Error('network unavailable'); },
  });
  const result = await service.find({ title: { title: 'Test' } });
  assert.deepEqual(result, { failed: true });
});

test('legacy result normalization maps OpenSubtitles fields', () => {
  const candidate = legacyCandidate({
    IDSubtitleFile: '1952595684', SubFileName: 'timpe-inception.srt', SubLanguageID: 'eng',
    SubFormat: 'srt', SubDownloadsCnt: '405486', SubRating: '10.0', MovieFPS: '23.976',
    MovieReleaseName: 'DVDRip.XviD-MAXSPEED', MovieYear: '2010',
    SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf/filead/1.gz',
    SubHearingImpaired: '0', SubAutoTranslation: '0',
  });
  assert.equal(candidate.language, 'en');
  assert.equal(candidate.languageName, 'English');
  assert.equal(candidate.downloads, 405486);
  assert.equal(candidate.fps, 23.976);
  assert.equal(candidate.year, 2010);
  assert.match(candidate.downloadLink, /^https:\/\/dl\.opensubtitles\.org/);
});

test('legacy gzip subtitle payloads are decoded', () => {
  const payload = gzipSync(Buffer.from(srt([{ start: 1, end: 3, text: 'Hello gzip' }])));
  assert.match(decodeSubtitleBytes(payload), /Hello gzip/);
  assert.equal(parseSubtitleCues(decodeSubtitleBytes(payload)).length, 1);
});

test('service downloads, aligns and labels an OpenSubtitles track', async () => {
  const reference = dialogue();
  const candidate = dialogue({ offset: 4.25 });
  let calls = 0;
  const request = async (url, options = {}) => {
    calls += 1;
    if (url.includes('/subtitles?')) {
      return {
        ok: true, status: 200, text: JSON.stringify({
          data: [{
            attributes: {
              language: 'en', download_count: 25000, ratings: 9, release: 'BluRay.x264-GROUP',
              hearing_impaired: false, machine_translated: false, files: [{ file_id: 42, file_name: 'movie.en.srt', file_format: 'srt' }],
              feature_details: { year: 2010 },
            },
          }],
        }),
      };
    }
    if (url.endsWith('/login')) {
      return { ok: true, text: JSON.stringify({ token: 'test-token', base_url: 'vip-api.opensubtitles.com' }) };
    }
    if (options.method === 'POST' && url.endsWith('/download')) {
      assert.equal(new URL(url).origin, 'https://vip-api.opensubtitles.com');
      assert.equal(options.headers['api-key'], 'test-key');
      assert.equal(options.headers.authorization, 'Bearer test-token');
      return { ok: true, status: 200, text: JSON.stringify({ link: 'https://dl.opensubtitles.com/subtitle.srt', remaining: 4 }) };
    }
    if (url === 'https://dl.opensubtitles.com/subtitle.srt') {
      return { ok: true, status: 200, bytes: new TextEncoder().encode(srt(candidate)) };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const service = createSubtitleService({ apiKey: 'test-key', username: 'test-user', password: 'test-password', request, userAgent: 'KB Movies v0.5.0' });
  const result = await service.find({
    title: { imdbId: 'tt1375666', title: 'Inception', year: '2010' },
    language: 'en',
    fps: 23.976,
    references: [vtt(reference)],
  });
  assert.ok(result);
  assert.equal(result.label, 'English · OpenSubtitles');
  assert.equal(result.language, 'en');
  assert.equal(result.synced, true);
  assert.ok(Math.abs(result.offset + 4.25) <= 0.25, `offset ${result.offset}`);

  const parsed = parseSubtitleCues(result.text);
  const referenceCues = parseSubtitleCues(vtt(reference));
  assert.ok(Math.abs(parsed[0].start - referenceCues[0].start) <= 0.25);
  assert.match(result.text, /^WEBVTT/);

  const before = calls;
  const again = await service.find({
    title: { imdbId: 'tt1375666', title: 'Inception', year: '2010' },
    language: 'en', fps: 23.976, references: [vtt(reference)],
  });
  assert.equal(again.label, result.label);
  assert.equal(calls, before, 'search and download are cached');
});

test('service falls back to frame-rate correction when no reference exists', async () => {
  const reference = dialogue();
  const candidate = dialogue({ scale: 25 / 23.976 });
  const request = async (url, options = {}) => {
    if (url.includes('/subtitles?')) {
      return {
        ok: true, status: 200, text: JSON.stringify({
          data: [{
            attributes: {
              language: 'en', download_count: 10, files: [{ file_id: 9, file_name: 'movie.srt', file_format: 'srt' }],
              fps: 23.976,
            },
          }],
        }),
      };
    }
    if (url.endsWith('/login')) {
      return { ok: true, text: JSON.stringify({ token: 'test-token', base_url: 'vip-api.opensubtitles.com' }) };
    }
    if (options.method === 'POST' && url.endsWith('/download')) {
      assert.equal(new URL(url).origin, 'https://vip-api.opensubtitles.com');
      assert.equal(options.headers['api-key'], 'test-key');
      assert.equal(options.headers.authorization, 'Bearer test-token');
      return { ok: true, status: 200, text: JSON.stringify({ link: 'https://dl.opensubtitles.com/fps.srt' }) };
    }
    if (url === 'https://dl.opensubtitles.com/fps.srt') {
      return { ok: true, status: 200, bytes: new TextEncoder().encode(srt(candidate)) };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const service = createSubtitleService({ apiKey: 'test-key', username: 'test-user', password: 'test-password', request });
  const result = await service.find({
    title: { imdbId: 'tt1375666', title: 'Inception' }, language: 'en', fps: 25,
    duration: reference[reference.length - 1].end, references: [],
  });
  assert.ok(result);
  assert.equal(result.syncSource, 'fps');
  assert.ok(Math.abs(result.scale - 23.976 / 25) < 1e-5);
  const cues = parseSubtitleCues(result.text);
  assert.ok(Math.abs(cues[cues.length - 1].start - reference[cues.length - 1].start) < 0.2);
});

test('relay reference reads preserve split UTF-8 and cancel oversized bodies', async () => {
  const { MAX_VTT_BYTES, readVttBody } = await import('../src/subtitle-limits.cjs').then(module => module.default);
  const body = Buffer.from('WEBVTT\n\nこんにちは');
  const complete = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(body.subarray(0, 10));
      controller.enqueue(body.subarray(10));
      controller.close();
    },
  }));
  assert.equal(await readVttBody(complete), body.toString());
  let cancelled = false;
  const oversized = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.concat([body, Buffer.alloc(MAX_VTT_BYTES - body.length)]));
      controller.enqueue(Buffer.from('x'));
    },
    cancel() { cancelled = true; },
  }));
  assert.equal(await readVttBody(oversized), '');
  assert.equal(cancelled, true);
});

test('malformed starts are discarded, explicit zero and dialogue arrows survive', () => {
  const cues = parseSubtitleCues('1\n00::00,000 --> 00:00:02,000\nBad\n\n2\n00:00:00,000 --> 00:00:03,000\nA --> B --> C');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].start, 0);
  assert.match(cuesToVtt(cues), /00:00:00\.000 --> 00:00:03\.000\nA --&gt; B --&gt; C/);
  assert.equal(decodeSubtitleBytes(gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1))), '');
});

test('overlapping speech is counted once while each reference cue can match', () => {
  const candidate = Array.from({ length: 5 }, (_, index) => ({
    start: index * 10, end: index * 10 + 5,
  }));
  const reference = candidate.flatMap(cue => [cue, { start: cue.start + 1, end: cue.end + 1 }]);
  const identity = estimateSync(candidate, reference, { fps: 25, candidateFps: 50 });
  assert.equal(identity.overlap, 25);
  assert.equal(identity.coverage, 25 / 30);
  assert.equal(identity.matched, 10, 'count equal ends and finalize the final partially covered reference');
  assert.equal(identity.identityConfirmed, true);
  assert.equal(identity.scale, 1);
});

const legacyId = id => ({
  IDSubtitleFile: String(id), SubLanguageID: 'eng', SubFormat: 'srt',
  SubDownloadLink: `https://dl.opensubtitles.com/${id}.srt`,
});
const json = value => ({ ok: true, text: JSON.stringify(value) });
const subtitleBytes = cues => ({ ok: true, bytes: Buffer.from(srt(cues)) });

test('legacy fallback ranks once and advances past incorrect language, bad data and oversized UTF-8', async () => {
  const requests = [];
  const service = createSubtitleService({
    apiKey: 'key-only',
    request: async url => {
      requests.push(url);
      if (url.includes('/subtitles?')) return json({ data: [{ attributes: { language: 'en', files: [{ file_id: 42 }] } }] });
      if (url.includes('/search/')) return json([
        { ...legacyId(0), SubLanguageID: 'fre', SubDownloadsCnt: 100_000, SubRating: 10 },
        legacyId(1), legacyId(2), legacyId(3),
      ]);
      if (url.endsWith('/1.srt')) return { ok: true, bytes: Buffer.from('not subtitles') };
      if (url.endsWith('/2.srt')) return subtitleBytes(Array.from({ length: 200 }, (_, i) => ({
        start: i * 2, end: i * 2 + 1, text: '字'.repeat(7500),
      })));
      if (url.endsWith('/3.srt')) return subtitleBytes([{ start: 0, end: 2, text: 'Next candidate' }]);
      throw new Error('unexpected request');
    },
  });
  const result = await service.find({ title: { title: 'Test' } });
  assert.match(result?.text, /Next candidate/);
  assert.deepEqual(requests.map(url => new URL(url).pathname), [
    '/api/v1/subtitles', '/search/query-test/sublanguageid-eng', '/1.srt', '/2.srt', '/3.srt',
  ]);
});

test('an unapproved login base never receives a download request', async () => {
  const requests = [];
  const service = createSubtitleService({
    apiKey: 'test-key', username: 'test-user', password: 'test-password',
    request: async url => {
      requests.push(url);
      if (url.includes('/subtitles?')) return json({ data: [{ attributes: { language: 'en', files: [{ file_id: 42 }] } }] });
      if (url.endsWith('/login')) return json({ token: 'test-token', base_url: 'https://api.opensubtitles.com.example' });
      if (url.includes('/search/')) return json([]);
      throw new Error('unexpected request');
    },
  });
  assert.equal(await service.find({ title: { title: 'Test' } }), null);
  assert.deepEqual(requests.map(url => new URL(url).pathname), [
    '/api/v1/subtitles', '/api/v1/login', '/search/query-test/sublanguageid-eng',
  ]);
});

test('distinct stream references and durations produce separate timing results', async () => {
  const candidate = dialogue();
  const service = createSubtitleService({
    apiKey: '',
    request: async url => url.includes('/search/')
      ? json([{ ...legacyId(1), MovieFPS: '23.976' }]) : subtitleBytes(candidate),
  });
  const title = { title: 'Test' };
  const original = vtt(candidate);
  const shifted = vtt(dialogue({ offset: 5 }));
  assert.equal(original.length, shifted.length);
  const [identity, aligned, heuristic, sameDuration] = await Promise.all([
    service.find({ title, fps: 25, references: [original] }),
    service.find({ title, fps: 25, references: [shifted] }),
    service.find({ title, fps: 25 }),
    service.find({ title, fps: 25, duration: candidate.at(-1).end }),
  ]);
  assert.deepEqual([identity.syncSource, identity.scale, identity.offset], ['reference', 1, 0]);
  assert.equal(aligned.syncSource, 'reference');
  assert.ok(Math.abs(aligned.offset - 5) <= 0.05);
  assert.equal(heuristic.syncSource, 'fps');
  assert.equal(sameDuration.scale, 1);
});

test('reference alignment prefers a later candidate that syncs better than the first', async () => {
  const reference = dialogue();
  const downloads = [];
  const service = createSubtitleService({
    apiKey: '',
    request: async url => {
      if (url.includes('/search/')) {
        return json([
          { ...legacyId(1), SubDownloadsCnt: '50000' },
          { ...legacyId(2), SubDownloadsCnt: '100' },
        ]);
      }
      if (url.endsWith('/1.srt')) {
        downloads.push('first');
        return subtitleBytes(Array.from({ length: 40 }, (_, index) => ({
          start: index * 97 + 11, end: index * 97 + 13, text: `Wrong ${index}`,
        })));
      }
      if (url.endsWith('/2.srt')) {
        downloads.push('second');
        return subtitleBytes(dialogue({ offset: 4.25 }));
      }
      throw new Error(`unexpected request ${url}`);
    },
  });
  const result = await service.find({
    title: { title: 'Test' }, language: 'en', references: [vtt(reference)],
  });
  assert.ok(result);
  assert.equal(result.synced, true);
  assert.equal(result.syncSource, 'reference');
  assert.ok(Math.abs(result.offset + 4.25) <= 0.25, `offset ${result.offset}`);
  assert.doesNotMatch(result.text, /Wrong/);
  assert.deepEqual(downloads, ['first', 'second']);
});

test('a perfect identity match beats a lower scoring corrected candidate', async () => {
  const reference = dialogue();
  const shifted = dialogue({ offset: 4.25 }).slice(0, 380);
  const correction = estimateSync(shifted, reference);
  assert.equal(correction.confident, true);
  assert.ok(correction.dice >= 0.9 && correction.dice < 1);

  const downloads = [];
  const service = createSubtitleService({
    apiKey: '',
    request: async url => {
      if (url.includes('/search/')) return json([
        { ...legacyId(1), SubDownloadsCnt: '50000' },
        { ...legacyId(2), SubDownloadsCnt: '100' },
      ]);
      downloads.push(new URL(url).pathname);
      if (url.endsWith('/1.srt')) return subtitleBytes(reference);
      if (url.endsWith('/2.srt')) return subtitleBytes(shifted);
      throw new Error(`unexpected request ${url}`);
    },
  });
  const result = await service.find({ title: { title: 'Test' }, references: [vtt(reference)] });
  assert.deepEqual(downloads, ['/1.srt', '/2.srt']);
  assert.equal(result.identityConfirmed, true);
  assert.equal(result.score, 1);
  assert.equal(result.offset, 0);
});

test('without references the first usable candidate still wins', async () => {
  const service = createSubtitleService({
    apiKey: '',
    request: async url => {
      if (url.includes('/search/')) {
        return json([
          { ...legacyId(1), SubDownloadsCnt: '50000' },
          { ...legacyId(2), SubDownloadsCnt: '100' },
        ]);
      }
      if (url.endsWith('/1.srt')) return subtitleBytes([{ start: 1, end: 3, text: 'First candidate' }]);
      if (url.endsWith('/2.srt')) return subtitleBytes(dialogue({ offset: 4.25 }));
      throw new Error(`unexpected request ${url}`);
    },
  });
  const result = await service.find({ title: { title: 'Test' }, language: 'en', references: [] });
  assert.ok(result);
  assert.match(result.text, /First candidate/);
  assert.equal(result.syncSource, 'none');
});

test('automatic sync still detects 25fps drift when OpenSubtitles FPS metadata is mislabeled', () => {
  const reference = dialogue();
  const candidate = dialogue({ scale: 23.976 / 25, offset: 3 });
  // Metadata claims both are 23.976fps even though the subtitle is actually 25fps.
  const estimate = estimateSync(candidate, reference, { fps: 23.976, candidateFps: 23.976 });
  assert.equal(estimate.confident, true);
  assert.ok(Math.abs(estimate.scale - 25 / 23.976) < 0.002, `scale ${estimate.scale}`);
  assert.ok(Math.abs(estimate.offset + 3) <= 0.25, `offset ${estimate.offset}`);
});

test('short partial references keep unit scale and align short HLS cue windows', () => {
  // 7 cues totaling ~13s of speech (typical first 2 HLS segments).
  const full = Array.from({ length: 120 }, (_, i) => ({
    start: i * 5.2 + 4,
    end: i * 5.2 + 5.9,
    text: `Line ${i}`,
  }));
  const shortRef = full.slice(2, 9); // 7 cues, ~13.3s total speech, ~33s span
  const shifted = full.map(cue => ({ ...cue, start: cue.start + 8.5, end: cue.end + 8.5 }));
  const estimate = estimateSync(shifted, shortRef);
  assert.equal(estimate.confident, true);
  assert.equal(estimate.scale, 1);
  assert.ok(Math.abs(estimate.offset + 8.5) <= 0.1, `offset ${estimate.offset}`);
});

test('automatic sync finds half-second offset on rapid short dialogue cues', () => {
  const reference = Array.from({ length: 180 }, (_, i) => {
    const start = i * 11.3 + 5;
    return { start, end: start + 0.65, text: `Quick ${i}` };
  });
  const candidate = reference.map(cue => ({ ...cue, start: cue.start + 7.5, end: cue.end + 7.5 }));
  const estimate = estimateSync(candidate, reference);
  assert.equal(estimate.confident, true);
  assert.equal(estimate.scale, 1);
  assert.ok(Math.abs(estimate.offset + 7.5) <= 0.1, `offset ${estimate.offset}`);
});
