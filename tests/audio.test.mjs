import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_PREFERENCE_OPTIONS,
  audioMatchState,
  audioSourceTier,
  detectAudioLanguageFromText,
  formatAudioLanguage,
  formatAudioTrackLabel,
  normalizeAudioLanguage,
  normalizeAudioPreference,
  normalizeSourceAudioLanguages,
  preferredAudioTrackIndex,
  trackAudioLanguage,
  webstreamAudioLanguages,
} from '../src/ui/audio.js';
import { parseHlsMaster } from '../src/providers/http.mjs';
import { cnoAdapter } from '../src/providers/cno.mjs';
import { embedSources, rankSources, serializeSource } from '../src/selection.mjs';
import { rewritePlaylist } from '../src/media-relay.cjs';

test('audio language normalization handles ISO codes, region tags, names, and ignores unknown or codec tokens', () => {
  assert.equal(normalizeAudioLanguage('en-US'), 'en');
  assert.equal(normalizeAudioLanguage('eng'), 'en');
  assert.equal(normalizeAudioLanguage('English'), 'en');
  assert.equal(normalizeAudioLanguage('jpn'), 'ja');
  assert.equal(normalizeAudioLanguage('Japanese'), 'ja');
  assert.equal(normalizeAudioLanguage('Español'), 'es');
  assert.equal(normalizeAudioLanguage('pt-BR'), 'pt');
  assert.equal(normalizeAudioLanguage('sv'), 'sv');
  assert.equal(normalizeAudioLanguage('und'), '');
  assert.equal(normalizeAudioLanguage('unknown'), '');
  assert.equal(normalizeAudioLanguage('dub'), '');
  assert.equal(normalizeAudioLanguage('sub'), '');
  assert.equal(normalizeAudioLanguage('ac3'), '');

  assert.equal(normalizeAudioPreference(null), 'en');
  assert.equal(normalizeAudioPreference(undefined), 'en');
  assert.equal(normalizeAudioPreference(''), '');
  assert.equal(normalizeAudioPreference('original'), '');
  assert.equal(normalizeAudioPreference('auto'), '');
  assert.equal(normalizeAudioPreference('Japanese'), 'ja');
  assert.equal(formatAudioLanguage('en'), 'English');
  assert.equal(formatAudioLanguage('ja'), 'Japanese');
  assert.ok(AUDIO_PREFERENCE_OPTIONS.some(opt => opt.value === 'en'));
  assert.ok(AUDIO_PREFERENCE_OPTIONS.some(opt => opt.value === ''));
  assert.ok(AUDIO_PREFERENCE_OPTIONS.some(opt => opt.value === 'ja'));
});

test('detectAudioLanguageFromText extracts dub/sub and language hints without false positives on subtitles', () => {
  assert.equal(detectAudioLanguageFromText('English dub'), 'en');
  assert.equal(detectAudioLanguageFromText('Japanese audio'), 'ja');
  assert.equal(detectAudioLanguageFromText('Japanese audio, subtitles burned in'), 'ja');
  assert.equal(detectAudioLanguageFromText('English dub, subtitles burned in'), 'en');
  assert.equal(detectAudioLanguageFromText('Japanese audio with English subtitles'), 'ja');
  assert.equal(detectAudioLanguageFromText('English subtitles only'), '');
  assert.equal(detectAudioLanguageFromText('ENG / Spanish burned-in subtitles'), '');
  assert.equal(detectAudioLanguageFromText('Subtitles: Japanese, English dub'), 'en');
  assert.equal(detectAudioLanguageFromText('Sub, dub and burned-in subtitles'), '');
  assert.equal(detectAudioLanguageFromText('Burned-in subtitles only'), '');
  assert.equal(detectAudioLanguageFromText('Dub'), 'en');
  assert.equal(detectAudioLanguageFromText('Sub'), 'ja');
  assert.equal(detectAudioLanguageFromText('French 5.1'), 'fr');
});

test('preferredAudioTrackIndex picks the matching non-descriptive track and respects source default', () => {
  const tracks = [
    { lang: 'ja', name: 'Japanese', default: true },
    { lang: 'en', name: 'English Audio Description', default: false },
    { lang: 'en', name: 'English', default: false },
    { lang: 'es', name: 'Español', default: false },
  ];
  assert.equal(preferredAudioTrackIndex(tracks, 'en'), 2);
  assert.equal(preferredAudioTrackIndex(tracks, 'ja'), 0);
  assert.equal(preferredAudioTrackIndex(tracks, 'es'), 3);
  assert.equal(preferredAudioTrackIndex(tracks, 'fr'), -1);
  assert.equal(preferredAudioTrackIndex(tracks, ''), -1);

  assert.equal(formatAudioTrackLabel({ lang: 'jpn', name: '' }, 0), 'Japanese');
  assert.equal(formatAudioTrackLabel({ lang: 'en', name: '5.1' }, 1), 'English (5.1)');
  assert.equal(formatAudioTrackLabel({ lang: 'en', name: 'English' }, 2), 'English');
  assert.equal(formatAudioTrackLabel({ lang: 'und', name: 'Japanese (Original)' }, 0), 'Japanese (Original)');
  assert.equal(trackAudioLanguage({ lang: 'und', name: 'Japanese (Original)' }), 'ja');
  const unlabeledTracks = [
    { lang: 'und', name: 'English subtitles only' },
    { lang: 'und', name: 'Japanese audio with English subtitles' },
  ];
  assert.equal(preferredAudioTrackIndex(unlabeledTracks, 'en'), -1);
  assert.equal(preferredAudioTrackIndex(unlabeledTracks, 'ja'), 1);
});

