import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
  parseSubtitleCues, cuesToVtt, transformCues, estimateSync, autoScaleForFps,
  fpsScaleForCues, chooseCandidate, modernSearchUrl, legacySearchUrl, legacyCandidate, createSubtitleService,
  decodeSubtitleBytes,
} from '../src/subtitles.cjs';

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
    if (options.method === 'POST' && url.endsWith('/download')) {
      return { ok: true, status: 200, text: JSON.stringify({ link: 'https://dl.example/subtitle.srt', remaining: 4 }) };
    }
    if (url === 'https://dl.example/subtitle.srt') {
      return { ok: true, status: 200, bytes: new TextEncoder().encode(srt(candidate)) };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const service = createSubtitleService({ apiKey: 'test-key', request, userAgent: 'KB Movies v0.5.0' });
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
    if (options.method === 'POST' && url.endsWith('/download')) {
      return { ok: true, status: 200, text: JSON.stringify({ link: 'https://dl.example/fps.srt' }) };
    }
    if (url === 'https://dl.example/fps.srt') {
      return { ok: true, status: 200, bytes: new TextEncoder().encode(srt(candidate)) };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const service = createSubtitleService({ apiKey: 'test-key', request });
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
