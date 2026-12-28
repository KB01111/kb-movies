// Pure audio-vs-cue delay estimator used when a subtitle track has no timed
// reference track or frame-rate hint to align against.

function mergeIntervals(cues) {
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

function intervalActiveAt(intervals, time) {
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const interval = intervals[mid];
    if (time < interval[0]) high = mid - 1;
    else if (time >= interval[1]) low = mid + 1;
    else return true;
  }
  return false;
}

function lag1Autocorrelation(values) {
  const n = values.length;
  if (n < 3) return 0;
  let mean = 0;
  for (const value of values) mean += value;
  mean /= n;
  let variance = 0;
  let covariance = 0;
  for (let i = 0; i < n; i += 1) {
    const diff = values[i] - mean;
    variance += diff * diff;
    if (i > 0) covariance += diff * (values[i - 1] - mean);
  }
  if (!(variance > 1e-12)) return 0;
  return Math.max(-0.95, Math.min(0.95, covariance / variance));
}

export function estimateSubtitleDelay(samples, cues, {
  minDelayMs = -15000,
  maxDelayMs = 15000,
  stepMs = 100,
  minConfidence = 0.2,
} = {}) {
  const step = Math.max(10, Math.abs(Number(stepMs) || 100));
  const cleanSamples = (Array.isArray(samples) ? samples : [])
    .filter(sample => sample && Number.isFinite(sample.time) && Number.isFinite(sample.energy))
    .map(sample => ({ time: sample.time, energy: Math.max(0, sample.energy) }));
  if (cleanSamples.length < 20) return null;
  const intervals = mergeIntervals(cues);
  if (!intervals.length) return null;

  const meanEnergy = cleanSamples.reduce((sum, sample) => sum + sample.energy, 0) / cleanSamples.length;
  const energyStd = Math.sqrt(cleanSamples.reduce((sum, sample) => {
    const diff = sample.energy - meanEnergy;
    return sum + diff * diff;
  }, 0) / cleanSamples.length);
  if (!(energyStd > 1e-6)) return null;

  const low = Math.round(Math.min(minDelayMs, maxDelayMs) / step) * step;
  const high = Math.round(Math.max(minDelayMs, maxDelayMs) / step) * step;
  const delays = [];
  const scores = [];
  for (let delay = low; delay <= high; delay += step) {
    let activeCount = 0;
    let sumY = 0;
    let sumYY = 0;
    let sumXY = 0;
    for (const sample of cleanSamples) {
      const x = (sample.energy - meanEnergy) / energyStd;
      const active = intervalActiveAt(intervals, sample.time - delay / 1000) ? 1 : 0;
      activeCount += active;
      sumY += active;
      sumYY += active;
      sumXY += x * active;
    }
    const total = cleanSamples.length;
    const inactiveCount = total - activeCount;
    let score = 0;
    if (activeCount >= 5 && inactiveCount >= 5) {
      const meanY = sumY / total;
      const varY = sumYY / total - meanY * meanY;
      // x is standardised around zero with variance one.
      const covariance = sumXY / total;
      if (varY > 1e-9) score = covariance / Math.sqrt(varY);
    }
    delays.push(delay);
    scores.push(score);
  }
  if (!delays.length) return null;

  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < scores.length; i += 1) {
    if (scores[i] > bestScore) {
      bestScore = scores[i];
      bestIndex = i;
    }
  }
  if (bestIndex < 0 || bestScore < minConfidence) return null;

  // Treat the best correlation as a point estimate from the full sample and
  // account for every tested offset: under the null, Fisher's z is roughly
  // normal with unit variance, so the maximum over m offsets needs a threshold
  // that grows with the sample count and the number of comparisons. Audio
  // samples are autocorrelated, so inflate the variance for effective n.
  const sampleCount = cleanSamples.length;
  if (sampleCount < 20 || bestScore <= 0) return null;
  const activeAtBest = cleanSamples.map(sample =>
    intervalActiveAt(intervals, sample.time - delays[bestIndex] / 1000) ? 1 : 0);
  const rhoX = lag1Autocorrelation(cleanSamples.map(sample => sample.energy));
  const rhoY = lag1Autocorrelation(activeAtBest);
  const product = Math.max(0, rhoX * rhoY);
  const autocorrelationFactor = product > 0 ? (1 + product) / (1 - product) : 1;
  const effectiveSamples = sampleCount / autocorrelationFactor;
  if (effectiveSamples < 5) return null;
  const fisherZ = bestScore >= 1
    ? Number.POSITIVE_INFINITY
    : Math.atanh(bestScore) * Math.sqrt(effectiveSamples - 3);
  const alpha = 0.01 / Math.max(1, scores.length);
  // Two-sided tail bound for the maximum of m standard normal variables.
  const criticalZ = Math.sqrt(2 * Math.log(2 / alpha));
  if (fisherZ < criticalZ) return null;

  // Repeated dialogue patterns can create near-equal peaks; keep the smallest
  // shift in that case so already-synced subtitles stay put.
  const tolerance = bestScore * 0.01;
  let chosenIndex = bestIndex;
  for (let i = 0; i < scores.length; i += 1) {
    if (scores[i] >= bestScore - tolerance && Math.abs(delays[i]) < Math.abs(delays[chosenIndex])) {
      chosenIndex = i;
    }
  }
  return {
    delayMs: delays[chosenIndex],
    confidence: Math.min(1, Math.max(0, fisherZ / (criticalZ * 2))),
    score: bestScore,
  };
}