test('rankSources prefers matching audio language without pushing foreign direct streams behind unknown embeds', () => {
  const enDubEmbed = { url: 'https://ani.pm/embed/ani/213847/1/dub', type: 'embed', tier: 'custom-dedicated', height: 0, audioLanguages: ['en'], audioLabel: 'English Dub' };
  const jaSubEmbed = { url: 'https://ani.pm/embed/ani/213847/1/sub', type: 'embed', tier: 'custom-dedicated', height: 0, audioLanguages: ['ja'], audioLabel: 'Japanese' };
  const neutralEmbed = { url: 'https://vidfast.vc/tv/289324/1/1', type: 'embed', tier: 'custom-dedicated', height: 0 };
  const jaHls = { url: 'https://cno.to/api/s/18/tv/289324/1/1', type: 'hls', tier: 'custom-4k', height: 1080, bitrate: 8_000_000, audioLanguages: ['ja'] };
  const enHls = { url: 'https://cno.to/api/s/19/tv/289324/1/1', type: 'hls', tier: 'custom-4k', height: 1080, bitrate: 6_000_000, audioLanguages: ['en'] };
  const site = { url: 'https://cno.to/show/289324', type: 'site', height: 0 };

  assert.equal(audioMatchState(enDubEmbed, 'en'), 'match');
  assert.equal(audioMatchState(jaSubEmbed, 'en'), 'mismatch');
  assert.equal(audioMatchState(neutralEmbed, 'en'), 'unknown');

  // Preferring English: English HLS > English Dub embed > Japanese HLS > unknown embed > Japanese sub embed > site
  const englishOrder = rankSources([site, jaSubEmbed, neutralEmbed, jaHls, enDubEmbed, enHls], { preferredAudio: 'en' });
  assert.deepEqual(englishOrder.map(s => s.url), [
    enHls.url,
    enDubEmbed.url,
    jaHls.url,
    neutralEmbed.url,
    jaSubEmbed.url,
    site.url,
  ]);

  // Preferring Japanese: Japanese HLS > Japanese sub embed > English HLS > unknown embed > English dub embed > site
  const japaneseOrder = rankSources([site, enDubEmbed, neutralEmbed, enHls, jaSubEmbed, jaHls], { preferredAudio: 'ja' });
  assert.deepEqual(japaneseOrder.map(s => s.url), [
    jaHls.url,
    jaSubEmbed.url,
    enHls.url,
    neutralEmbed.url,
    enDubEmbed.url,
    site.url,
  ]);

  // Foreign-only direct stream still beats unknown embeds when no confirmed English source exists
  const frHls = { url: 'https://cdn.example/fr.m3u8', type: 'hls', height: 1080, audioLanguages: ['fr'] };
  assert.ok(audioSourceTier(frHls, 'en') < audioSourceTier(neutralEmbed, 'en'));

  // Source default ('') keeps pure kind + quality ordering (higher-bitrate jaHls ahead of enHls)
  const defaultOrder = rankSources([enDubEmbed, enHls, jaHls], { preferredAudio: '' });
  assert.deepEqual(defaultOrder.map(s => s.url), [jaHls.url, enHls.url, enDubEmbed.url]);

  // Confirmed preferred-audio dub embed beats an unknown-audio direct stream so
  // unverified anime mirrors do not hijack English Dub playback.
  const unknownDirect = { url: 'https://v7.kkphim.example/1080.m3u8', type: 'hls', height: 1080, bitrate: 4_000_000 };
  const animeOrder = rankSources([unknownDirect, jaSubEmbed, enDubEmbed], { preferredAudio: 'en' });
  assert.deepEqual(animeOrder.map(s => s.url), [enDubEmbed.url, unknownDirect.url, jaSubEmbed.url]);
  // Without an audio preference, direct still beats embed.
  assert.equal(rankSources([enDubEmbed, unknownDirect], { preferredAudio: '' })[0].url, unknownDirect.url);
});

