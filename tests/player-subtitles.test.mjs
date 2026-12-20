import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateSubtitleDelay } from '../src/ui/subtitles.js';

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
