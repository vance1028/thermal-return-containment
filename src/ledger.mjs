// 证据台账：所有来件按 设备#代次:序号 去重，只追加、不改写。
// 箱号保留旧装载与换位历史；已签收的箱保持锁定——只能向原柜台追证或发回，
// 重读一条旧记录、或别队再来一条新记录，都不能改变既有签收。

export function createLedger() {
  const seen = new Map();
  const boxes = new Map();
  const seats = new Map();      // probe → [seat]
  const rejected = [];
  let localSeq = 0;

  function recordOf(box) {
    if (!boxes.has(box)) {
      boxes.set(box, { box, places: [], thermals: [], seats: [], transfers: [], marks: [] });
    }
    return boxes.get(box);
  }

  function lockOf(rec) {
    let lock = null;
    for (const t of rec.transfers) {
      if (t.phase === 'received') lock = { ticket: t.ticket, holder: t.holder, ref: t.ref, at: t.at };
      else if (t.phase === 'returned' && lock && t.ticket === lock.ticket) lock = null;
    }
    return lock;
  }

  function ingest(envelope) {
    const { device, boot, index, at, kind, body } = envelope;
    const ref = `${device}#${boot}:${index}`;
    if (seen.has(ref)) return { added: false, ref };
    seen.set(ref, envelope);
    if (kind === 'thermal') {
      recordOf(body.box).thermals.push({
        ref, at, probe: body.probe, probeBoot: body.boot, kind: body.kind,
        through: [...body.through], lo: body.lo, hi: body.hi,
        spans: body.spans ? body.spans.map((s) => [...s]) : null,
      });
    } else if (kind === 'place') {
      recordOf(body.box).places.push({ ref, at, cell: body.cell, readAt: body.readAt, done: body.done });
    } else if (kind === 'seat') {
      const seat = { ref, at, probe: body.probe, box: body.box, depth: body.depth,
        insertedAt: body.insertedAt, settled: body.settled };
      if (!seats.has(body.probe)) seats.set(body.probe, []);
      seats.get(body.probe).push(seat);
      recordOf(body.box).seats.push(seat);
    } else if (kind === 'transfer') {
      const rec = recordOf(body.box);
      const lock = lockOf(rec);
      if (lock && (body.phase === 'received' || body.phase === 'granted') &&
          (body.ticket !== lock.ticket || body.holder !== lock.holder)) {
        const reason = `${body.box} 已按票 ${lock.ticket} 由 ${lock.holder} 签收，只能向原柜台追证或发回`;
        rejected.push({ ref, at, box: body.box, ticket: body.ticket, holder: body.holder, phase: body.phase, reason });
        return { added: true, ref, rejected: reason };
      }
      rec.transfers.push({ ref, at, ticket: body.ticket, holder: body.holder, phase: body.phase, source: 'device' });
    }
    return { added: true, ref };
  }

  // 柜台本地的交接事实（请求的、授予的、签出的），与设备来件分开标注来源。
  function addLocalTransfer({ box, ticket, holder, phase, at, note, evidence }) {
    const ref = `local:${++localSeq}`;
    recordOf(box).transfers.push({ ref, at, ticket, holder, phase, source: 'local', note, evidence });
    return ref;
  }

  function mark(box, type, at, note) {
    recordOf(box).marks.push({ type, at, note });
  }

  function statusOf(rec) {
    const lock = lockOf(rec);
    if (lock) return { status: 'handed', lock };
    let isolated = null;
    for (const m of rec.marks) {
      if (m.type === 'isolated') isolated = m;
      if (m.type === 'resumed') isolated = null;
    }
    if (isolated) return { status: 'isolated', note: isolated.note };
    return { status: 'onsite' };
  }

  // 追证：这只箱的全部事实，按到达时刻排列。
  function trace(box) {
    const rec = boxes.get(box);
    if (!rec) return [];
    const facts = [
      ...rec.places.map((f) => ({ ...f, kind: 'place' })),
      ...rec.thermals.map((f) => ({ ...f, kind: 'thermal' })),
      ...rec.seats.map((f) => ({ ...f, kind: 'seat' })),
      ...rec.transfers.map((f) => ({ ...f, kind: 'transfer' })),
      ...rec.marks.map((f, i) => ({ ...f, kind: 'mark', ref: `mark:${f.type}:${i}` })),
    ];
    return facts.sort((a, b) => (a.at - b.at) || String(a.ref).localeCompare(String(b.ref)));
  }

  return {
    ingest, addLocalTransfer, mark, lockOf, statusOf, trace,
    recordOf: (box) => boxes.get(box),
    seatsOf: (probe) => seats.get(probe) ?? [],
    probes: () => [...seats.keys()],
    allBoxes: () => boxes.entries(),
    rejected: () => [...rejected],
  };
}
