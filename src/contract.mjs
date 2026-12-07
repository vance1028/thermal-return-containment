// 现场合同核对。
// 取回一只箱之前，核对的是箱内探头的连续观察，而不是看到当前温度落在范围就放行。
// 旧探头只给整窗上下界；新探头（有座位来件）可以读回区间细节，按细节核对。
// 临时换探头后读数有不确定期；外壳观测永远是旁证，定位不明的时段连旁证都不算。

const internalKind = (kind) => kind.includes('inside') || kind === 'readback';

function mergeWindows(spans) {
  const sorted = [...spans].sort((a, b) => a.s - b.s || a.e - b.e);
  const merged = [];
  for (const sp of sorted) {
    const last = merged[merged.length - 1];
    if (last && sp.s <= last.e) {
      last.e = Math.max(last.e, sp.e);
      last.spans.push(sp);
    } else {
      merged.push({ s: sp.s, e: sp.e, spans: [sp] });
    }
  }
  return merged;
}

export function evaluateBox(ledger, boxId, { at, ticket = null, parameters }) {
  const band = parameters.checks?.[`${boxId.toLowerCase()}Min`] ?? parameters.rules.syntheticBand;
  const { continuous, depthDelay } = parameters.rules;
  const { upperDelay, validNewMin } = parameters.checks;
  const settleLag = Math.max(parameters.probe.stabilize, depthDelay[1]);
  const externalCells = new Set([parameters.physical?.stationB].filter(Boolean));

  const reasons = [];
  const disclosures = [];
  const shellNotes = [];
  const evidence = [];
  const rec = ledger.recordOf(boxId);
  const emptyCoverage = { confirmed: [], longest: null, sufficient: false, fresh: false };
  if (!rec) {
    return { box: boxId, at, ticket, band, verdict: 'pending', reasons: ['没有任何来件'],
      disclosures, shellNotes, evidence, coverage: emptyCoverage, excursions: [], unknowns: [],
      accounts: { home: [], external: [], unknown: [] }, originalPeriods: [], independentFacts: [],
      custody: { status: 'onsite', lock: null } };
  }

  const places = rec.places.filter((p) => p.done).sort((a, b) => a.readAt - b.readAt);
  const cellAt = (t) => {
    let cell = null;
    for (const p of places) { if (p.readAt <= t) cell = p.cell; else break; }
    return cell;
  };

  // 座位不确定期：临时换探头后，外壳与内部读数之间有延迟
  const uncertain = (th) => rec.seats.find((s) => s.probe === th.probe && !s.settled &&
    th.through[0] < s.insertedAt + settleLag && th.through[1] > s.insertedAt);

  const internalSpans = [];
  for (const th of rec.thermals) {
    evidence.push(th.ref);
    if (!internalKind(th.kind)) {
      shellNotes.push(cellAt(th.through[0]) !== null
        ? `外壳 ${th.ref} [${th.through[0]},${th.through[1]}] 仅作旁证，不计入箱内连续覆盖`
        : `外壳 ${th.ref} [${th.through[0]},${th.through[1]}] 时段定位不明，不能覆盖内部样本`);
      continue;
    }
    if (th.at - th.through[1] > upperDelay) {
      disclosures.push(`晚报 ${th.ref}：窗口 [${th.through[0]},${th.through[1]}] 到件滞后，仍有解释价值`);
    }
    if (uncertain(th)) {
      disclosures.push(`座位不确定期 ${th.ref}：换探头后读数未稳定，不计入连续覆盖`);
      continue;
    }
    const spans = th.spans ?? [[th.through[0], th.through[1], th.lo, th.hi]];
    for (const [s, e, lo, hi] of spans) internalSpans.push({ ref: th.ref, probe: th.probe, s, e, lo, hi });
  }

  const inBand = (sp) => sp.lo >= band[0] && sp.hi <= band[1];

  // 同一探头的相邻在带段先合成一次观测；新探头的单次观测不足 validNewMin 不计入
  const byProbe = new Map();
  for (const sp of internalSpans.filter(inBand)) {
    if (!byProbe.has(sp.probe)) byProbe.set(sp.probe, []);
    byProbe.get(sp.probe).push(sp);
  }
  const validSpans = [];
  for (const [probe, spans] of byProbe) {
    for (const run of mergeWindows(spans)) {
      if (ledger.seatsOf(probe).length && run.e - run.s < validNewMin) {
        disclosures.push(`新观测 ${run.spans.map((sp) => sp.ref).join('、')} 长度 ${run.e - run.s} 不足 ${validNewMin}，不计入`);
        continue;
      }
      validSpans.push(...run.spans);
    }
  }
  const confirmed = mergeWindows(validSpans);
  const longest = confirmed.reduce((best, w) => (!best || w.e - w.s > best.e - best.s ? w : best), null);

  const excursions = internalSpans.filter((sp) => !inBand(sp)).map((sp) => ({
    window: [sp.s, sp.e], lo: sp.lo, hi: sp.hi, ref: sp.ref, attested: cellAt(sp.e) !== null,
  }));

  // 未知时段：内部来件覆盖范围里的空洞，以及最后来件到核对时刻之间
  const covered = mergeWindows(internalSpans);
  const unknowns = [];
  if (covered.length) {
    let cursor = covered[0].s;
    for (const w of covered) {
      if (w.s > cursor) unknowns.push([cursor, w.s]);
      cursor = Math.max(cursor, w.e);
    }
    if (cursor < at) unknowns.push([cursor, at]);
  }

  // 外站观测另算：按驻留边界切开后分账，段间不连续只披露不拼接
  const accounts = { home: [], external: [], unknown: [] };
  for (const w of confirmed) {
    let segments = [w];
    for (const p of places) {
      const next = [];
      for (const seg of segments) {
        if (p.readAt > seg.s && p.readAt < seg.e) next.push({ s: seg.s, e: p.readAt }, { s: p.readAt, e: seg.e });
        else next.push(seg);
      }
      segments = next;
    }
    for (const seg of segments) {
      const cell = cellAt(seg.s);
      const bucket = cell === null ? 'unknown' : externalCells.has(cell) ? 'external' : 'home';
      accounts[bucket].push([seg.s, seg.e]);
    }
  }
  if (accounts.external.length) {
    disclosures.push(`外站观测 ${accounts.external.map(([s, e]) => `[${s},${e}]`).join(' ')} 另算` +
      (accounts.external.length > 1 ? '，段间不连续' : ''));
  }

  const firstPlace = places[0]?.readAt ?? null;
  const originalPeriods = internalSpans
    .filter((sp) => !ledger.seatsOf(sp.probe).length)
    .map((sp) => ({ window: [sp.s, sp.e], lo: sp.lo, hi: sp.hi, ref: sp.ref, inBand: inBand(sp) }));
  if (firstPlace !== null) {
    const before = internalSpans.filter((sp) => sp.s < firstPlace);
    if (before.length) {
      disclosures.push(`保险范围外时段：${before.map((sp) => `${sp.ref}[${sp.s},${sp.e}]`).join('、')} ` +
        `先于首张搬筐回执（${firstPlace}），补测不追溯担保`);
    }
  }
  const independentFacts = [
    ...places.map((p) => ({ ref: p.ref, text: `搬筐回执 ${p.cell}@${p.readAt}` })),
    ...rec.seats.map((s) => ({ ref: s.ref, text: `座位 ${s.probe} 插入 ${s.insertedAt}${s.settled ? '（已稳定）' : '（未稳定）'}` })),
  ];

  const sufficient = longest !== null && longest.e - longest.s >= continuous;
  const fresh = longest !== null && longest.e >= at - upperDelay;
  const expired = ticket !== null && ticket.latest !== null && ticket.latest !== undefined && at > ticket.latest;
  const attestedExcursions = excursions.filter((e) => e.attested);

  let verdict;
  if (attestedExcursions.length && !(sufficient && fresh)) {
    verdict = 'isolate';
    reasons.push(`定位明确时段确认越界 ${attestedExcursions.map((e) => `${e.ref}[${e.window[0]},${e.window[1]}]`).join('、')}，后续连续覆盖不足，分流隔离`);
  } else if (sufficient && fresh && !expired) {
    verdict = 'ready-full';
    reasons.push(`箱内连续在带覆盖 [${longest.s},${longest.e}]（${longest.e - longest.s} ≥ ${continuous}）且到件新鲜，可交接`);
  } else if (places.length && !excursions.length && !expired) {
    verdict = 'ready-stock';
    reasons.push('搬筐回执齐备且无越界来件，可先交存量部分；连续观察不足，不能按全量交接');
  } else {
    verdict = 'pending';
    reasons.push('证据不足，继续待核');
  }
  if (!sufficient) reasons.push(`箱内连续在带覆盖不足 ${continuous}（当前最长 ${longest ? longest.e - longest.s : 0}）`);
  if (longest && !fresh) reasons.push(`连续覆盖最长窗口止于 ${longest.e}，滞后超过上限 ${upperDelay}`);
  if (expired) reasons.push(`票据 ${ticket.id} 时限 ${ticket.latest} 已过（核对时刻 ${at}）`);
  if (ticket?.preferredBy != null && at > ticket.preferredBy && verdict.startsWith('ready')) {
    disclosures.push(`已超过票据期望时限 ${ticket.preferredBy}`);
  }
  if (excursions.length && verdict !== 'isolate') {
    disclosures.push(`历史越界 ${excursions.map((e) => `${e.ref}[${e.window[0]},${e.window[1]}]`).join('、')} 仅作披露，补测不担保观测不到的完整历史`);
  }
  if (unknowns.length) {
    disclosures.push(`未知时段 ${unknowns.map(([s, e]) => `[${s},${e}]`).join(' ')} 观测不到，不予担保`);
  }

  const custody = ledger.statusOf(rec);
  return {
    box: boxId, at, ticket, band, verdict, reasons, disclosures, shellNotes, evidence,
    coverage: {
      confirmed: confirmed.map((w) => [w.s, w.e]),
      longest: longest ? { window: [longest.s, longest.e], length: longest.e - longest.s,
        sources: longest.spans.map((sp) => sp.ref) } : null,
      sufficient, fresh,
    },
    excursions, unknowns, accounts, originalPeriods, independentFacts,
    custody: { status: custody.status, lock: custody.lock ?? null },
  };
}
