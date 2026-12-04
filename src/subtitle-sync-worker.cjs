'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { estimateSync, parseSubtitleCues } = require('./subtitles.cjs');

const { cues, references, options } = workerData;
let best = null;
for (const text of references) {
  const reference = parseSubtitleCues(text);
  if (reference.length < 5) continue;
  const estimate = estimateSync(cues, reference, options);
  if ((estimate.confident || estimate.identityConfirmed) && (!best || estimate.dice > best.dice)) best = estimate;
}
parentPort.postMessage(best);
