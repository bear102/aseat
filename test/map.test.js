// The Map layout: who manages whom, what is grouped, and that nothing overlaps.
const { test } = require('node:test');
const assert = require('node:assert');
const { MAP, mapManagers, mapGroup, mapBoard, mapPlaces } = require('../src/ui/maptree');

const s = (id, o = {}) => ({ id, cwd: 'C:\\p\\app', ...o });
const tree = (list, links = {}) => Object.fromEntries(mapManagers(list, links));

test('the session that is part of most messages is the coordinator', () => {
  const links = { 'co>a': 40, 'a>co': 30, 'co>b': 10, 'b>a': 9, 'co>c': 3, 'a>d': 2 };
  assert.deepEqual(tree(['a', 'b', 'c', 'co', 'd', 'x'].map((id) => s(id)), links), { a: 'co', b: 'co', c: 'co', co: null, d: 'a', x: null });
});
test('no coordinator: nobody is put under anyone', () => {
  assert.deepEqual(tree([s('a'), s('b')], { 'a>b': 9 }), { a: null, b: null });
  assert.deepEqual(tree(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => s(id)), { 'a>b': 5, 'c>d': 5, 'e>f': 5 }), { a: null, b: null, c: null, d: null, e: null, f: null });
});
test('what the user set wins, then who started it; loops are broken', () => {
  const links = { 'co>a': 9, 'co>b': 9, 'co>c': 9 };
  assert.deepEqual(tree([s('co'), s('a', { managedBy: '' }), s('b', { managedBy: 'a', spawnedBy: 'co' }), s('c', { managedBy: 'gone' })], links), { co: null, a: null, b: 'a', c: 'co' });
  assert.deepEqual(tree([s('a'), s('b', { spawnedBy: 'a' })]), { a: null, b: 'a' });
  assert.deepEqual(tree([s('a', { managedBy: 'b' }), s('b', { managedBy: 'a' })]), { a: 'b', b: null });
  assert.equal(tree([s('co', { managedBy: 'a' }), s('a'), s('b')], { 'co>a': 9, 'co>b': 9 }).a, null);
});
test('groups: own label, worktrees by project, else the folder below the manager', () => {
  const boss = s('m', { cwd: 'C:\\ai content' });
  assert.equal(mapGroup(s('a', { cwd: 'C:\\ai content\\20 AI\\reels\\f1' }), boss), '20 AI');
  assert.equal(mapGroup(s('a', { cwd: 'C:\\ai content 2\\x' }), boss), 'x');
  assert.equal(mapGroup(s('a', { cwd: 'C:\\mail\\.claude\\worktrees\\x', repoTop: 'C:/mail/.claude/worktrees/x' })), 'mail');
  assert.equal(mapGroup(s('a', { cwd: '/root/projects/site/' })), 'site');
  assert.equal(mapGroup(s('a', { mapGroup: 'mine' })), 'mine');
});
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
test('every session gets one card inside its board, and none overlap', () => {
  for (const n of [0, 1, 2, 5, 9, 40]) {
    const list = [s('co')], links = {};
    for (let i = 0; i < n; i++) { list.push(s(`n${i}`, { cwd: `C:\\p\\${'abc'[i % 3]}`, managedBy: i % 7 === 6 ? 'n0' : undefined })); if (i % 5) links[`co>n${i}`] = i; }
    const p = mapBoard(list, links), boxes = [...p.cards.values()].map((c) => ({ ...c, w: MAP.W, h: MAP.H }));
    assert.equal(boxes.length, n + 1);
    boxes.forEach((a, i) => {
      assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= p.w && a.y + a.h <= p.h, `card outside with ${n}`);
      boxes.slice(i + 1).forEach((b) => assert.ok(!overlap(a, b), `cards overlap with ${n}`));
    });
    p.frames.forEach((a, i) => p.frames.slice(i + 1).forEach((b) => assert.ok(!overlap(a, b), 'frames overlap')));
  }
  assert.equal(mapBoard([], {}).cards.size, 0);
});
test('boards: kept where the user put them, pushed apart when they would overlap', () => {
  const boxes = [{ w: 900, h: 300, pos: [50, 40] }, { w: 400, h: 200 }, { w: 500, h: 500, pos: [100, 100] }, { w: 300, h: 900 }];
  const at = mapPlaces(boxes);
  assert.deepEqual(at[0], [50, 40]);
  const r = boxes.map((b, i) => ({ x: at[i][0], y: at[i][1], w: b.w, h: b.h }));
  r.forEach((a, i) => r.slice(i + 1).forEach((b) => assert.ok(!overlap(a, b))));
});
