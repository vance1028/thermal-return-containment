import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createLedger } from '../src/ledger.mjs';
import { planDoubleBox } from '../src/planner.mjs';

const { parameters } = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

const env = (device, boot, index, at, kind, body) => ({ device, boot, index, at, kind, body });

function ledgerWith(events) {
  const ledger = createLedger();
  for (const e of events) ledger.ingest(e);
  return ledger;
}

test('来件按设备代次与序号去重，重读旧记录不改变事实', () => {
  const ledger = createLedger();
  const e = env('receiver', 5, 1, 18, 'transfer', { box: 'Z3', ticket: 'prior', holder: 'south', phase: 'received' });
  assert.equal(ledger.ingest(e).added, true);
  assert.equal(ledger.ingest(e).added, false);
  const rec = ledger.recordOf('Z3');
  assert.equal(rec.transfers.length, 1);
  assert.equal(ledger.lockOf(rec).ticket, 'prior');
});

test('已签收的箱只能追证或发回，别队新记录被拒', () => {
  const ledger = createLedger();
  ledger.ingest(env('receiver', 5, 1, 18, 'transfer', { box: 'Z3', ticket: 'prior', holder: 'south', phase: 'received' }));
  const result = ledger.ingest(env('receiver', 5, 2, 70, 'transfer', { box: 'Z3', ticket: 'qZ9', holder: 'team-other', phase: 'received' }));
  assert.ok(result.rejected);
  assert.equal(ledger.rejected().length, 1);
  assert.equal(ledger.lockOf(ledger.recordOf('Z3')).ticket, 'prior');
  ledger.ingest(env('receiver', 5, 3, 72, 'transfer', { box: 'Z3', ticket: 'prior', holder: 'south', phase: 'returned' }));
  assert.equal(ledger.lockOf(ledger.recordOf('Z3')), null);
});

test('旧探头晚报只归档，不覆盖既有签收', () => {
  const ledger = createLedger();
  ledger.ingest(env('receiver', 5, 1, 41, 'transfer', { box: 'C', ticket: 'qC1', holder: 'team-recycle', phase: 'received' }));
  ledger.ingest(env('inspection', 6, 1, 70, 'thermal',
    { probe: 'mobile', box: 'C', boot: 1, through: [52, 60], lo: 18, hi: 25, kind: 'late-inside' }));
  const rec = ledger.recordOf('C');
  assert.equal(ledger.lockOf(rec).holder, 'team-recycle');
  assert.equal(rec.thermals.length, 1);
});

test('双箱调度：顺序决定谁能当次完成，探头位置以座位来件为准', () => {
  const ledger = ledgerWith([
    env('inspection', 6, 1, 14, 'seat', { probe: 'mobile', box: 'B', depth: 'inside', insertedAt: 14, settled: false }),
  ]);
  const plan = planDoubleBox(ledger, parameters, { now: 17, reservations: { mobile: 'A' } });
  assert.equal(plan.probe.atBox, 'B');
  assert.ok(plan.notes.some((n) => n.includes('预约单')));
  const [ab, ba] = plan.branches;
  assert.deepEqual(ab.legs.map((l) => l.observe), [[23, 39], [45, 62]]);
  assert.equal(ab.legs[0].ticket.ok, true);
  assert.equal(ab.legs[1].ticket.ok, false);
  assert.deepEqual(ba.legs.map((l) => l.observe), [[20, 37], [43, 59]]);
  assert.equal(ba.legs[0].ticket.ok, true);
  assert.equal(ba.legs[1].ticket.ok, false);
  assert.equal(ba.legs[0].ticket.withinPreferred, true);
});
