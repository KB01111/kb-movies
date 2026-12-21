import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateSubtitleDelay, hasCuesNearTime, scoreSpeechFrame } from '../src/ui/subtitles.js';

function makeDialogueIntervals(count = 40, startAt = 2) {
  const intervals = [];
  let cursor = startAt;
  for (let i = 0; i < count; i += 1) {
    const gap = 1.1 + ((i * 7 + i * i * 3) % 11) * 0.35;
    const len = 0.9 + ((i * 5 + 2) % 7) * 0.32;
    cursor += gap;
    intervals.push([cursor, cursor + len]);
    cursor += len;
  }
  return intervals;
}

function sampleIntervals(intervals, fromSec, toSec, dtSec = 0.05, {
  speechLevel = 0.72,
  floorLevel = 0.08,
  explosions = [],
} = {}) {
  const samples = [];
  let index = 0;
  for (let time = fromSec; time <= toSec + 1e-6; time += dtSec) {
    const talking = intervals.some(([start, end]) => time >= start && time < end);
    const boom = explosions.some(([start, end]) => time >= start && time < end);
    let energy = talking
      ? speechLevel + 0.05 * Math.sin(index * 1.7)
      : floorLevel + 0.02 * Math.cos(index * 2.3);
    if (boom) energy = speechLevel * 8;
    samples.push({ time, energy });
    index += 1;
  }
  return samples;
}

test('audio fallback sync finds early and late subtitle offsets', () => {
  const speech = [
    [3.0, 4.2], [6.5, 8.0], [11.0, 11.8], [14.5, 16.0], [19.0, 20.0], [22.0, 23.4],
  ];
  const samples = [];
  for (let index = 0; index < 260; index += 1) {
    const time = index / 10;
    const talking = speech.some(([start, end]) => time >= start && time < end);
    samples.push({
      time,
      energy: talking ? 0.85 + 0.05 * Math.sin(index) : 0.08 + 0.02 * Math.cos(index),
    });
  }

  const earlyCues = speech.map(([start, end]) => ({ start: start - 2.5, end: end - 2.5 }));
  const early = estimateSubtitleDelay(samples, earlyCues, { minDelayMs: -5000, maxDelayMs: 5000, stepMs: 100 });
  assert.ok(early);
  assert.ok(Math.abs(early.delayMs - 2500) <= 150, `Expected about +2500ms, got ${early.delayMs}`);
  assert.ok(early.confidence > 0.2);

  const lateCues = speech.map(([start, end]) => ({ start: start + 2.5, end: end + 2.5 }));
  const late = estimateSubtitleDelay(samples, lateCues, { minDelayMs: -5000, maxDelayMs: 5000, stepMs: 100 });
  assert.ok(late);
  assert.ok(Math.abs(late.delayMs + 2500) <= 150, `Expected about -2500ms, got ${late.delayMs}`);
});

test('audio fallback sync ignores flat audio and empty subtitle data', () => {
  const samples = Array.from({ length: 100 }, (_, index) => ({ time: index / 10, energy: 0.5 }));
  const cues = [{ start: 1, end: 3 }, { start: 5, end: 7 }];
  assert.equal(estimateSubtitleDelay(samples, cues), null);
  const talking = samples.map((sample, index) => ({ ...sample, energy: index % 2 ? 0.9 : 0.1 }));
  assert.equal(estimateSubtitleDelay(talking, []), null);
  assert.equal(estimateSubtitleDelay([{ time: 0, energy: 1 }], cues), null);
});

test('audio sync resists loud sound-effect outliers (explosions) during silent gaps', () => {
  const speech = makeDialogueIntervals(35, 10);
  // Put two massive 8x-loud explosions inside silent gaps between lines.
  const explosions = [
    [speech[4][1] + 0.2, speech[4][1] + 1.1],
    [speech[7][1] + 0.2, speech[7][1] + 1.0],
  ];
  const samples = sampleIntervals(speech, speech[3][0] - 1, speech[9][1] + 1, 0.05, { explosions });
  const cues = speech.map(([start, end]) => ({ start: start - 4.3, end: end - 4.3 }));
  const estimate = estimateSubtitleDelay(samples, cues);
  assert.ok(estimate, 'expected estimate despite loud explosions');
  assert.ok(Math.abs(estimate.delayMs - 4300) <= 100, `Expected +4300ms, got ${estimate.delayMs}`);
});

test('audio sync detects wide recap/intro offsets (+/-35s) and refines large manual hints', () => {
  const speech = makeDialogueIntervals(60, 5);
  const windowStart = speech[18][0] - 1;
  const windowEnd = speech[24][1] + 1;
  const samples = sampleIntervals(speech, windowStart, windowEnd, 0.05);

  const earlyBy34 = speech.map(([start, end]) => ({ start: start - 34.2, end: end - 34.2 }));
  const estEarly = estimateSubtitleDelay(samples, earlyBy34);
  assert.ok(estEarly, 'expected +34.2s detection');
  assert.ok(Math.abs(estEarly.delayMs - 34200) <= 100, `Expected +34200ms, got ${estEarly.delayMs}`);

  const lateBy31 = speech.map(([start, end]) => ({ start: start + 31.6, end: end + 31.6 }));
  const estLate = estimateSubtitleDelay(samples, lateBy31);
  assert.ok(estLate, 'expected -31.6s detection');
  assert.ok(Math.abs(estLate.delayMs + 31600) <= 100, `Expected -31600ms, got ${estLate.delayMs}`);

  // Manual hint near +75s allows Auto-sync to refine an offset outside +/-45s.
  const farEarly = speech.map(([start, end]) => ({ start: start - 76.4, end: end - 76.4 }));
  const estFar = estimateSubtitleDelay(samples, farEarly, { currentDelayMs: 75000 });
  assert.ok(estFar, 'expected +76.4s detection around manual hint');
  assert.ok(Math.abs(estFar.delayMs - 76400) <= 100, `Expected +76400ms, got ${estFar.delayMs}`);
});

