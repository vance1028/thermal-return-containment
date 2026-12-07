// 完整演练：一只新的实体箱从入站办到隔离或交给回收组。
// 第一遍先给 B 接完受限的深层观察（含第二套模拟箱与手持失联恢复）；
// 第二遍复跑先给 A 保留在旧箱里的可比较区间。项目仅用于合成数据演练。
import { readFile } from 'node:fs/promises';
import { createBench } from './fixture.mjs';
import { createService } from '../src/service.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const { parameters } = fixture;
const RECYCLE = 'team-recycle';

const say = (text = '') => process.stdout.write(text + '\n');
const win = ([s, e]) => `[${s},${e}]`;

function summarize(env) {
  const b = env.body;
  if (env.kind === 'thermal') return `${b.box} ${b.kind} ${win(b.through)} lo${b.lo} hi${b.hi}（${b.probe}）`;
  if (env.kind === 'place') return `${b.box} → ${b.cell} readAt ${b.readAt}`;
  if (env.kind === 'seat') return `${b.probe} → ${b.box} 插入 ${b.insertedAt} settled=${b.settled}`;
  if (env.kind === 'transfer') return `${b.box} 票 ${b.ticket} ${b.holder} ${b.phase}`;
  return JSON.stringify(b);
}

function showReport(title, report) {
  say(`\n-- ${title} --`);
  say(`判定：${report.verdict}`);
  for (const r of report.reasons) say(`  理由：${r}`);
  if (report.coverage.longest) {
    say(`  连续覆盖：${win(report.coverage.longest.window)}（${report.coverage.longest.length}）依据 ${report.coverage.longest.sources.join('、')}`);
  }
  for (const s of report.shellNotes) say(`  外壳：${s}`);
  if (report.excursions.length) {
    say(`  越界：${report.excursions.map((e) => `${e.ref}${win(e.window)} lo${e.lo} hi${e.hi}${e.attested ? '（定位明确）' : '（定位不明）'}`).join('；')}`);
  }
  if (report.unknowns.length) say(`  未知时段：${report.unknowns.map(win).join(' ')}`);
  for (const d of report.disclosures) say(`  披露：${d}`);
}

function showPlan(plan) {
  say(`\n-- 双箱调度（现在 ${plan.now}）--`);
  say(`探头 ${plan.probe.id} 实际在 ${plan.probe.atBox}（${plan.probe.ref}，插入于 ${plan.probe.since}，${plan.probe.settled ? '已稳定' : '未稳定'}），上电窗口 ${win(plan.slot)}`);
  for (const n of plan.notes) say(`  注意：${n}`);
  for (const branch of plan.branches) {
    say(`  方案 ${branch.order.join('→')}：`);
    for (const leg of branch.legs) {
      say(`    ${leg.box}：${leg.relocated ? '换位后 ' : ''}${leg.readyAt} 就绪，观测 ${win(leg.observe)}（${leg.duration}），` +
        `票 ${leg.ticket.id}（时限 ${leg.ticket.latest}${leg.ticket.preferredBy ? `，期望 ${leg.ticket.preferredBy}` : ''}）→ ${leg.ticket.ok ? '可行' : '不可行'}`);
    }
    for (const [box, text] of Object.entries(branch.outcome)) say(`    结果 ${box}：${text}`);
  }
  for (const [box, bg] of Object.entries(plan.background)) {
    say(`  ${box} 独立事实：${bg.independent.join('；') || '无'}`);
    say(`  ${box} 原始时段：${bg.originalPeriods.join('；') || '无'}`);
  }
}

