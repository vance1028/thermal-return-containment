import { connectController, connectDevice } from './client.mjs';
import { createLedger } from './ledger.mjs';
import { evaluateBox } from './contract.mjs';
import { planDoubleBox } from './planner.mjs';

const RECEIVER = 'receiver';

// 本地观察与退役箱交接服务：挂在合成台架上，把一只实体箱从入站办到隔离或交给回收组。
export async function createService({ parameters, onIngest = null }) {
  const ledger = createLedger();
  const devices = new Map();
  const pickups = new Map();
  let controller = null;
  let now = 0;

  const settle = () => new Promise((done) => setTimeout(done, 15));

  function ingest(envelope) {
    if (typeof envelope.at === 'number') now = Math.max(now, envelope.at);
    const result = ledger.ingest(envelope);
    onIngest?.(envelope, result);
    return result;
  }

  function wire(dev, client) {
    client.onEvent((env) => {
      dev.lastIndex = Math.max(dev.lastIndex, env.index);
      ingest(env);
    });
    client.onClose(() => { dev.online = false; });
  }

  // 向一台设备读回断点之后的来件；请求-回应往返能保证此刻已与设备缓存拉齐，
  // 推送与读回可能重复的来件由台账按 设备#代次:序号 去重。
  async function syncDevice(dev) {
    if (!dev.online) return null;
    const history = await dev.client.request({ op: 'read', boot: dev.boot, after: dev.lastIndex });
    if (!history) return null;
    for (const env of history.events ?? []) {
      dev.lastIndex = Math.max(dev.lastIndex, env.index);
      ingest(env);
    }
    return history;
  }

  const syncAll = () => Promise.all([...devices.values()].map((dev) => syncDevice(dev)));

  async function attachDevice(id, addr) {
    const client = await connectDevice({ port: addr.port, mode: addr.mode, id });
    const dev = { id, addr, client, online: true, boot: null, lastIndex: 0 };
    devices.set(id, dev);
    wire(dev, client);
    if (addr.mode === 'udp') await client.request({ op: 'listen' });
    const hello = await client.request({ op: 'hello' });
    dev.boot = hello.boot;
    await syncDevice(dev);
    return dev;
  }

  async function attach(addresses) {
    controller = await connectController({ port: addresses.controller });
    for (const [id, addr] of Object.entries(addresses.devices)) await attachDevice(id, addr);
    return api;
  }

  // 设备恢复后重连：同一代次从断点续读；跨代次的历史不能按同一口径解释，从头另算。
  async function reconnect(id) {
    const dev = devices.get(id);
    if (!dev || dev.online) return dev;
    const client = await connectDevice({ port: dev.addr.port, mode: dev.addr.mode, id });
    dev.client = client;
    dev.online = true;
    wire(dev, client);
    if (dev.addr.mode === 'udp') await client.request({ op: 'listen' });
    const hello = await client.request({ op: 'hello' });
    const sameBoot = hello.boot === dev.boot;
    dev.boot = hello.boot;
    if (!sameBoot) dev.lastIndex = 0;
    const history = await client.request({ op: 'read', boot: dev.boot, after: sameBoot ? dev.lastIndex : 0 });
    let ingested = 0;
    if (history) {
      for (const env of history.events ?? []) {
        dev.lastIndex = Math.max(dev.lastIndex, env.index);
        if (ingest(env).added) ingested += 1;
      }
    }
    return { boot: dev.boot, gap: history?.gap ?? null, ingested };
  }

  async function advance(to) {
    const reply = await controller.call({ op: 'advance', to });
    now = Math.max(now, reply.at);
    await syncAll();
    return reply;
  }

  async function inject(device, kind, body) {
    const reply = await controller.call({ op: 'inject', device, kind, body });
    await syncAll();
    return reply;
  }

  async function isolateDevice(id) {
    const reply = await controller.call({ op: 'isolate', device: id });
    await settle();
    const dev = devices.get(id);
    if (dev) dev.online = false;
    return reply;
  }

  const resumeDevice = (id) => controller.call({ op: 'resume', device: id });

  function ticketMetaFor(box) {
    const t = parameters.tickets?.[box];
    return t ? { id: t.held, latest: t.latest, preferredBy: t.preferredBy ?? null } : null;
  }

  const pickupMetaFor = (box) => [...pickups.values()].find((p) => p.box === box)?.meta ?? null;

  function evaluate(box, { at, ticketMeta } = {}) {
    return evaluateBox(ledger, box, {
      at: at ?? now,
      ticket: ticketMeta === undefined ? ticketMetaFor(box) : ticketMeta,
      parameters,
    });
  }

  const plan = ({ at, reservations } = {}) =>
    planDoubleBox(ledger, parameters, { now: at ?? now, reservations });

  function inbound(box, at) {
    ledger.mark(box, 'inbound', at ?? now);
    return ledger.statusOf(ledger.recordOf(box));
  }

  function isolateBox(box, note) {
    ledger.mark(box, 'isolated', now, note);
  }

  // 分流：实际观测之后决定隔离、交接，还是继续观察
  function triage(box, { at } = {}) {
    const report = evaluate(box, { at });
    if (report.verdict === 'isolate') {
      isolateBox(box, report.reasons.join('；'));
      return { action: 'isolate', report };
    }
    if (report.verdict === 'ready-full') return { action: 'handover', report };
    return { action: 'observe', report };
  }

  function pushTransfer(pickup, phase, extra = {}) {
    ledger.addLocalTransfer({ box: pickup.box, ticket: pickup.ticket, holder: pickup.holder, phase, at: now, ...extra });
    pickup.history.push({ phase, at: now });
  }

  async function attemptGrant(pickup) {
    const report = evaluate(pickup.box, { ticketMeta: pickup.meta });
    const enough = pickup.portion === 'stock'
      ? report.verdict === 'ready-stock' || report.verdict === 'ready-full'
      : report.verdict === 'ready-full';
    if (!enough) {
      pickup.status = 'pending-evidence';
      return { status: pickup.status, report };
    }
    if (pickup.meta.latest !== null && pickup.meta.latest !== undefined && now > pickup.meta.latest) {
      pickup.status = 'expired';
      return { status: pickup.status, report };
    }
    const dev = devices.get(RECEIVER);
    if (!dev?.online) {
      pickup.status = 'awaiting-handheld';
      return { status: pickup.status, report };
    }
    const receipt = await dev.client.request(
      { op: 'grant-pickup', box: pickup.box, ticket: pickup.ticket, holder: pickup.holder, portion: pickup.portion },
      `grant-${pickup.ticket}`);
    if (!receipt) {
      pickup.status = 'awaiting-handheld';
      return { status: pickup.status, report };
    }
    pickup.status = 'granted';
    pushTransfer(pickup, 'granted', { evidence: report.evidence });
    return { status: 'granted', report, receipt };
  }

  // 收货方建一份新取货：先核对连续观察，证据够了才授予
  async function requestPickup({ box, ticket, holder, portion = 'full', ticketMeta }) {
    const existing = pickups.get(ticket);
    if (existing) return { ok: false, reason: `取货 ${ticket} 已存在（${existing.status}）`, pickup: existing };
    const rec = ledger.recordOf(box);
    if (rec) {
      const lock = ledger.lockOf(rec);
      if (lock) return { ok: false, reason: `${box} 已按票 ${lock.ticket} 由 ${lock.holder} 签收，只能向原柜台追证或发回` };
      if (ledger.statusOf(rec).status === 'isolated') return { ok: false, reason: `${box} 在隔离中，不能交接` };
    }
    for (const p of pickups.values()) {
      if (p.box === box && p.ticket !== ticket && !['done', 'expired'].includes(p.status)) {
        return { ok: false, reason: `${box} 已有进行中的取货 ${p.ticket}` };
      }
    }
    const meta = ticketMeta ?? ticketMetaFor(box) ?? { id: ticket, latest: null, preferredBy: null };
    const pickup = { box, ticket, holder, portion, meta, status: 'requested', history: [] };
    pickups.set(ticket, pickup);
    pushTransfer(pickup, 'requested');
    return { ok: true, pickup, ...(await attemptGrant(pickup)) };
  }

  // 手持失联期间也能签已授予的实物——这是柜台的本地动作
  function signPickup(ticket) {
    const pickup = pickups.get(ticket);
    if (!pickup || !['granted', 'signed'].includes(pickup.status)) {
      return { ok: false, reason: '只有已授予的取货能签实物' };
    }
    if (pickup.status === 'granted') {
      pickup.status = 'signed';
      pushTransfer(pickup, 'signed', {
        note: devices.get(RECEIVER)?.online ? '在线签收' : '手持失联期间签收已授予实物',
      });
    }
    return { ok: true, pickup };
  }

  async function refreshPickups() {
    const results = [];
    for (const pickup of pickups.values()) {
      if (['pending-evidence', 'awaiting-handheld'].includes(pickup.status)) {
        results.push({ pickup, ...(await attemptGrant(pickup)) });
      }
    }
    return results;
  }

  // 手持恢复后的核对：实际在库数量、仍可收到的范围、晚报与拒收都摆出来
  async function reconcile() {
    const dev = devices.get(RECEIVER);
    const readBack = dev?.online ? await syncDevice(dev) : null;
    const present = [];
    const receivable = [];
    for (const [box, rec] of ledger.allBoxes()) {
      const st = ledger.statusOf(rec);
      if (st.status === 'handed') continue;
      present.push({ box, status: st.status });
      if (st.status !== 'onsite') continue;
      const meta = pickupMetaFor(box) ?? ticketMetaFor(box);
      if (!meta) continue;
      const report = evaluate(box, { ticketMeta: meta });
      receivable.push({
        box, ticket: meta.id,
        ok: report.verdict === 'ready-full' || report.verdict === 'ready-stock',
        verdict: report.verdict, reasons: report.reasons,
      });
    }
    // 旧探头最近的晚报不能覆盖另一队的新收货：只归档追证
    const lateReports = [];
    for (const [box, rec] of ledger.allBoxes()) {
      const lock = ledger.lockOf(rec);
      if (!lock) continue;
      for (const th of rec.thermals) {
        if (th.at >= lock.at && th.at - th.through[1] > parameters.checks.upperDelay) {
          lateReports.push({ box, ref: th.ref, window: th.through,
            note: `${box} 已按票 ${lock.ticket} 由 ${lock.holder} 签收，晚报仅归档追证，不改变签收` });
        }
      }
    }
    // 授予与手持回执按设备代次核对
    const commands = await controller.call({ op: 'commands' });
    const grants = [...pickups.values()]
      .filter((p) => ['granted', 'signed'].includes(p.status))
      .map((p) => {
        const seen = commands.commands.filter(
          (c) => c.device === RECEIVER && c.request?.op === 'grant-pickup' && c.request?.ticket === p.ticket);
        return { ticket: p.ticket, box: p.box, status: p.status, acknowledged: seen.length > 0,
          boot: seen[0]?.boot ?? null, currentBoot: dev?.boot ?? null,
          stale: seen.length > 0 && dev ? seen[0].boot !== dev.boot : null };
      });
    return { now, present, receivable, lateReports, rejected: ledger.rejected(), grants,
      gap: readBack?.gap ?? null };
  }

  function status() {
    const board = [];
    for (const [box, rec] of ledger.allBoxes()) {
      const st = ledger.statusOf(rec);
      board.push({
        box, status: st.status, lock: st.lock ?? null,
        verdict: st.status === 'handed' ? null : evaluate(box, { ticketMeta: pickupMetaFor(box) ?? ticketMetaFor(box) }).verdict,
      });
    }
    return board;
  }

  const api = {
    ledger, attach, reconnect, advance, inject, isolateDevice, resumeDevice,
    evaluate, plan, inbound, triage, isolateBox, requestPickup, signPickup,
    refreshPickups, reconcile, status,
    trace: (box) => ledger.trace(box),
    now: () => now,
    pickups: () => [...pickups.values()],
    async close() {
      controller?.close();
      for (const dev of devices.values()) dev.client.close();
      await settle();
    },
  };
  return api;
}
