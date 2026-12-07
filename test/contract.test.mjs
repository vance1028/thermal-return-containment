import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createLedger } from '../src/ledger.mjs';
import { evaluateBox } from '../src/contract.mjs';

const { parameters } = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

const env = (device, boot, index, at, kind, body) => ({ device, boot, index, at, kind, body });
const thermal = (device, index, at, body) => env(device, 1, index, at, 'thermal', body);
const place = (index, at, box, cell, readAt = at) => env('rack', 1, index, at, 'place', { box, cell, readAt, done: true });
const seat = (index, at, probe, box, insertedAt = at, settled = false) =>
  env('inspection', 1, index, at, 'seat', { probe, box, depth: 'inside', insertedAt, settled });

function ledgerWith(events) {
  const ledger = createLedger();
  for (const e of events) ledger.ingest(e);
  return ledger;
}

test('连续观察不足时，不能凭当前温度落在范围就全量取回', () => {
  const ledger = ledgerWith([
    place(1, 1, 'X', 'east-1'),
    thermal('inside', 1, 41, { probe: 'p1', box: 'X', boot: 1, through: [40, 41], lo: 20, hi: 22, kind: 'inside' }),
  ]);
  const report = evaluateBox(ledger, 'X', { at: 41, parameters });
  assert.notEqual(report.verdict, 'ready-full');
  assert.equal(report.coverage.sufficient, false);
  assert.equal(report.coverage.longest.length, 1);
});

test('旧探头整窗上下界与晚报共同决定既有覆盖，未知时段只披露', () => {
  const ledger = ledgerWith([
    thermal('inside', 1, 2, { probe: 'p1', box: 'A', boot: 5, through: [0, 7], lo: 18, hi: 22, kind: 'inside' }),
    place(1, 11, 'A', 'east-4'),
    thermal('inside', 2, 32, { probe: 'p1', box: 'A', boot: 5, through: [7, 11], lo: 20, hi: 22, kind: 'late-inside' }),
  ]);
  const report = evaluateBox(ledger, 'A', { at: 41, parameters });
  assert.equal(report.verdict, 'pending');
  assert.deepEqual(report.coverage.confirmed, [[7, 11]]);
  assert.deepEqual(report.unknowns, [[11, 41]]);
  assert.equal(report.excursions[0].attested, false);
  assert.ok(report.disclosures.some((d) => d.includes('晚报')));
  assert.ok(report.disclosures.some((d) => d.includes('保险范围外')));
});

test('外壳观测不能覆盖定位不明的内部样本', () => {
  const ledger = ledgerWith([
    thermal('outside', 1, 8, { probe: 'shell', box: 'M', boot: 2, through: [2, 8], lo: 20, hi: 21, kind: 'outside' }),
  ]);
  const report = evaluateBox(ledger, 'M', { at: 10, parameters });
  assert.equal(report.verdict, 'pending');
  assert.ok(report.shellNotes[0].includes('定位不明'));
});

test('定位明确的越界分流隔离；充分的新覆盖可以了结定位不明的历史越界', () => {
  const isolated = ledgerWith([
    place(1, 44, 'D', 'east-3'),
    thermal('inside', 1, 58, { probe: 'p4', box: 'D', boot: 1, through: [50, 58], lo: 21, hi: 26, kind: 'inside' }),
  ]);
  assert.equal(evaluateBox(isolated, 'D', { at: 68, parameters }).verdict, 'isolate');
  const resolved = ledgerWith([
    thermal('inside', 1, 2, { probe: 'p1', box: 'A', boot: 5, through: [0, 7], lo: 18, hi: 22, kind: 'inside' }),
    place(1, 11, 'A', 'east-4'),
    thermal('inside', 2, 39, { probe: 'p1', box: 'A', boot: 5, through: [23, 39], lo: 20, hi: 22, kind: 'inside' }),
  ]);
  assert.equal(evaluateBox(resolved, 'A', { at: 41, parameters }).verdict, 'ready-full');
});

test('覆盖窗口太旧不足以支撑交接，只能按存量处理', () => {
  const ledger = ledgerWith([
    place(1, 1, 'X', 'east-1'),
    thermal('inside', 1, 37, { probe: 'p1', box: 'X', boot: 1, through: [20, 37], lo: 20, hi: 22, kind: 'inside' }),
  ]);
  assert.equal(evaluateBox(ledger, 'X', { at: 41, parameters }).verdict, 'ready-full');
  assert.equal(evaluateBox(ledger, 'X', { at: 50, parameters }).verdict, 'ready-stock');
});

test('座位不确定期与新观测最小长度都不计入连续覆盖', () => {
  const unsettled = ledgerWith([
    seat(1, 14, 'mobile', 'B'),
    thermal('inspection', 2, 32, { probe: 'mobile', box: 'B', boot: 1, through: [16, 32], lo: 20, hi: 22, kind: 'inside' }),
  ]);
  assert.equal(evaluateBox(unsettled, 'B', { at: 40, parameters }).verdict, 'pending');
  const short = ledgerWith([
    seat(1, 14, 'mobile', 'B'),
    place(1, 15, 'B', 'west-3'),
    thermal('inspection', 2, 30, { probe: 'mobile', box: 'B', boot: 1, through: [20, 30], lo: 20, hi: 22, kind: 'inside' }),
  ]);
  const report = evaluateBox(short, 'B', { at: 40, parameters });
  assert.equal(report.verdict, 'ready-stock');
  assert.ok(report.disclosures.some((d) => d.includes('不足')));
});

test('新探头读回的区间细节能揭出整窗上下界掩盖的越界', () => {
  const coarse = ledgerWith([
    place(1, 1, 'R', 'east-1'),
    thermal('inside', 1, 40, { probe: 'p1', box: 'R', boot: 1, through: [20, 40], lo: 20, hi: 23, kind: 'inside' }),
  ]);
  assert.equal(evaluateBox(coarse, 'R', { at: 40, parameters }).verdict, 'ready-full');
  const detailed = ledgerWith([
    place(1, 1, 'R', 'east-1'),
    thermal('inside', 1, 40, { probe: 'p1', box: 'R', boot: 1, through: [20, 40], lo: 20, hi: 23, kind: 'readback',
      spans: [[20, 30, 20, 22], [30, 40, 18, 26]] }),
  ]);
  const report = evaluateBox(detailed, 'R', { at: 40, parameters });
  assert.equal(report.verdict, 'isolate');
  assert.deepEqual(report.excursions[0].window, [30, 40]);
});

test('外站观测另算，段间不连续只披露不拼接', () => {
  const ledger = ledgerWith([
    place(1, 44, 'D', 'east-3'),
    place(2, 62, 'D', 'west-3', 59),
    thermal('inside', 1, 64, { probe: 'p4', box: 'D', boot: 1, through: [60, 61], lo: 20, hi: 22, kind: 'inside' }),
    thermal('inside', 2, 65, { probe: 'p4', box: 'D', boot: 1, through: [64, 65], lo: 20, hi: 22, kind: 'inside' }),
  ]);
  const report = evaluateBox(ledger, 'D', { at: 68, parameters });
  assert.deepEqual(report.accounts.external, [[60, 61], [64, 65]]);
  assert.ok(report.disclosures.some((d) => d.includes('另算') && d.includes('不连续')));
});