test('webstreamAudioLanguages ignores unverified English aggregator defaults while preserving manifest and foreign audio', () => {
  assert.deepEqual(webstreamAudioLanguages({ audioLanguages: [] }, { language: 'en' }), []);
  assert.deepEqual(webstreamAudioLanguages({ audioLanguages: [] }, { language: 'English' }), []);
  assert.deepEqual(webstreamAudioLanguages({ audioLanguages: ['eng'] }, { language: 'en' }), ['en']);
  assert.deepEqual(webstreamAudioLanguages(null, { audioLanguages: ['ja', 'en'], language: 'en' }), ['ja', 'en']);
  assert.deepEqual(webstreamAudioLanguages({ audioLanguages: [] }, { language: 'Hindi' }), ['hi']);
  assert.deepEqual(webstreamAudioLanguages({ audioLanguages: [] }, { language: 'ja' }), ['ja']);
});

test('cnoAdapter expands ani.pm anime embeds into English Dub and Japanese variants and preserves server audio metadata', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href === 'https://cno.to/api/tv/289324/episode/1/1') {
      return Response.json({
        sources: [
          {
            kind: 'embed',
            label: 'Anime Player',
            url: 'https://ani.pm/embed/ani/213847/1/sub?autonext=0&episodes=0',
            note: 'Sub, dub and burned-in subtitles',
            anipm: true,
          },
          {
            kind: 'hls',
            label: 'Server 18',
            url: '/api/s/18/tv/289324/1/1',
            note: 'Japanese audio with English subtitles',
          },
          {
            kind: 'hls',
            label: 'Server 19',
            url: '/api/s/19/tv/289324/1/1',
            note: 'English dub',
            channel: 'dub',
          },
        ],
      });
    }
    if (href === 'https://cno.to/api/s/18/tv/289324/1/1' || href === 'https://cno.to/api/s/19/tv/289324/1/1') {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n/1080.m3u8', { status: 200 });
    }
    return new Response('', { status: 404 });
  });

  const resolved = await cnoAdapter.resolve({
    title: { tmdbId: 289324, title: 'Star Wars: Visions Presents - The Ninth Jedi' },
    episode: { season: 1, episode: 1 },
  });

  const dubEmbed = resolved.find(s => s.url === 'https://ani.pm/embed/ani/213847/1/dub?autonext=0&episodes=0');
  const subEmbed = resolved.find(s => s.url === 'https://ani.pm/embed/ani/213847/1/sub?autonext=0&episodes=0');
  assert.ok(dubEmbed, 'expected English dub ani.pm embed variant');
  assert.ok(subEmbed, 'expected Japanese sub ani.pm embed variant');
  assert.deepEqual(dubEmbed.audioLanguages, ['en']);
  assert.equal(dubEmbed.audioLabel, 'English Dub');
  assert.equal(dubEmbed.referer, 'https://cno.to/');
  assert.deepEqual(subEmbed.audioLanguages, ['ja']);
  assert.equal(subEmbed.audioLabel, 'Japanese');
  // Upstream returned /sub first, so Source default ('') preserves original Japanese first,
  // while preferredAudio: 'en' ranks English Dub first.
  const embeds = embedSources([], 289324, { season: 1, episode: 1 }, [subEmbed, dubEmbed]);
  assert.equal(embeds.find(s => s.url === dubEmbed.url)?.referer, 'https://cno.to/');
  assert.equal(rankSources(embeds, { preferredAudio: '' })[0].url, subEmbed.url);
  assert.equal(rankSources(embeds, { preferredAudio: 'en' })[0].url, dubEmbed.url);
  assert.equal(rankSources(embeds, { preferredAudio: 'ja' })[0].url, subEmbed.url);

  const hlsJa = resolved.find(s => s.url.includes('/api/s/18/'));
  const hlsEn = resolved.find(s => s.url.includes('/api/s/19/'));
  assert.deepEqual(hlsJa.audioLanguages, ['ja']);
  assert.equal(hlsJa.audioLabel, 'Japanese');
  assert.match(hlsJa.source, /Japanese/);
  assert.deepEqual(hlsEn.audioLanguages, ['en']);
  assert.equal(hlsEn.audioLabel, 'English Dub');
  assert.match(hlsEn.source, /English Dub/);

  // serializeSource retains audio metadata end-to-end
  const serializedDub = serializeSource(embeds.find(s => s.url === dubEmbed.url));
  assert.deepEqual(serializedDub.audioLanguages, ['en']);
  assert.equal(serializedDub.audioLabel, 'English Dub');
});

test('parseHlsMaster falls back to audio track NAME when LANGUAGE is und, and HLS relay recognizes m4a segments', () => {
  const parsed = parseHlsMaster(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="und",URI="ja.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="eng",URI="en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="aud"
video.m3u8`);
  assert.deepEqual(normalizeSourceAudioLanguages(parsed.audioLanguages), ['ja', 'en']);

  const mapped = [];
  rewritePlaylist('#EXTM3U\n#EXTINF:4.0,\nseg01.m4a', new URL('https://cdn.example/audio/en.m3u8'), (url, resource) => {
    mapped.push({ url: url.href, ...resource });
    return 'http://127.0.0.1/signed/1';
  });
  assert.deepEqual(mapped, [{ url: 'https://cdn.example/audio/seg01.m4a', kind: 'segment', format: 'm4a' }]);
});
