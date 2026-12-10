// Step 1a GeoFrame unit checks (08 section 8.2 geo rows).
// Run: node --experimental-strip-types scripts/probe-geo-step1a.mjs
// Exits non-zero on any failed assertion (QT-02). No browser/network needed.
import { GeoFrame, lngLatToMercator, mercatorToLngLat } from '../src/geo.ts';

const failures = [];
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}
function near(a, b, tol) {
  return Math.abs(a - b) <= tol;
}
function lngDiff(a, b) {
  let d = a - b;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

const R = 6378137;
const anchors = [
  ['Paris', 2.3522, 48.8566],
  ['Sydney', 151.2093, -33.8688],
  ['Quito', -78.4678, -0.1807],
  ['Reykjavik', -21.9426, 64.1466],
  ['Fiji', 178.4, -17.8],
];

for (const [name, lng, lat] of anchors) {
  const f = new GeoFrame(lng, lat, 7);
  check(`${name}: epoch stored`, f.epoch === 7);
  const atAnchor = f.lngLatFromGround(f.anchorGround);
  check(
    `${name}: anchor round-trip <1e-7deg`,
    near(atAnchor.lng, lng, 1e-7) && near(atAnchor.lat, lat, 1e-7),
    `got ${atAnchor.lng},${atAnchor.lat}`,
  );
  // 1 km east / north / diagonal: lnglat -> ground -> lnglat, and back.
  for (const g of [{ x: 1000, y: 0 }, { x: 0, y: 1000 }, { x: -750, y: 640 }]) {
    const ll = f.lngLatFromGround(g);
    const back = f.groundFromLngLat(ll.lng, ll.lat);
    check(
      `${name}: ground ${g.x},${g.y} round-trip <0.01m`,
      near(back.x, g.x, 0.01) && near(back.y, g.y, 0.01),
      `back ${back.x.toFixed(4)},${back.y.toFixed(4)}`,
    );
    const ll2 = f.lngLatFromGround(back);
    check(
      `${name}: lnglat round-trip <1e-7deg (${g.x},${g.y})`,
      near(lngDiff(ll2.lng, ll.lng), 0, 1e-7) && near(ll2.lat, ll.lat, 1e-7),
    );
  }
  // Known distances: 0.001deg lat = 111.319 m on the sphere; 0.001deg lng at
  // the anchor = 111.319*cos(lat) m. Both must land within 0.1%.
  const north = f.groundFromLngLat(lng, lat + 0.001);
  const expN = (R * 0.001 * Math.PI) / 180;
  check(
    `${name}: 0.001deg lat distance <0.1%`,
    Math.abs(Math.hypot(north.x, north.y) - expN) / expN < 0.001,
    `got ${Math.hypot(north.x, north.y).toFixed(3)}m want ${expN.toFixed(3)}m`,
  );
  const east = f.groundFromLngLat(lng + 0.001, lat);
  const expE = expN * Math.cos((lat * Math.PI) / 180);
  check(
    `${name}: 0.001deg lng distance <0.1%`,
    Math.abs(Math.hypot(east.x, east.y) - expE) / expE < 0.001,
    `got ${Math.hypot(east.x, east.y).toFixed(3)}m want ${expE.toFixed(3)}m`,
  );
  // Scene-local <-> ground round-trip (camera pull-up path) must be exact.
  const loc = f.sceneLocalFromGround({ x: 123.4, y: -56.7 });
  const backG = f.groundFromSceneLocal(loc.x, loc.z);
  check(
    `${name}: local<->ground exact`,
    backG.x === 123.4 && backG.y === -56.7,
    `got ${backG.x},${backG.y}`,
  );
}

// Fiji antimeridian pair: anchor just west of 180, point just east of it must
// be a short hop EAST in ground coordinates, and round-trip correctly.
{
  const f = new GeoFrame(179.99, -17.8, 3);
  const across = f.groundFromLngLat(-179.99, -17.8);
  check(
    'Fiji pair: across antimeridian is east, ~2.1km',
    across.x > 1500 && across.x < 2600 && Math.abs(across.y) < 5,
    `got ${across.x.toFixed(1)},${across.y.toFixed(3)}`,
  );
  const back = f.lngLatFromGround(across);
  check(
    'Fiji pair: round-trip <1e-7deg across wrap',
    near(lngDiff(back.lng, -179.99), 0, 1e-7) && near(back.lat, -17.8, 1e-7),
    `got ${back.lng},${back.lat}`,
  );
}

// Mercator helpers (tile boundary only): round-trip sanity at Paris.
{
  const m = lngLatToMercator(2.3522, 48.8566);
  const ll = mercatorToLngLat(m);
  check(
    'Mercator boundary round-trip <1e-9deg',
    near(ll.lng, 2.3522, 1e-9) && near(ll.lat, 48.8566, 1e-9),
    `got ${ll.lng},${ll.lat}`,
  );
}

if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL GEO CHECKS PASS');