async function runBFirst() {
  say('=== 先 B 后 A：双箱申请、第二套模拟箱入站、手持失联恢复 ===');
  const bench = await createBench(fixture);
  const service = await createService({
    parameters,
    onIngest: (env, result) => {
      if (result.added === false) return;
      say(`  ← ${env.device}#${env.boot}:${env.index} ${env.kind} ${summarize(env)}${result.rejected ? `（拒收：${result.rejected}）` : ''}`);
    },
  });
  await service.attach(bench.addresses);
  try {
    await service.advance(17);
    say('\n[17] 双箱申请到达，现有材料如上');
    showPlan(service.plan({ now: 17, reservations: { mobile: 'A' } }));

    say('\n选择：先给 B 接完它受限的深层观察');
    await service.advance(20);
    await service.advance(28);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'B', boot: 1, through: [20, 28], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(37);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'B', boot: 1, through: [28, 37], lo: 20, hi: 23, kind: 'inside' });
    await service.advance(41);
    showReport('B 在 41 的合同核对（票 qB）', service.evaluate('B', { at: 41 }));
    showReport('A 在 41 的合同核对（票 qA）', service.evaluate('A', { at: 41 }));

    const grantB = await service.requestPickup({ box: 'B', ticket: 'qB', holder: RECYCLE, portion: 'full' });
    say(`\nB 的取货 qB：${grantB.status}（手持回执${grantB.receipt ? '已收到' : '无'}）`);
    service.signPickup('qB');
    await service.inject('receiver', 'transfer', { box: 'B', ticket: 'qB', holder: RECYCLE, phase: 'received' });
    say('B 已由回收组签收，箱号锁定到票 qB；A 仍在待核，后续只能依据实物与补测继续处理');

    say('\n=== 现场接好第二套模拟箱，收货方建一份新取货 ===');
    await service.advance(44);
    service.inbound('C');
    service.inbound('D');
    await service.inject('rack', 'place', { box: 'C', cell: 'east-2', readAt: 44, done: true });
    await service.inject('rack', 'place', { box: 'D', cell: 'east-3', readAt: 44, done: true });
    await service.inject('inspection', 'seat', { probe: 'mobile', box: 'C', depth: 'inside', insertedAt: 45, settled: false });
    const askC = await service.requestPickup({ box: 'C', ticket: 'qC1', holder: RECYCLE, portion: 'full',
      ticketMeta: { id: 'qC1', latest: 90, preferredBy: null } });
    say(`收货方为 C 建取货 qC1：${askC.status}（先核对连续观察，不是看到当前温度落在范围就拿走）`);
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
    const triageC = service.triage('C', { at: 68 });
    const triageD = service.triage('D', { at: 68 });
    showReport('C 分流核对', triageC.report);
    showReport('D 分流核对', triageD.report);
    say(`分流结果：C → ${triageC.action}，D → ${triageD.action}`);
    const refreshed = await service.refreshPickups();
    say(`取货刷新：${refreshed.map((r) => `${r.pickup.ticket}=${r.status}`).join('，') || '无变化'}`);

    say('\n=== 手持失联与恢复核对 ===');
    await service.advance(69);
    await service.isolateDevice('receiver');
    say('收货手持失联');
    const signed = service.signPickup('qC1');
    say(`失联期间签已授予的实物 qC1：${signed.ok ? '已签' : signed.reason}`);
    const tryZ3 = await service.requestPickup({ box: 'Z3', ticket: 'qZ9', holder: 'team-other',
      ticketMeta: { id: 'qZ9', latest: 90, preferredBy: null } });
    say(`别队申请已签收的 Z3：${tryZ3.ok ? '放行' : `拒绝——${tryZ3.reason}`}`);
    await service.advance(70);
    await service.inject('receiver', 'transfer', { box: 'C', ticket: 'qC1', holder: RECYCLE, phase: 'received' });
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'C', boot: 1, through: [52, 60], lo: 18, hi: 25, kind: 'late-inside' });
    await service.inject('receiver', 'transfer', { box: 'Z3', ticket: 'qZ9', holder: 'team-other', phase: 'received' });
    say('失联期间手持缓存了 C 的签收与一条别队对 Z3 的“签收”；旧探头关于 C 的晚报随后到达');
    await service.resumeDevice('receiver');
    const re = await service.reconnect('receiver');
    say(`手持恢复：代次 ${re.boot}，补读 ${re.ingested} 条，gap=${re.gap}`);
    const rec = await service.reconcile();
    say('\n-- 恢复后核对 --');
    say(`实际在库 ${rec.present.length} 只：${rec.present.map((p) => `${p.box}(${p.status})`).join('、') || '无'}`);
    for (const r of rec.receivable) say(`  仍可收到 ${r.box}：${r.ok ? '可以' : `不可（${r.reasons.join('；')}）`}`);
    for (const l of rec.lateReports) say(`  晚报：${l.ref} 关于 ${l.box} ${win(l.window)}——${l.note}`);
    for (const r of rec.rejected) say(`  拒收：${r.ref} ${r.box} 票 ${r.ticket}——${r.reason}`);
    for (const g of rec.grants) say(`  授予 ${g.ticket}：手持${g.acknowledged ? `已收（代次 ${g.boot}）` : '未收到'}`);
    say(`Z3 追证：${service.trace('Z3').map((f) => `${f.ref}(${f.kind}${f.phase ? `:${f.phase}` : ''})`).join('、')}`);
    say('\n最终版面：');
    for (const row of service.status()) {
      say(`  ${row.box}：${row.status}${row.verdict ? ` / ${row.verdict}` : ''}${row.lock ? `（票 ${row.lock.ticket} → ${row.lock.holder}）` : ''}`);
    }
  } finally {
    await service.close();
    await bench.close();
  }
}

async function runAFirst() {
  say('\n=== 复跑：先 A 后 B ===');
  const bench = await createBench(fixture);
  const service = await createService({ parameters });
  await service.attach(bench.addresses);
  try {
    await service.advance(17);
    showPlan(service.plan({ now: 17, reservations: { mobile: 'A' } }));
    say('\n选择：先给 A 保留在旧箱里的可比较区间（探头真正换位到 A 并重新稳定）');
    await service.inject('inspection', 'seat', { probe: 'mobile', box: 'A', depth: 'inside', insertedAt: 17, settled: false });
    await service.advance(31);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'A', boot: 1, through: [23, 31], lo: 20, hi: 22, kind: 'inside' });
    await service.advance(39);
    await service.inject('inspection', 'thermal', { probe: 'mobile', box: 'A', boot: 1, through: [31, 39], lo: 20, hi: 23, kind: 'inside' });
    await service.advance(41);
    showReport('A 在 41 的合同核对（票 qA）', service.evaluate('A', { at: 41 }));
    const grantA = await service.requestPickup({ box: 'A', ticket: 'qA', holder: RECYCLE, portion: 'full' });
    say(`A 的取货 qA：${grantA.status}`);
    service.signPickup('qA');
    await service.inject('receiver', 'transfer', { box: 'A', ticket: 'qA', holder: RECYCLE, phase: 'received' });
    say('A 已由回收组签收；补测只确认了 [23,39]，完整历史仍不予担保');
    showReport('B 在 41 的合同核对（票 qB）', service.evaluate('B', { at: 41 }));
    const grantB = await service.requestPickup({ box: 'B', ticket: 'qB', holder: RECYCLE, portion: 'stock' });
    say(`B 的存量取货 qB：${grantB.status}——深层观察排不进上电窗口，原车续用本次不支持`);
  } finally {
    await service.close();
    await bench.close();
  }
}

await runBFirst();
await runAFirst();
