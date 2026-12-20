// Pure audio-vs-cue delay estimator and spectral speech scorer used when a
// subtitle track has no timed reference track or when the viewer runs manual
// audio auto-sync.

export function mergeIntervals(cues) {
  const intervals = [];
  for (const cue of Array.isArray(cues) ? cues : []) {
    if (!cue) continue;
    const start = Number(cue.start ?? cue.startTime);
    const end = Number(cue.end ?? cue.endTime);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) intervals.push([start, end]);
  }
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1]);
    else merged.push([interval[0], interval[1]]);
  }
  return merged;
}

// Check whether a subtitle track has enough cues near the current playback
// position to make background audio correlation worthwhile (e.g. avoids
// wasting an automatic attempt during silent opening studio logos).
export function hasCuesNearTime(cues, time, radiusSec = 45, minCues = 3) {
  if (!Number.isFinite(time) || !Array.isArray(cues) || cues.length < minCues) return false;
  const low = time - Math.max(5, Number(radiusSec) || 45);
  const high = time + Math.max(5, Number(radiusSec) || 45);
  let count = 0;
  for (const cue of cues) {
    if (!cue) continue;
    const start = Number(cue.start ?? cue.startTime);
    const end = Number(cue.end ?? cue.endTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (end >= low && start <= high) {
      count += 1;
      if (count >= minCues) return true;
    }
  }
  return false;
}

// Score a single FFT frame (dBFS values from AnalyserNode.getFloatFrequencyData)
// for human speech likelihood. Suppresses low-frequency bass/explosions and
// broadband noise/hiss while preserving full dynamic range below -30 dBFS.
export function scoreSpeechFrame(dbBins, sampleRate = 48000, fftSize = 2048, playbackRate = 1) {
  if (!dbBins?.length) return 0;
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 48000;
  const size = Number(fftSize) > 0 ? Number(fftSize) : dbBins.length * 2;
  const binWidth = sr / size;
  if (!(binWidth > 0)) return 0;
  const nyquist = sr / 2;
  const rate = Math.max(0.75, Math.min(2, Number(playbackRate) || 1));

  const bandPower = (loHz, hiHz) => {
    const start = Math.max(1, Math.floor(Math.min(loHz, nyquist) / binWidth));
    const end = Math.min(dbBins.length, Math.ceil(Math.min(hiHz, nyquist) / binWidth));
    if (end <= start) return { mean: 0, geoMean: 0, count: 0 };
    let sum = 0;
    let logSum = 0;
    const count = end - start;
    for (let i = start; i < end; i += 1) {
      const raw = dbBins[i];
      const db = Number.isFinite(raw) ? Math.max(-100, Math.min(0, raw)) : -100;
      const power = 10 ** (db / 10);
      sum += power;
      logSum += Math.log(power + 1e-12);
    }
    return {
      mean: sum / count,
      geoMean: Math.exp(logSum / count),
      count,
    };
  };

  const low = bandPower(40, 240 * rate);
  const voice = bandPower(300 * rate, 3400 * rate);
  const high = bandPower(4000 * rate, 8000 * rate);
  if (!voice.count || voice.mean <= 1e-10) return 0;

  const voiceDb = 10 * Math.log10(voice.mean);
  // Map -80 dBFS..0 dBFS onto [0, 1] with headroom so loud dialogue never clips.
  const level = Math.max(0, Math.min(1, (voiceDb + 80) / 60));
  if (level <= 0) return 0;

  // Speech concentrates energy in 300-3400 Hz formants rather than sub-bass
  // rumbles or high-frequency hiss.
  const prominence = voice.mean / (voice.mean + 0.5 * low.mean + 0.6 * high.mean + 1e-12);

  // Harmonic speech formants have lower spectral flatness than broadband noise.
  const flatness = Math.max(0, Math.min(1, voice.geoMean / (voice.mean + 1e-12)));
  const harmonicWeight = 1 - 0.55 * flatness;

  return level * Math.sqrt(prominence) * harmonicWeight;
}

function percentile(sorted, fraction) {
  if (!sorted.length) return 0;
  const pos = Math.max(0, Math.min(sorted.length - 1, fraction * (sorted.length - 1)));
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (pos - low);
}

// Convert raw speech energy samples into a zero-mean, unit-variance soft-VAD
// signal that is resilient to sudden loud sound effects (explosions/gunshots).
function normalizeSpeechSignal(samples) {
  const n = samples.length;
  let meanRaw = 0;
  for (let i = 0; i < n; i += 1) meanRaw += samples[i].energy;
  meanRaw /= n;
  let varRaw = 0;
  for (let i = 0; i < n; i += 1) {
    const diff = samples[i].energy - meanRaw;
    varRaw += diff * diff;
  }
  const stdRaw = Math.sqrt(varRaw / n);
  if (!(stdRaw > 1e-6)) return null;

  const sorted = new Float64Array(n);
  for (let i = 0; i < n; i += 1) sorted[i] = samples[i].energy;
  sorted.sort();
  const floor = percentile(sorted, 0.15);
  const ceil = percentile(sorted, 0.90);
  const span = ceil - floor;

  const soft = new Float64Array(n);
  if (span > 1e-6) {
    for (let i = 0; i < n; i += 1) {
      const u = (samples[i].energy - floor) / span;
      if (u <= 0) soft[i] = 0;
      else if (u <= 1) soft[i] = u;
      else soft[i] = 1 + 0.25 * Math.tanh((u - 1) * 2);
    }
  } else {
    for (let i = 0; i < n; i += 1) soft[i] = samples[i].energy;
  }

  // Light 3-point temporal smoothing across adjacent frames (<= 180ms apart)
  // cuts single-frame FFT jitter without blurring speech onset/offset edges.
  const smoothed = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let acc = soft[i] * 0.6;
    let weight = 0.6;
    if (i > 0 && samples[i].time - samples[i - 1].time <= 0.18) {
      acc += soft[i - 1] * 0.2;
      weight += 0.2;
    }
    if (i + 1 < n && samples[i + 1].time - samples[i].time <= 0.18) {
      acc += soft[i + 1] * 0.2;
      weight += 0.2;
    }
    smoothed[i] = acc / weight;
  }

  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += smoothed[i];
  mean /= n;
  let variance = 0;
  for (let i = 0; i < n; i += 1) {
    const diff = smoothed[i] - mean;
    variance += diff * diff;
  }
  const std = Math.sqrt(variance / n);
  if (!(std > 1e-6)) return null;

  const standardized = new Float64Array(n);
  for (let i = 0; i < n; i += 1) standardized[i] = (smoothed[i] - mean) / std;
  return standardized;
}

