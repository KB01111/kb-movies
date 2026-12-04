'use strict';

const MAX_VTT_BYTES = 4 * 1024 * 1024;
// The timing search is O(cues x offsets). Dense 20k-cue files are rare, but
// sampling keeps each reference well under a second of worker CPU while still
// covering the whole runtime for offset and frame-rate detection.
const MAX_SYNC_CUES = 1000;

async function readVttBody(response) {
  if (!response.ok || !response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_VTT_BYTES) {
        await reader.cancel().catch(() => {});
        return '';
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return /^\s*WEBVTT/i.test(text) ? text : '';
  } finally {
    reader.releaseLock();
  }
}

module.exports = { MAX_SYNC_CUES, MAX_VTT_BYTES, readVttBody };
