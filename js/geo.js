// Pure geometry + zone schedule helpers. No DOM, no Firebase: testable in Node.

const R_EARTH = 6371000;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

/** Great-circle distance in metres between {lat,lng} points. */
export function distM(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Move a point by dx metres east and dy metres north (fine at city scale). */
export function offsetM(p, dx, dy) {
  return {
    lat: p.lat + deg(dy / R_EARTH),
    lng: p.lng + deg(dx / (R_EARTH * Math.cos(rad(p.lat)))),
  };
}

/** Small seeded PRNG so every phone computes the same shrink sequence. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build the list of zone stages for a game.
 * Stage 0 is the host's zone and applies from the start. If shrinking is on,
 * later stages kick in every `shrinkEveryMin` minutes of the hunt, ending at
 * `finalRadiusM` one interval before the hunt ends. Each new circle sits fully
 * inside the previous one, at a seeded random offset.
 *
 * @returns {{at:number, lat:number, lng:number, r:number}[]} sorted by `at`
 */
export function zoneStages(zone, rules, huntAt, endAt, seed) {
  const stages = [{ at: -Infinity, lat: zone.lat, lng: zone.lng, r: zone.r }];
  const finalR = Math.min(rules.finalRadiusM ?? zone.r, zone.r);
  if (!rules.shrink || finalR >= zone.r) return stages;

  const hunt = endAt - huntAt;
  // If the interval is longer than the hunt, shrink once at the halfway point.
  const every = Math.min(Math.max(1, rules.shrinkEveryMin || 10) * 60000, hunt / 2);
  const count = Math.max(1, Math.ceil(hunt / every) - 1);
  const rng = mulberry32(seed);

  let prev = stages[0];
  for (let i = 1; i <= count; i++) {
    const at = huntAt + i * every;
    if (at >= endAt) break;
    const r = zone.r - ((zone.r - finalR) * i) / count;
    const slack = Math.max(0, prev.r - r);
    const dist = Math.sqrt(rng()) * slack;
    const ang = rng() * 2 * Math.PI;
    const c = offsetM(prev, Math.cos(ang) * dist, Math.sin(ang) * dist);
    const stage = { at, lat: c.lat, lng: c.lng, r };
    stages.push(stage);
    prev = stage;
  }
  return stages;
}

/** Current and upcoming zone at time `now`. */
export function zoneAt(stages, now) {
  let i = 0;
  while (i + 1 < stages.length && stages[i + 1].at <= now) i++;
  return { current: stages[i], next: stages[i + 1] || null };
}

/** True when point p is inside circle z (with optional accuracy slack). */
export function insideZone(p, z, slackM = 0) {
  return distM(p, z) <= z.r + slackM;
}
