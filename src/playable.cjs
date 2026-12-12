'use strict';

// A candidate the player can attempt immediately: a direct stream, or an embed page
// the media-discovery view can load. A provider landing page cannot identify the
// selected episode, so on its own it is not an answer.

const PLAYABLE_TYPES = new Set(['hls', 'file', 'embed']);

const isPlayableSource = source => Boolean(source?.url) && PLAYABLE_TYPES.has(source.type);

module.exports = { isPlayableSource };