export function estimateSubtitleDelay(samples, cues, {
  minDelayMs = -45000,
  maxDelayMs = 45000,
  stepMs = 100,
  minConfidence = 0.2,
  minZScore = 2.2,
  currentDelayMs = 0,
  preferZero = true,
} = {}) {
  const step = Math.max(10, Math.abs(Number(stepMs) || 100));
  const raw = (Array.isArray(samples) ? samples : [])
    .filter(sample => sample && Number.isFinite(sample.time) && Number.isFinite(sample.energy))
    .map(sample => ({ time: Number(sample.time), energy: Math.max(0, Number(sample.energy)) }))
    .sort((a, b) => a.time - b.time);

  // Deduplicate identical timestamps while keeping chronological order (handles seeks).
  const cleanSamples = [];
  for (const sample of raw) {
    const prev = cleanSamples[cleanSamples.length - 1];
    if (prev && Math.abs(sample.time - prev.time) < 1e-4) {
      prev.energy = Math.max(prev.energy, sample.energy);
    } else {
      cleanSamples.push(sample);
    }
  }
  const total = cleanSamples.length;
  if (total < 20) return null;

  const intervals = mergeIntervals(cues);
  if (!intervals.length) return null;

  const xVals = normalizeSpeechSignal(cleanSamples);
  if (!xVals) return null;

  const times = new Float64Array(total);
  for (let i = 0; i < total; i += 1) times[i] = cleanSamples[i].time;

  let low = Math.round(Math.min(minDelayMs, maxDelayMs) / step) * step;
  let high = Math.round(Math.max(minDelayMs, maxDelayMs) / step) * step;
  // If the viewer already shifted subtitles far beyond the default search range,
  // include a neighborhood around their current delay so Auto-sync can refine it.
  const currentHint = Number(currentDelayMs);
  if (Number.isFinite(currentHint) && Math.abs(currentHint) > 1000 && (currentHint < low || currentHint > high)) {
    low = Math.max(-120000, Math.min(low, Math.round((currentHint - 20000) / step) * step));
    high = Math.min(120000, Math.max(high, Math.round((currentHint + 20000) / step) * step));
  }

  // Pre-slice cues to the time span reachable by [low, high].
  const minCueTime = times[0] - high / 1000 - 2;
  const maxCueTime = times[total - 1] - low / 1000 + 2;
  const localIntervals = intervals.filter(([, end]) => end >= minCueTime)
    .filter(([start]) => start <= maxCueTime);
  if (!localIntervals.length) return null;

  const ivLen = localIntervals.length;
  const ivStarts = new Float64Array(ivLen);
  const ivEnds = new Float64Array(ivLen);
  for (let i = 0; i < ivLen; i += 1) {
    ivStarts[i] = localIntervals[i][0];
    ivEnds[i] = localIntervals[i][1];
  }

  const minActive = Math.max(5, Math.floor(total * 0.04));
  const minInactive = Math.max(5, Math.floor(total * 0.04));

  // O(samples + localIntervals) two-pointer pass for a single delay hypothesis.
  function evaluateDelay(delayMs) {
    const delaySec = delayMs / 1000;
    let iv = 0;
    let activeCount = 0;
    let sumXY = 0;
    let transitions = 0;
    let prevActive = -1;
    for (let s = 0; s < total; s += 1) {
      const t = times[s] - delaySec;
      while (iv < ivLen && ivEnds[iv] <= t) iv += 1;
      const active = iv < ivLen && t >= ivStarts[iv] ? 1 : 0;
      if (prevActive >= 0 && active !== prevActive) transitions += 1;
      prevActive = active;
      if (active) {
        activeCount += 1;
        sumXY += xVals[s];
      }
    }
    const inactiveCount = total - activeCount;
    if (activeCount < minActive || inactiveCount < minInactive || transitions < 2) return NaN;
    const meanY = activeCount / total;
    const varY = meanY * (1 - meanY);
    if (!(varY > 1e-9)) return NaN;
    return (sumXY / total) / Math.sqrt(varY);
  }

  const count = Math.floor((high - low) / step) + 1;
  const delays = new Int32Array(count);
  const scores = new Float64Array(count);
  let validCount = 0;
  let bestIndex = -1;
  let bestScore = -Infinity;

  for (let i = 0; i < count; i += 1) {
    const delay = low + i * step;
    delays[i] = delay;
    const score = evaluateDelay(delay);
    scores[i] = score;
    if (Number.isFinite(score)) {
      validCount += 1;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
  }

  if (bestIndex < 0 || validCount < Math.min(15, Math.ceil(count * 0.2)) || bestScore < minConfidence) {
    return null;
  }

  const bestCoarseDelay = delays[bestIndex];
  const lobeExclusionMs = Math.min(2500, Math.max(1000, Math.floor((high - low) * 0.15)));

  // Estimate background noise statistics from valid delays outside the main peak
  // lobe so a normal 2-3s dialogue correlation peak does not inflate its own noise floor.
  let bgCount = 0;
  let bgSum = 0;
  let secondBestScore = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const score = scores[i];
    if (!Number.isFinite(score)) continue;
    if (Math.abs(delays[i] - bestCoarseDelay) >= lobeExclusionMs) {
      bgCount += 1;
      bgSum += score;
      if (score > secondBestScore) secondBestScore = score;
    }
  }

  let bgMean = 0;
  let bgStd = 0;
  if (bgCount >= 10) {
    bgMean = bgSum / bgCount;
    let sq = 0;
    for (let i = 0; i < count; i += 1) {
      const score = scores[i];
      if (!Number.isFinite(score)) continue;
      if (Math.abs(delays[i] - bestCoarseDelay) >= lobeExclusionMs) {
        const diff = score - bgMean;
        sq += diff * diff;
      }
    }
    bgStd = Math.sqrt(sq / bgCount);
  } else {
    let allSum = 0;
    for (let i = 0; i < count; i += 1) {
      if (Number.isFinite(scores[i])) allSum += scores[i];
    }
    bgMean = allSum / validCount;
    let sq = 0;
    for (let i = 0; i < count; i += 1) {
      if (Number.isFinite(scores[i])) {
        const diff = scores[i] - bgMean;
        sq += diff * diff;
      }
    }
    bgStd = Math.sqrt(sq / validCount);
  }

  const zScore = bgStd > 1e-9 ? (bestScore - bgMean) / bgStd : 0;
  if (zScore < minZScore) return null;

  // Guard against ambiguous/periodic dialogue where a distant competing peak
  // scores almost as high as the best peak.
  const margin = Number.isFinite(secondBestScore) ? bestScore - Math.max(0, secondBestScore) : bestScore;
  const zeroScore = low <= 0 && high >= 0 ? evaluateDelay(0) : NaN;
  const ambiguityBand = Math.max(0.03, bestScore * 0.05);
  if (Number.isFinite(secondBestScore) && secondBestScore >= bestScore - ambiguityBand) {
    // If zero itself is tied with the best peaks, keep subtitles in place.
    if (preferZero && Number.isFinite(zeroScore) && zeroScore >= bestScore - ambiguityBand) {
      const confidence = Math.min(1, Math.max(0,
        Math.min(1, Math.max(0, (zScore - 1.5) / 3.5)) * 0.65 +
        Math.min(1, Math.max(0, zeroScore / 0.65)) * 0.35));
      return { delayMs: 0, confidence, score: zeroScore, zScore, margin };
    }
    return null;
  }

  // Require stronger evidence for very large shifts (> 20s) so wide search
  // windows catch real recap/intro offsets without jumping on weak noise.
  if (Math.abs(bestCoarseDelay) > 20000 &&
      (bestScore < Math.max(minConfidence, 0.28) || zScore < Math.max(minZScore, 3.0))) {
    return null;
  }

  // Refine up to 3 top distinct coarse local maxima on a finer grid (25ms).
  const candidatePeaks = [];
  for (let i = 0; i < count; i += 1) {
    const score = scores[i];
    if (!Number.isFinite(score) || score < bestScore * 0.85) continue;
    const prev = i > 0 ? scores[i - 1] : -Infinity;
    const next = i + 1 < count ? scores[i + 1] : -Infinity;
    if ((Number.isFinite(prev) && prev > score) || (Number.isFinite(next) && next > score)) continue;
    candidatePeaks.push({ delay: delays[i], score });
  }
  candidatePeaks.sort((a, b) => b.score - a.score);
  const topPeaks = [];
  for (const peak of candidatePeaks) {
    if (topPeaks.every(existing => Math.abs(existing.delay - peak.delay) >= 1500)) {
      topPeaks.push(peak);
      if (topPeaks.length >= 3) break;
    }
  }
  if (!topPeaks.length) topPeaks.push({ delay: bestCoarseDelay, score: bestScore });

  const fineStep = Math.min(25, Math.max(10, Math.round(step / 4)));
  let bestFineDelay = bestCoarseDelay;
  let bestFineScore = bestScore;
  let bestPeakWindow = null;

  for (const peak of topPeaks) {
    const start = Math.max(low, peak.delay - step);
    const end = Math.min(high, peak.delay + step);
    const windowDelays = [];
    const windowScores = [];
    let localBest = -Infinity;
    let localBestIdx = -1;
    for (let d = start; d <= end; d += fineStep) {
      const s = evaluateDelay(d);
      windowDelays.push(d);
      windowScores.push(s);
      if (Number.isFinite(s) && s > localBest) {
        localBest = s;
        localBestIdx = windowDelays.length - 1;
      }
    }
    if (localBestIdx >= 0 && localBest > bestFineScore + 1e-6) {
      bestFineScore = localBest;
      bestFineDelay = windowDelays[localBestIdx];
      bestPeakWindow = { delays: windowDelays, scores: windowScores, index: localBestIdx };
    } else if (!bestPeakWindow && localBestIdx >= 0 && peak.delay === bestCoarseDelay) {
      bestPeakWindow = { delays: windowDelays, scores: windowScores, index: localBestIdx };
    }
  }

  // Compute an unbiased centroid across the contiguous plateau around the peak
  // maximum instead of biasing toward zero.
  let finalDelayMs = bestFineDelay;
  if (bestPeakWindow) {
    const { delays: wd, scores: ws, index: idx } = bestPeakWindow;
    const plateauFloor = bestFineScore - 0.005;
    let left = idx;
    while (left > 0 && Number.isFinite(ws[left - 1]) && ws[left - 1] >= plateauFloor) left -= 1;
    let right = idx;
    while (right + 1 < ws.length && Number.isFinite(ws[right + 1]) && ws[right + 1] >= plateauFloor) right += 1;
    let weightedSum = 0;
    let weightTotal = 0;
    for (let i = left; i <= right; i += 1) {
      const w = Math.max(1e-4, ws[i] - plateauFloor + 0.002);
      weightedSum += wd[i] * w;
      weightTotal += w;
    }
    if (weightTotal > 0) {
      finalDelayMs = Math.round((weightedSum / weightTotal) / fineStep) * fineStep;
    }
  }

  // Avoid jittering already-synced subtitles by +/- 100-300ms when zero is
  // effectively indistinguishable from the peak.
  if (preferZero && Number.isFinite(zeroScore) &&
      Math.abs(finalDelayMs) <= 400 &&
      zeroScore >= bestFineScore - Math.max(0.015, bestFineScore * 0.025)) {
    finalDelayMs = 0;
  }

  const finalZ = bgStd > 1e-9 ? (bestFineScore - bgMean) / bgStd : zScore;
  const confidence = Math.min(1, Math.max(0,
    Math.min(1, Math.max(0, (finalZ - 1.5) / 3.5)) * 0.65 +
    Math.min(1, Math.max(0, bestFineScore / 0.65)) * 0.35));

  return {
    delayMs: finalDelayMs,
    confidence,
    score: bestFineScore,
    zScore: finalZ,
    margin,
  };
}
