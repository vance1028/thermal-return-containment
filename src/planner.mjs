// 双箱申请的探头调度。
// 唯一有上电读回的探头一次只能照顾一只箱；用过以后需要真正换位和重新稳定。
// 探头的实际位置以座位来件为准——预约单上写的另一位置不等于已经在那里。
// 这里只把两个顺序的方案与后果都列清楚，不替现场做决定。

export function planDoubleBox(ledger, parameters, { boxes = ['A', 'B'], now, reservations = {} }) {
  const { slot, stabilize } = parameters.probe;
  const settleLag = Math.max(stabilize, parameters.rules.depthDelay[1]);
  const durations = { [boxes[0]]: parameters.probe.forA, [boxes[1]]: parameters.probe.forB };

  let probe = null;
  let seat = null;
  for (const candidate of ledger.probes()) {
    for (const s of ledger.seatsOf(candidate)) {
      if (!seat || s.insertedAt > seat.insertedAt || (s.insertedAt === seat.insertedAt && s.at > seat.at)) {
        probe = candidate;
        seat = s;
      }
    }
  }
  const notes = [];
  if (probe && reservations[probe] && reservations[probe] !== seat.box) {
    notes.push(`预约单把 ${probe} 写在 ${reservations[probe]}，座位来件在 ${seat.box}（${seat.ref}），以来件为准`);
  }

  const tickets = {};
  for (const b of boxes) {
    const t = parameters.tickets[b];
    tickets[b] = { id: t.held, latest: t.latest, preferredBy: t.preferredBy ?? null };
  }

  function simulate(order) {
    let time = Math.max(now, slot[0]);
    let location = seat.box;
    let settledAt = seat.settled ? time : seat.insertedAt + settleLag;
    const legs = [];
    for (const box of order) {
      const relocated = location !== box;
      const readyAt = relocated ? time + settleLag : Math.max(time, settledAt);
      const observe = [readyAt, readyAt + durations[box]];
      const t = tickets[box];
      const fitsSlot = observe[1] <= slot[1];
      const withinLatest = observe[1] <= t.latest;
      const withinPreferred = t.preferredBy === null || observe[1] <= t.preferredBy;
      legs.push({
        box, relocated, readyAt, observe, duration: durations[box], fitsSlot,
        ticket: { ...t, withinLatest, withinPreferred, ok: fitsSlot && withinLatest },
      });
      time = observe[1];
      location = box;
      settledAt = time;
    }
    return legs;
  }

  const orders = [[...boxes], [...boxes].reverse()];
  const branches = orders.map((order) => {
    const legs = simulate(order);
    return {
      order,
      legs,
      outcome: Object.fromEntries(legs.map((leg) => [leg.box, leg.ticket.ok
        ? `可办交接：${leg.observe[1]} 就绪${leg.ticket.withinPreferred ? '' : `（超过期望时限 ${leg.ticket.preferredBy}）`}`
        : `本次排不进上电窗口 ${slot[0]}–${slot[1]}，只能依据实物与既有证据继续处理`])),
    };
  });

  // 独立已有的部分与原始时段，供两个结果解释时引用
  const background = {};
  for (const b of boxes) {
    const rec = ledger.recordOf(b);
    background[b] = rec ? {
      independent: [
        ...rec.places.map((p) => `${p.ref} 搬筐回执 ${p.cell}@${p.readAt}`),
        ...rec.seats.map((s) => `${s.ref} 座位 ${s.probe} 插入 ${s.insertedAt}${s.settled ? '' : '（未稳定）'}`),
      ],
      originalPeriods: rec.thermals
        .filter((th) => th.kind.includes('inside') || th.kind === 'readback')
        .map((th) => `${th.ref} [${th.through[0]},${th.through[1]}] lo${th.lo} hi${th.hi}`),
    } : { independent: [], originalPeriods: [] };
  }

  return {
    now,
    probe: probe ? { id: probe, atBox: seat.box, since: seat.insertedAt, settled: seat.settled, ref: seat.ref } : null,
    slot, settleLag, notes, tickets, branches, background,
  };
}
