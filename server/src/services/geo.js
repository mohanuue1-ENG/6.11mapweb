// Distance between GPS points. PRD section 14 leaves the distance method to be
// decided; this is the default: great-circle (haversine) length of the recorded
// route, after discarding unreliable points. Tune the limits below on real trips.
const EARTH_RADIUS_M = 6371008.8;

// A hole in a route: no point for more than GAP_SECONDS AND the truck is more than GAP_METRES away from the last one.
// That happens when the phone's tracking was stopped (the app closed, the battery saver) and started again somewhere else.
// The map must not join the two sides with a straight line over buildings, and that leg is not counted as distance.
export const GAP_SECONDS = 180;
export const GAP_METRES = 200;
const rad = (d) => (d * Math.PI) / 180;

export function haversineMeters(a, b) {
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

// points: [{ latitude, longitude, accuracyMeters, timeMs }] in time order.
// Returns metres, or null when there are too few usable points to say.
export function routeDistance(points, { maxAccuracyM = 100, maxSpeedMps = 55, minSegmentM = 5, minPoints = 3 } = {}) {
  // Points with poor accuracy are ignored (accuracy unknown is kept).
  const usable = points.filter((p) => p.accuracyMeters == null || p.accuracyMeters <= maxAccuracyM);
  if (usable.length < minPoints) return null;

  let total = 0;
  let prev = usable[0];
  for (let i = 1; i < usable.length; i += 1) {
    const p = usable[i];
    const seconds = (p.timeMs - prev.timeMs) / 1000;
    if (seconds <= 0) continue;
    const d = haversineMeters(prev, p);
    // Standing still: GPS jitter must not add up to fake distance.
    if (d < minSegmentM) continue;
    // A hole in the route (tracking was off): nobody knows how the truck drove it, so it is not counted.
    if (seconds > GAP_SECONDS && d > GAP_METRES) {
      prev = p;
      continue;
    }
    // A jump faster than any truck can drive is a GPS glitch: skip that leg.
    if (d / seconds <= maxSpeedMps) total += d;
    prev = p;
  }
  return Math.round(total);
}

// A route for DRAWING (the stored points are never changed). Raw GPS points wander: a truck that stands still draws a
// tangle of small zigzags, and a bad fix throws a spike across the map. This keeps the real path and removes the noise:
//   1. drops points with a poor accuracy (worse than maxAccuracyM) and points no truck could reach (faster than maxSpeedMps),
//   2. turns every stop (stayed within stopRadiusM for at least stopSeconds) into ONE point (marked stop: true),
//   3. drops points closer than minStepM to the one before, so slow creeping does not scribble.
// The first and the last point are always kept (the green start and red end).
// points: [{ latitude, longitude, accuracyMeters, timeMs, ... }] in time order.
export function cleanRoute(points, { maxAccuracyM = 100, maxSpeedMps = 55, stopRadiusM = 60, stopSeconds = 180, minStepM = 15 } = {}) {
  if (points.length <= 2) return points;
  const first = points[0];
  const last = points[points.length - 1];

  // 1. accuracy and impossible jumps
  const kept = [first];
  for (let i = 1; i < points.length - 1; i += 1) {
    const p = points[i];
    if (p.accuracyMeters != null && p.accuracyMeters > maxAccuracyM) continue;
    const prev = kept[kept.length - 1];
    const seconds = (p.timeMs - prev.timeMs) / 1000;
    if (seconds > 0 && haversineMeters(prev, p) / seconds > maxSpeedMps) continue;
    kept.push(p);
  }
  kept.push(last);

  // 2. stops become one point
  const out = [];
  let from = 0;
  const flush = (to) => {
    const slice = kept.slice(from, to + 1);
    const seconds = (kept[to].timeMs - kept[from].timeMs) / 1000;
    if (slice.length > 1 && seconds >= stopSeconds) {
      const mid = slice[0];
      out.push({
        ...mid,
        latitude: slice.reduce((s, p) => s + p.latitude, 0) / slice.length,
        longitude: slice.reduce((s, p) => s + p.longitude, 0) / slice.length,
        speedMps: 0,
        stop: true,
        stopSeconds: Math.round(seconds),
      });
    } else {
      out.push(...slice);
    }
  };
  for (let i = 1; i < kept.length; i += 1) {
    if (haversineMeters(kept[from], kept[i]) > stopRadiusM) {
      flush(i - 1);
      from = i;
    }
  }
  flush(kept.length - 1);

  // 3. no scribbling between close points
  const thin = [out[0]];
  for (let i = 1; i < out.length - 1; i += 1) {
    if (out[i].stop || haversineMeters(thin[thin.length - 1], out[i]) >= minStepM) thin.push(out[i]);
  }
  thin.push(out[out.length - 1]);

  // 4. mark where the route has a hole, so the map breaks the line there. A stop point covers a stretch of time: the hole
  // is measured from the END of that stretch.
  for (let i = 1; i < thin.length; i += 1) {
    const before = thin[i - 1];
    const beforeEnd = before.stop ? before.timeMs + before.stopSeconds * 1000 : before.timeMs;
    if ((thin[i].timeMs - beforeEnd) / 1000 > GAP_SECONDS && haversineMeters(before, thin[i]) > GAP_METRES) thin[i] = { ...thin[i], gapBefore: true };
  }
  return thin;
}
