import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createBench } from '../tools/fixture.mjs';
import { createService } from '../src/service.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const { parameters } = fixture;
const RECYCLE = 'team-recycle';

async function boot() {
  const bench = await createBench(fixture);
  const service = await createService({ parameters });
  await service.attach(bench.addresses);
  return { bench, service };
}

test('先 B 后 A 全流程：观测、交接、第二套箱分流、手持失联恢复核对', async () => {
  const { bench, service } = await boot();
  try {
    await service.advance(17);
    const plan = service.plan({ now: 17, reservations: { mobile: 'A' } });
    assert.equal(plan.probe.atBox, 'B');
    assert.ok(plan.notes.some((n) => n.includes('预约单')));

    await service.advance(20);
    await service.advance(28);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'B', boot: 1, through: [20, 28], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(37);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'B', boot: 1, through: [28, 37], lo: 20, hi: 23, kind: 'inside' });
    await service.advance(41);

    const reportB = service.evaluate('B', { at: 41 });
    assert.equal(reportB.verdict, 'ready-full');
    assert.deepEqual(reportB.coverage.longest.window, [20, 37]);
    const reportA = service.evaluate('A', { at: 41 });
    assert.equal(reportA.verdict, 'pending');
    assert.deepEqual(reportA.coverage.longest.window, [7, 11]);
    assert.equal(reportA.excursions[0].attested, false);

    const grantB = await service.requestPickup({ box: 'B', ticket: 'qB', holder: RECYCLE, portion: 'full' });
    assert.equal(grantB.status, 'granted');
    assert.equal(service.signPickup('qB').ok, true);
    await service.inject('receiver', 'transfer', { box: 'B', ticket: 'qB', holder: RECYCLE, phase: 'received' });

    // 第二套模拟箱入站，收货方建新取货
    await service.advance(44);
    service.inbound('C');
    service.inbound('D');
    await service.inject('rack', 'place', { box: 'C', cell: 'east-2', readAt: 44, done: true });
    await service.inject('rack', 'place', { box: 'D', cell: 'east-3', readAt: 44, done: true });
    await service.inject('inspection', 'seat', { probe: 'mobile', box: 'C', depth: 'inside', insertedAt: 45, settled: false });
    const askC = await service.requestPickup({ box: 'C', ticket: 'qC1', holder: RECYCLE, portion: 'full',
      ticketMeta: { id: 'qC1', latest: 90, preferredBy: null } });
    assert.equal(askC.status, 'pending-evidence');
    await service.advance(58);
    await service.inject('inside', 'thermal', { probe: 'p4', box: 'D', boot: 1, through: [50, 58], lo: 21, hi: 26, kind: 'inside' });
    await service.advance(60);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'C', boot: 1, through: [52, 60], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(62);
    await service.inject('rack', 'place', { box: 'D', cell: 'west-3', readAt: 59, done: true });
    await service.advance(64);
    await service.inject('inside', 'thermal', { probe: 'p4', box: 'D', boot: 1, through: [60, 61], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(65);
    await service.inject('inside', 'thermal', { probe: 'p4', box: 'D', boot: 1, through: [64, 65], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(68);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'C', boot: 1, through: [60, 68], lo: 20, hi: 23, kind: 'inside' });
    assert.equal(service.triage('C', { at: 68 }).action, 'handover');
    assert.equal(service.triage('D', { at: 68 }).action, 'isolate');
    const refreshed = await service.refreshPickups();
    assert.equal(refreshed.find((r) => r.pickup.ticket === 'qC1').status, 'granted');

    // 手持失联：签已授予的实物；恢复后核对
    await service.advance(69);
    await service.isolateDevice('receiver');
    assert.equal(service.signPickup('qC1').ok, true);
    const tryZ3 = await service.requestPickup({ box: 'Z3', ticket: 'qZ9', holder: 'team-other',
      ticketMeta: { id: 'qZ9', latest: 90, preferredBy: null } });
    assert.equal(tryZ3.ok, false);
    await service.advance(70);
    await service.inject('receiver', 'transfer', { box: 'C', ticket: 'qC1', holder: RECYCLE, phase: 'received' });
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'C', boot: 1, through: [52, 60], lo: 18, hi: 25, kind: 'late-inside' });
    await service.inject('receiver', 'transfer', { box: 'Z3', ticket: 'qZ9', holder: 'team-other', phase: 'received' });
    await service.resumeDevice('receiver');
    const re = await service.reconnect('receiver');
    assert.equal(re.ingested, 2);
    const rec = await service.reconcile();
    assert.deepEqual(rec.present.map((p) => p.box).sort(), ['A', 'D']);
    const receivableA = rec.receivable.find((r) => r.box === 'A');
    assert.equal(receivableA.ok, false);
    assert.equal(rec.lateReports.length, 1);
    assert.equal(rec.lateReports[0].box, 'C');
    assert.equal(rec.rejected.length, 1);
    assert.equal(rec.rejected[0].ticket, 'qZ9');
    assert.ok(rec.grants.every((g) => g.acknowledged));
    // 旧探头的晚报没有改变 C 由回收组签收的事实
    const custodyC = service.evaluate('C', { at: 71 }).custody;
    assert.equal(custodyC.status, 'handed');
    assert.equal(custodyC.lock.holder, RECYCLE);
  } finally {
    await service.close();
    await bench.close();
  }
});

test('先 A 后 B：A 可交接，B 当次只能交存量部分', async () => {
  const { bench, service } = await boot();
  try {
    await service.advance(17);
    await service.inject('inspection', 'seat', { probe: 'mobile', box: 'A', depth: 'inside', insertedAt: 17, settled: false });
    await service.advance(31);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'A', boot: 1, through: [23, 31], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(39);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'A', boot: 1, through: [31, 39], lo: 20, hi: 23, kind: 'inside' });
    await service.advance(41);
    const reportA = service.evaluate('A', { at: 41 });
    assert.equal(reportA.verdict, 'ready-full');
    // 补测不担保完整历史：未知时段仍在披露里
    assert.ok(reportA.unknowns.some(([s, e]) => s === 11 && e === 23));
    const grantA = await service.requestPickup({ box: 'A', ticket: 'qA', holder: RECYCLE, portion: 'full' });
    assert.equal(grantA.status, 'granted');
    const reportB = service.evaluate('B', { at: 41 });
    assert.equal(reportB.verdict, 'ready-stock');
    const grantB = await service.requestPickup({ box: 'B', ticket: 'qB', holder: RECYCLE, portion: 'stock' });
    assert.equal(grantB.status, 'granted');
  } finally {
    await service.close();
    await bench.close();
  }
});
