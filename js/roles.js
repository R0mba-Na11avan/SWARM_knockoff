// Team assignment. Pure function: testable in Node.
//
// Constraints: at least one hunter per 10 players, never more hunters than
// runners. Preferences are honoured where the constraints allow; "random"
// players fill whichever side needs bodies, aiming for about 1 hunter in 4.

function shuffle(arr, rng) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * @param {{uid:string, pref?:'hunter'|'runner'|'random'}[]} players
 * @param {() => number} rng
 * @returns {Record<string,'hunter'|'runner'>}
 */
export function assignRoles(players, rng = Math.random) {
  const n = players.length;
  const out = {};
  if (n === 0) return out;
  if (n === 1) {
    out[players[0].uid] = 'runner';
    return out;
  }

  const hMin = Math.max(1, Math.ceil(n / 10));
  const hMax = Math.max(1, Math.floor(n / 2));
  const clamp = (x) => Math.min(hMax, Math.max(hMin, x));

  const wantH = shuffle(players.filter((p) => p.pref === 'hunter'), rng);
  const wantR = shuffle(players.filter((p) => p.pref === 'runner'), rng);
  const rand = shuffle(players.filter((p) => p.pref !== 'hunter' && p.pref !== 'runner'), rng);

  const ideal = clamp(Math.max(1, Math.round(n / 4)));
  let target = clamp(wantH.length);
  if (target < ideal) target = clamp(Math.min(ideal, wantH.length + rand.length));

  const hunters = wantH.slice(0, target);
  const pool = [...rand, ...wantR];
  while (hunters.length < target && pool.length) hunters.push(pool.shift());

  const hunterSet = new Set(hunters.map((p) => p.uid));
  for (const p of players) out[p.uid] = hunterSet.has(p.uid) ? 'hunter' : 'runner';
  return out;
}
