import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {Agent, SwarmEvent, Trace} from '../src/core/index.ts';
import {buildModel, Replay} from '../src/web/model.ts';
import {Layout} from '../src/web/layout.ts';
import {REGIONS} from '../src/web/brain.ts';

const hooks = {onBorn() {}, onAnomaly() {}};

/** One main agent, a Bash tool, and `files` files read once each, then a burst of identical failing calls. */
function session(files: number, failAt = 1000): Trace {
  const agents: Agent[] = [
    {id: 0, role: 'user', name: 'you', team: -1, parent: -1, depth: 0, born: 0},
    {id: 1, role: 'main', name: 'claude', team: 0, parent: -1, depth: 0, born: 0},
    {id: 2, role: 'tool', name: 'Bash', team: 0, parent: -1, depth: 0, born: 0},
  ];
  const events: SwarmEvent[] = agents.map(a => ({t: 0, k: 'join', a: a.id}));
  events.push({t: 10, k: 'msg', a: 0, b: 1, kind: 'prompt', tok: 50});
  for (let f = 0; f < files; f++) {
    const id = agents.length;
    agents.push({id, role: 'file', name: 'f' + f, team: -2, parent: -1, depth: 0, born: 20 + f});
    events.push({t: 20 + f, k: 'join', a: id}, {t: 21 + f, k: 'msg', a: id, b: 1, kind: 'read', tok: 100});
  }
  for (let i = 0; i < 3; i++) events.push(
    {t: failAt + i * 100, k: 'msg', a: 1, b: 2, kind: 'call', tok: 30, sig: 'same'},
    {t: failAt + i * 100 + 50, k: 'msg', a: 2, b: 1, kind: 'error', tok: 30, sig: 'same'});
  const endT = failAt + 400_000;
  events.push({t: endT - 1, k: 'msg', a: 0, b: 1, kind: 'prompt', tok: 20});
  return {arch: 'claude-code', agents, events, endT, groups: ['demo'], detect: {seizureWindow: 60_000}};
}

test('a retry loop marks its nodes, then calms down once it is over; scrubbing back restores it', () => {
  const m = buildModel(session(3), 0), loop = m.anomalies.find(a => a.type === 'seizure');
  assert.ok(loop, 'retry loop detected');
  const S = new Replay(m, hooks);
  S.advance(loop.t + 1);
  assert.ok(S.anom[1] && S.why[1] === loop, 'hot right after the loop');
  S.advance(loop.t + S.calmAfter + 1);
  assert.equal(S.anom[1], 0, 'calm after calmAfter');
  assert.equal(S.anoms.length, 1, 'still listed in the anomaly history');
  const back = new Replay(m, hooks); back.advance(loop.t + 1); // seeking back = fresh replay
  assert.ok(back.anom[1]);
});

function settle(files: number) {
  const m = buildModel(session(files), 0), S = new Replay(m, hooks), L = new Layout(m, true);
  S.advance(m.endT);
  for (let i = 0; i < m.agents.length; i++) L.place(i, -1);
  for (let k = 0; k < 600; k++) L.tick(S, m.endT);
  const ids = m.agents.filter(a => a.role === 'file').map(a => a.id), cx = REGIONS.memory.x * L.rx, cy = REGIONS.memory.y * L.ry;
  // fraction of files inside the (max-grown) memory ellipse, and the closest pair of files
  const inside = ids.filter(i => ((L.X[i] - cx) / (0.3 * 1.6 * L.rx)) ** 2 + ((L.Y[i] - cy) / (0.17 * 1.6 * L.ry)) ** 2 <= 1).length / ids.length;
  const nn = ids.map(i => Math.min(...ids.filter(j => j !== i).map(j => Math.hypot(L.X[i] - L.X[j], L.Y[i] - L.Y[j])))).sort((a, b) => a - b);
  return {L, inside, gap: nn[nn.length >> 1]};
}

test('brain layout: the memory region and the head grow so many files still fit in memory', () => {
  const small = settle(20), big = settle(300);
  assert.ok(big.L.rx > small.L.rx * 1.5, 'head scales with the number of files');
  assert.ok(small.inside > 0.9, `small: ${small.inside}`);
  assert.ok(big.inside > 0.85, `big: ${big.inside}`);
  assert.ok(big.gap > 16 && small.gap > 16, `files keep their spacing (median nearest-neighbour gap ${big.gap.toFixed(1)} / ${small.gap.toFixed(1)})`);
});

test('brain layout: a file that exists but has not been used yet still gets a position', () => {
  const t = session(3);
  t.agents.push({id: t.agents.length, role: 'file', name: 'unused', team: -2, parent: -1, depth: 0, born: 30});
  t.events.push({t: 30, k: 'join', a: t.agents.length - 1});
  const m = buildModel(t, 0), S = new Replay(m, hooks), L = new Layout(m, true);
  S.advance(m.endT);
  for (let i = 0; i < m.agents.length; i++) L.place(i, -1);
  for (let k = 0; k < 50; k++) L.tick(S, m.endT);
  for (let i = 0; i < m.agents.length; i++) assert.ok(Number.isFinite(L.X[i]) && Number.isFinite(L.Y[i]), `node ${i} has a position`);
});
