import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyze, generate, mineLibrary, seqDist, summarizeHabit, type Trace} from '../src/core/index.ts';

const count = (xs: {type: string}[]) => xs.reduce<Record<string, number>>((m, x) => (m[x.type] = (m[x.type] || 0) + 1, m), {});

test('simulator is deterministic per seed and produces a well-formed trace', () => {
  const a = generate(7), b = generate(7);
  assert.deepEqual(a, b);
  assert.ok(a.agents.length > 900 && a.agents.length <= 1000);
  for (let i = 1; i < a.events.length; i++) assert.ok(a.events[i].t >= a.events[i - 1].t, 'events sorted by time');
  for (const e of a.events) assert.ok(e.a >= 0 && e.a < a.agents.length);
  for (const ag of a.agents) if (ag.parent >= 0) assert.ok(ag.parent < ag.id, 'parents are created before children');
});

for (const arch of ['orch', 'leaderless'] as const) {
  test(`${arch}: detectors fire only when failures are injected`, () => {
    for (const seed of [7, 42, 999]) {
      const clean = analyze(generate(seed, {arch, failures: false}));
      assert.equal(clean.anomalies.length, 0, `seed ${seed} clean run has no anomalies`);
      const bad = count(analyze(generate(seed, {arch, failures: true})).anomalies);
      assert.equal(bad.runaway, 1); assert.equal(bad.seizure, 1);
      assert.ok(bad.stalled >= 1 && bad.stalled <= 4);
      if (arch === 'leaderless') assert.equal(bad.duplicate, 5); else assert.equal(bad.duplicate, undefined);
    }
  });

  test(`${arch}: similar matching recovers the 4 planted templates; exact matching fragments them`, () => {
    for (const seed of [7, 42, 999]) {
      const g = generate(seed, {arch});
      const fuzzy = analyze(g, {fuzz: 0.3}), exact = analyze(g, {fuzz: 0});
      assert.equal(fuzzy.habits.length, 4, `seed ${seed}`);
      assert.deepEqual(new Set(fuzzy.habits.map(h => h.name)),
        new Set(['coder + reviewer + tester', '4× researcher + synthesizer', 'worker + verifier', 'driver + navigator']));
      assert.ok(exact.habits.length > fuzzy.habits.length);
      const covered = (x: typeof fuzzy) => x.habits.reduce((s, h) => s + h.insts.length, 0);
      assert.ok(covered(fuzzy) > covered(exact));
    }
  });
}

test('regression: matches the prototype on seed 7 (orchestrated, failures on)', () => {
  const r = analyze(generate(7));
  assert.deepEqual(count(r.anomalies), {runaway: 1, seizure: 1, stalled: 4});
  assert.equal(r.instances.length, 207);
  assert.equal(r.habits.reduce((s, h) => s + h.insts.length, 0), 179);
  assert.equal(analyze(generate(7), {fuzz: 0}).habits.length, 12);
});

test('cross-run library separates universal habits from swarm-specific ones', () => {
  const runs = [7, 8, 9, 10, 11, 12, 13, 14].map(s => ({habits: analyze(generate(s)).habits.map(summarizeHabit)}));
  const lib = mineLibrary(runs);
  assert.equal(lib.length, 4);
  assert.deepEqual(lib.slice(0, 3).map(e => e.nRuns), [8, 8, 8]);
  const pair = lib.find(e => e.name === 'driver + navigator')!;
  assert.ok(pair.nRuns > 0 && pair.nRuns < 8, 'pair programming only appears in some swarms');
  assert.ok(lib.every(e => e.cur != null || !e.runs.has(0)));
});

test('seqDist', () => {
  assert.equal(seqDist([], []), 0);
  assert.equal(seqDist(['a', 'b'], ['a', 'b']), 0);
  assert.equal(seqDist(['a', 'b', 'c', 'd'], ['a', 'b', 'c']), 0.25);
  assert.equal(seqDist(['a'], ['b']), 1);
});

test('analyzers accept any trace, not just simulated ones', () => {
  const t: Trace = {arch: 'test', groups: ['g'], endT: 1000,
    agents: [{id: 0, role: 'root', team: -1, parent: -1, born: 0, depth: 0}, {id: 1, role: 'sub', team: 0, parent: 0, born: 10, depth: 1}],
    events: [{t: 0, k: 'join', a: 0}, {t: 10, k: 'spawn', a: 0, b: 1}, {t: 20, k: 'msg', a: 0, b: 1, kind: 'delegate', tok: 5}, {t: 50, k: 'retire', a: 1}]};
  const r = analyze(t);
  assert.equal(r.anomalies.length, 0);
  assert.equal(r.timeline.length, 4);
});