test('audio sync avoids jittering already-synced subtitles with lingering cues', () => {
  const speech = makeDialogueIntervals(30, 5);
  const samples = sampleIntervals(speech, speech[4][0] - 1, speech[10][1] + 1, 0.05);
  // Real subtitles often linger 0.15-0.25s after a sentence finishes.
  const cues = speech.map(([start, end]) => ({ start, end: end + 0.2 }));
  const estimate = estimateSubtitleDelay(samples, cues);
  assert.ok(estimate);
  assert.equal(estimate.delayMs, 0, `Expected 0ms for already-synced track, got ${estimate.delayMs}`);
});

test('audio sync rejects strictly periodic ambiguous patterns instead of jumping randomly', () => {
  const periodic = Array.from({ length: 40 }, (_, i) => [i * 4 + 1, i * 4 + 2.5]);
  const samples = sampleIntervals(periodic, 40, 62, 0.05);
  const shifted = periodic.map(([start, end]) => ({ start: start - 1.5, end: end - 1.5 }));
  const estimate = estimateSubtitleDelay(samples, shifted, { minDelayMs: -12000, maxDelayMs: 12000, stepMs: 100 });
  assert.equal(estimate, null, 'periodic ambiguous signal should be rejected');
});

test('audio sync handles out-of-order seeked samples and 1.5x playback spacing', () => {
  const speech = makeDialogueIntervals(50, 5);
  const sceneA = sampleIntervals(speech, speech[4][0], speech[7][1], 0.075);
  const sceneB = sampleIntervals(speech, speech[25][0], speech[28][1], 0.075);
  // Simulate user seeking backward during sampling.
  const unsorted = [...sceneB, ...sceneA];
  const cues = speech.map(([start, end]) => ({ start: start + 6.4, end: end + 6.4 }));
  const estimate = estimateSubtitleDelay(unsorted, cues);
  assert.ok(estimate);
  assert.ok(Math.abs(estimate.delayMs + 6400) <= 100, `Expected -6400ms, got ${estimate.delayMs}`);
});

test('scoreSpeechFrame favors harmonic speech over sub-bass rumble, white noise and silence', () => {
  const sampleRate = 48000;
  const fftSize = 2048;
  const binWidth = sampleRate / fftSize;
  const binCount = fftSize / 2;

  const makeBins = fillDb => new Float32Array(binCount).fill(fillDb);

  // Digital silence -> 0
  assert.equal(scoreSpeechFrame(makeBins(-Infinity), sampleRate, fftSize), 0);

  // Harmonic human speech formants around 420, 950, 1750, 2550 Hz
  const speechBins = makeBins(-85);
  for (const hz of [420, 950, 1750, 2550]) {
    const center = Math.round(hz / binWidth);
    speechBins[center] = -24;
    speechBins[center - 1] = -30;
    speechBins[center + 1] = -30;
  }
  const speechScore = scoreSpeechFrame(speechBins, sampleRate, fftSize);

  // Sub-bass explosion (60-200 Hz loud, speech band quiet)
  const bassBins = makeBins(-85);
  for (let i = Math.floor(60 / binWidth); i <= Math.ceil(200 / binWidth); i += 1) bassBins[i] = -14;
  for (let i = Math.floor(300 / binWidth); i <= Math.ceil(3400 / binWidth); i += 1) bassBins[i] = -48;
  const bassScore = scoreSpeechFrame(bassBins, sampleRate, fftSize);

  // Broadband flat noise across entire spectrum at -40 dBFS
  const noiseBins = makeBins(-40);
  const noiseScore = scoreSpeechFrame(noiseBins, sampleRate, fftSize);

  assert.ok(speechScore > 0.35, `Expected strong speech score, got ${speechScore}`);
  assert.ok(speechScore > bassScore * 2.5, `Speech (${speechScore}) should strongly exceed bass (${bassScore})`);
  assert.ok(speechScore > noiseScore * 1.4, `Speech (${speechScore}) should exceed flat noise (${noiseScore})`);
});

test('hasCuesNearTime skips opening logo silence and triggers near dialogue', () => {
  const cues = [
    { start: 65, end: 67.5 },
    { start: 69, end: 72 },
    { start: 74, end: 76.5 },
  ];
  assert.equal(hasCuesNearTime(cues, 6, 45, 3), false);
  assert.equal(hasCuesNearTime(cues, 35, 45, 3), true);
  assert.equal(hasCuesNearTime(cues, 150, 45, 3), false);
});
