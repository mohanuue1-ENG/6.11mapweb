import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanRoute, haversineMeters } from '../src/services/geo.js';

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const pt = (min, lat, lng, extra = {}) => ({ latitude: lat, longitude: lng, accuracyMeters: 8, timeMs: T0 + min * 60000, gpsTimestamp: new Date(T0 + min * 60000).toISOString(), speedMps: 10, ...extra });
const DEG = 1 / 111320; // one metre in degrees of latitude

test('a stop with GPS jitter becomes one point, and the path before and after stays', () => {
  const route = [pt(0, 32.0, -96.0)];
  for (let m = 1; m <= 10; m += 1) route.push(pt(m, 32.001 + (m % 2) * 20 * DEG, -96.0 + ((m * 7) % 5) * 5 * DEG)); // 10 minutes standing, +-20 m noise
  route.push(pt(11, 32.01, -96.0));
  const out = cleanRoute(route);
  assert.equal(out[0], route[0]);
  assert.equal(out.at(-1), route.at(-1));
  const stops = out.filter((p) => p.stop);
  assert.equal(stops.length, 1);
  assert.ok(stops[0].stopSeconds >= 540);
  assert.ok(out.length <= 4, `expected a short line, got ${out.length} points`);
});

test('a GPS spike and a very inaccurate point are removed', () => {
  const route = [pt(0, 32.0, -96.0), pt(1, 32.002, -96.0), pt(2, 33.5, -96.0), pt(3, 32.004, -96.0, { accuracyMeters: 400 }), pt(4, 32.006, -96.0), pt(5, 32.008, -96.0)];
  const out = cleanRoute(route);
  assert.ok(!out.some((p) => p.latitude > 33), 'the spike is gone');
  assert.ok(!out.some((p) => p.accuracyMeters === 400), 'the inaccurate point is gone');
  assert.ok(out.length >= 4);
});

test('a real drive is kept, including the turn back', () => {
  const route = [];
  for (let m = 0; m <= 10; m += 1) route.push(pt(m, 32.0 + m * 0.003, -96.0)); // north, about 330 m a minute
  for (let m = 11; m <= 20; m += 1) route.push(pt(m, 32.03 - (m - 10) * 0.003, -96.0)); // and back
  const out = cleanRoute(route);
  assert.equal(out.length, route.length, 'moving points are not thinned');
  assert.equal(out.filter((p) => p.stop).length, 0);
});

test('short and empty routes are returned as they are', () => {
  assert.deepEqual(cleanRoute([]), []);
  const two = [pt(0, 32, -96), pt(1, 32, -96)];
  assert.equal(cleanRoute(two), two);
  assert.ok(haversineMeters(two[0], two[1]) === 0);
});
