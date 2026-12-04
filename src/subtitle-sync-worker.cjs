'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { estimateSync, parseSubtitleCues, sampleCues } = require('./subtitles.cjs');
const { MAX_SYNC_CUES } = require('./subtitle-limits.cjs');

const { cues, references, options } = workerData;
const boundedCues = sampleCues(cues, MAX_SYNC_CUES);
let best = null;
for (const text of references) {
  const reference = sampleCues(parseSubtitleCues(text), MAX_SYNC_CUES);
  if (reference.length < 5) continue;
  const estimate = estimateSync(boundedCues, reference, options);
  if ((estimate.confident || estimate.identityConfirmed) && (!best || estimate.dice > best.dice)) best = estimate;
}
parentPort.postMessage(best);
parentPort.close();
