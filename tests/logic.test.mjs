// Run with: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignRoles } from '../js/roles.js';
import { zoneStages, zoneAt, distM, insideZone, mulberry32 } from '../js/geo.js';
import { seal, unseal, importKey, newKeyString, newRoomId } from '../js/crypto.js';

const mk = (prefs) => prefs.map((pref, i) => ({ uid: 'u' + i, pref }));
const count = (roles, r) => Object.values(roles).filter((x) => x === r).length;

test('roles: constraints hold for many random lobbies', () => {
  const rng = mulberry32(42);
  const choices = ['hunter', 'runner', 'random'];
  for (let n = 2; n <= 40; n++) {
    for (let trial = 0; trial < 50; trial++) {
      const players = mk(Array.from({ length: n }, () => choices[Math.floor(rng() * 3)]));
      const roles = assignRoles(players, rng);
      const h = count(roles, 'hunter');
      assert.ok(h >= Math.ceil(n / 10), `n=${n} needs >= ${Math.ceil(n / 10)} hunters, got ${h}`);
      assert.ok(h <= n - h, `n=${n}: hunters ${h} > runners ${n - h}`);
      assert.equal(Object.keys(roles).length, n);
    }
  }
});

test('roles: preferences honoured when possible', () => {
  const roles = assignRoles(mk(['hunter', 'runner', 'runner', 'runner']), mulberry32(1));
  assert.equal(roles.u0, 'hunter');
  assert.equal(count(roles, 'hunter'), 1);
});

test('roles: two players gives one of each', () => {
  const roles = assignRoles(mk(['runner', 'runner']), mulberry32(7));
  assert.equal(count(roles, 'hunter'), 1);
  assert.equal(count(roles, 'runner'), 1);
});

const zone = { lat: 40.7, lng: -74.0, r: 1000 };
const rules = { shrink: true, shrinkEveryMin: 10, finalRadiusM: 200 };

test('zone: no shrink returns only the starting zone', () => {
  const st = zoneStages(zone, { ...rules, shrink: false }, 0, 45 * 60000, 1);
  assert.equal(st.length, 1);
});

test('zone: each stage sits inside the previous one and ends before the hunt does', () => {
  for (let seed = 0; seed < 200; seed++) {
    const end = 60 * 60000;
    const st = zoneStages(zone, rules, 0, end, seed);
    assert.ok(st.length > 1);
    for (let i = 1; i < st.length; i++) {
      assert.ok(st[i].at < end);
      assert.ok(distM(st[i], st[i - 1]) + st[i].r <= st[i - 1].r + 0.5, `stage ${i} escapes previous`);
    }
    assert.ok(Math.abs(st.at(-1).r - 200) < 1e-6);
  }
});

test('zone: interval longer than hunt still shrinks once', () => {
  const st = zoneStages(zone, rules, 0, 5 * 60000, 3);
  assert.equal(st.length, 2);
  assert.equal(st[1].at, 2.5 * 60000);
});

test('zone: same seed gives same stages (every phone agrees)', () => {
  assert.deepEqual(zoneStages(zone, rules, 0, 3600000, 99), zoneStages(zone, rules, 0, 3600000, 99));
});

test('zoneAt picks current and next', () => {
  const st = zoneStages(zone, rules, 0, 60 * 60000, 5);
  assert.equal(zoneAt(st, -1).current, st[0]);
  assert.equal(zoneAt(st, st[1].at).current, st[1]);
  assert.equal(zoneAt(st, st[1].at - 1).next, st[1]);
});

test('geo: distance and inside checks', () => {
  const a = { lat: 0, lng: 0 };
  const b = { lat: 0, lng: 1 };
  assert.ok(Math.abs(distM(a, b) - 111195) < 50);
  assert.ok(insideZone({ lat: 40.7, lng: -74.0 }, zone));
  assert.ok(!insideZone({ lat: 40.72, lng: -74.0 }, zone));
});

test('crypto: round trip, tamper detection, wrong key', async () => {
  const k1 = await importKey(newKeyString());
  const k2 = await importKey(newKeyString());
  const sealed = await seal(k1, { lat: 1.5, lng: 2.5 });
  assert.deepEqual(await unseal(k1, sealed), { lat: 1.5, lng: 2.5 });
  assert.equal(await unseal(k2, sealed), null);
  const bad = sealed.slice(0, -2) + (sealed.endsWith('A') ? 'BB' : 'AA');
  assert.equal(await unseal(k1, bad), null);
  assert.match(newRoomId(), /^[a-z2-9]{20}$/);
});
