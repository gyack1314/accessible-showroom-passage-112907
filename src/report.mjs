// 把 Simulation 的运行状态整理成稳定、可序列化的桌面模拟报告（JSON），
// 并提供中文终端文本视图。CLI、HTTP 控制台与测试共用同一份报告结构。

function plainOccupants(list) {
  return list.map((o) => ({
    visitorId: o.visitorId,
    status: o.status,
    sources: o.sources,
    since: o.since,
    updatedAt: o.updatedAt,
    handoff: o.handoff ? { ...o.handoff } : null,
  }));
}

/** 抽象 id -> 值守员可读的中文位置名（资料未给 label 时的约定回退）。 */
export function zhDoor(id) {
  if (!id) return '未知门';
  if (/front/i.test(id)) return '前门';
  if (/back|rear/i.test(id)) return '后门';
  if (/side/i.test(id)) return '侧门';
  return id;
}

export function zhArea(id) {
  if (!id) return '未知区域';
  if (/mid|middle|vestibule|between/i.test(id)) return '两门之间中段';
  if (/wait|waiting|lounge|lobby|rest/i.test(id)) return '独立等待区';
  return id;
}

function summarizeCheck(check) {
  // 报告里只保留决策需要的字段，避免把内部结构原样外泄。
  return check;
}

/** 生成给值守员看的中文结论（确定性，无随机/时钟）。 */
export function buildBriefing(report) {
  const lines = [];
  const byVisitor = new Map();
  for (const app of report.applications) {
    if (!byVisitor.has(app.visitorId)) byVisitor.set(app.visitorId, []);
    byVisitor.get(app.visitorId).push(app);
  }

  for (const dep of report.situation.trueDepartures) {
    lines.push(`✅ ${dep.visitorId} 已于 t=${dep.at} 经 ${dep.door} 门真正离场（证据：${dep.evidence}），占用已释放。`);
  }
  for (const e of report.exitReports) {
    if (e.generation === 'stale') {
      lines.push(`⚠️ t=${e.at} 收到旧 boot(${e.source}) 的退出报告（${e.visitorId} 经 ${e.door}）：仅与通行者 ${e.visitorId} 对账归档，未据此清空中段。`);
    }
    if (e.status === 'inconsistent-held') {
      lines.push(`⛔ t=${e.at} ${e.visitorId} 的退出报告（${e.door}）与已核实方向不一致，已挂起并要求现场确认。`);
    }
  }
  for (const h of report.handover) {
    const dc = h.directionChange;
    if (dc && dc.directional) {
      if (dc.compatible) {
        lines.push(`🤝 t=${h.at} ${h.visitorId} 已由${h.officerName}实际接手，方向改为「${dc.direction === 'return' ? '退回 ' + dc.targetDoor : '继续走向 ' + dc.targetDoor}」（路线 ${dc.routeId}），门槛/门态/占用核验通过。`);
      } else {
        lines.push(`⛔ t=${h.at} ${h.visitorId} 接手后的改向「${h.target}」未通过兼容核验：${dc.blockers.map((b) => b.message).join('；')}`);
      }
    } else {
      lines.push(`🤝 t=${h.at} ${h.visitorId} 已由${h.officerName}实际接手。`);
    }
  }
  for (const sc of report.siteConfirmations) {
    if (sc.status === 'pending') {
      lines.push(`🔎 区域 ${sc.areaId} 需要现场确认（${sc.reason}）；在此之前经过该区域的路线排队，不重合路线可继续办理。`);
    }
  }
  for (const wa of report.waitingAreas) {
    if (wa.arrangements.length) {
      const names = wa.arrangements.map((a) => `${a.visitorId}(${a.routeId}/${a.status})`).join('、');
      lines.push(`🪑 独立等待区 ${wa.areaId}：容量 ${wa.capacity}，当前占用 ${wa.occupiedCount}，剩余 ${wa.remaining}；可安排：${names}。`);
    }
  }
  for (const action of report.situation.nextActions) lines.push('➡️ ' + action);
  return lines;
}

export function buildReport(sim, meta = {}) {
  const occupancy = sim.occupancySnapshot();

  const areas = [...sim.areas.values()].map((area) => {
    const occupants = plainOccupants(sim.occupantsOfArea(area.id));
    return {
      id: area.id, label: area.label, capacity: area.capacity, width: area.width,
      waiting: Boolean(area.waiting),
      occupants, occupiedCount: occupants.length,
      remaining: Math.max(0, area.capacity - occupants.length),
    };
  });

  const doors = [...sim.doors.values()].map((d) => ({ ...d }));
  const routes = [...sim.routes.values()].map((r) => ({ ...r }));
  const visitors = [...sim.visitors.values()].map((v) => ({
    ...v,
    activePassageId: sim.activePassageByVisitor.get(v.id) ?? null,
  }));
  const staff = [...sim.staff.values()].map((s) => ({ ...s }));
  const mats = [...sim.mats.values()].map((m) => ({
    id: m.id, regions: [...m.regions], health: m.health, active: m.active,
    activeVisitor: m.activeVisitor, last: m.last ? { ...m.last } : null,
  }));

  const applications = sim.applications.map((app) => ({
    id: app.id,
    visitorId: app.visitorId,
    routeId: app.routeId,
    requestedAt: app.requestedAt,
    source: app.source,
    note: app.note,
    status: app.status,
    entryReady: app.entryReady,
    throughReady: app.throughReady,
    boundPassageId: app.boundPassageId,
    redirectedFrom: app.redirectedFrom ?? null,
    queueAreas: [...app.queueAreas],
    blockers: app.blockers ?? [],
    entryBlockers: app.entryBlockers ?? [],
    assessment: app.assessment ? {
      routeId: app.assessment.routeId,
      visitorId: app.assessment.visitorId,
      at: app.assessment.at,
      need: app.assessment.need,
      entryReady: app.assessment.entryReady,
      fullReady: app.assessment.fullReady,
      feasible: app.assessment.feasible,
      checks: app.assessment.checks.map(summarizeCheck),
    } : null,
  }));

  const passages = [...sim.passages.values()].map((p) => ({
    ...p,
    staleExitReports: [...p.staleExitReports],
    fieldReports: [...(p.fieldReports ?? [])],
  }));

  const handover = sim.handoverRecords.map((h) => ({
    ...h,
    directionChange: h.directionChange ? {
      directional: h.directionChange.directional,
      compatible: h.directionChange.compatible,
      at: h.directionChange.at,
      visitorId: h.directionChange.visitorId,
      target: h.directionChange.target,
      basis: h.directionChange.basis ?? null,
      direction: h.directionChange.direction ?? null,
      targetDoor: h.directionChange.targetDoor ?? null,
      routeId: h.directionChange.routeId ?? null,
      entryReady: h.directionChange.entryReady ?? null,
      fullReady: h.directionChange.fullReady ?? null,
      blockers: h.directionChange.blockers ?? [],
    } : null,
  }));

  const exitReports = sim.exitReports.map((e) => ({ ...e }));
  const fieldReports = sim.fieldReports.map((f) => ({ ...f }));
  const siteConfirmations = sim.siteChecks.map((c) => ({ ...c }));
  const sensorOutages = sim.sensorOutages.map((o) => ({ ...o, mats: [...o.mats] }));

  // 等待区安排：路线覆盖等待区的申请 + 当前占用。
  const waitingAreas = areas.filter((a) => a.waiting).map((area) => {
    const arrangements = applications
      .filter((app) => sim.routes.get(app.routeId)?.areas.includes(area.id))
      .map((app) => ({
        appId: app.id, visitorId: app.visitorId, routeId: app.routeId,
        status: app.status, entryReady: app.entryReady, throughReady: app.throughReady,
        blockers: app.entryBlockers,
        visitorNeed: sim.visitors.get(app.visitorId)?.need ?? null,
        widthFits: area.width >= (sim.visitors.get(app.visitorId)?.need ?? 0),
      }));
    return {
      areaId: area.id, label: area.label, capacity: area.capacity, width: area.width,
      occupiedCount: area.occupiedCount, occupants: area.occupants, remaining: area.remaining,
      arrangements,
    };
  });

  const activePassages = passages.filter((p) => p.status !== 'completed');
  const trueDepartures = passages
    .filter((p) => p.status === 'completed' && p.actualExitAt !== null)
    .map((p) => ({
      visitorId: p.visitorId, passageId: p.id, at: p.actualExitAt,
      door: p.exit?.door ?? null, evidence: p.exit?.evidence ?? null,
      entryDoor: p.entryDoor, enteredAt: p.enteredAt,
    }));

  // 当前仍在登记/在途访客的可走方向（终态视角的路线就绪度）。
  const routeReadiness = applications
    .filter((app) => !['completed', 'cancelled'].includes(app.status))
    .map((app) => {
      const route = sim.routes.get(app.routeId);
      const assessment = sim.evaluateRoute(app.routeId, app.visitorId, sim.now);
      return {
        appId: app.id, visitorId: app.visitorId, routeId: app.routeId,
        routeDoors: route.doors, routeAreas: route.areas,
        applicationStatus: app.status,
        entryReady: assessment.entryReady, fullReady: assessment.fullReady,
        blockers: assessment.blockers,
        nextDoor: route.doors[0], exitDoor: route.doors.at(-1),
      };
    });

  const queue = {};
  for (const [areaId, set] of sim.queueByArea) {
    queue[areaId] = [...set];
  }

  // 每位登记访客当前可考虑的入口/路线（申请未进入时可改选其他入口）。
  const visitorOptions = [...sim.visitors.keys()].map((visitorId) => ({
    visitorId,
    need: sim.visitors.get(visitorId).need,
    options: sim.alternativesFor(visitorId, sim.now)
      .filter((option) => option.entryReady)
      .map((option) => ({
        routeId: option.routeId, doors: option.doors, areas: option.areas,
        entryReady: option.entryReady, fullReady: option.fullReady,
        blockers: option.blockers,
      })),
  })).filter((entry) => sim.applications.some((a) => a.visitorId === entry.visitorId));

  // 下一步动作（中文，确定性）。
  const nextActions = [];
  for (const app of applications) {
    if (['completed', 'cancelled', 'superseded'].includes(app.status)) continue;
    const visitor = sim.visitors.get(app.visitorId);
    const route = sim.routes.get(app.routeId);
    if (app.status === 'ready' && app.entryReady) {
      const entryDoorId = route.doors[0];
      if (app.boundPassageId) continue;
      nextActions.push(
        `${app.visitorId} 的申请 ${app.id}（${app.routeId}）入口条件已满足：请在${zhDoor(entryDoorId)}(${entryDoorId})取得真实进入回证 acceptEntry 后办理进入。`,
      );
    } else if (app.status === 'queued') {
      const codes = app.entryBlockers.map((b) => b.message);
      nextActions.push(`${app.visitorId} 的申请 ${app.id}（${app.routeId}）排队中：${codes.join('；')}。`);
    } else if (app.status === 'infeasible') {
      nextActions.push(`${app.visitorId} 的申请 ${app.id}（${app.routeId}）在当前布置下不可行：${app.entryBlockers.map((b) => b.message).join('；')}；可改走其他入口或接入新布置。`);
    }
  }
  for (const sc of siteConfirmations) {
    if (sc.status === 'pending') {
      nextActions.push(`对区域 ${sc.areaId} 做现场确认并提交 fieldReport（确认在场名单或无人），解除中段通行 hold。`);
    }
  }
  if (nextActions.length === 0) nextActions.push('当前没有待办；所有在途通行均已闭环。');

  const report = {
    schema: 'accessible-showroom-passage/report@1',
    ok: true,
    case: {
      name: sim.spec.name ?? null,
      version: sim.spec.version ?? null,
      sourceFile: meta.sourceFile ?? sim.sourceFile ?? null,
    },
    clockEnd: sim.now,
    boot: { current: sim.currentBoot, oldBoots: [...sim.oldBoots] },
    layout: { areas, doors, routes, mats, overlap: sim.spec.overlap, staff, layoutRevisions: sim.revisions },
    visitors,
    applications,
    passages,
    handover,
    exitReports,
    fieldReports,
    siteConfirmations,
    sensorOutages,
    sensorFusion: {
      tracks: [...sim.tracks.values()].map((t) => ({
        visitorId: t.visitorId,
        departedAt: t.departedAt,
        areas: [...t.areas.entries()].map(([areaId, p]) => ({
          areaId, status: p.status, sources: [...p.sources], since: p.since,
          updatedAt: p.updatedAt, handoff: p.handoff ? { ...p.handoff } : null,
        })),
      })),
      occupancy,
    },
    waitingAreas,
    contingency: sim.contingency,
    situation: {
      occupancy: areas.map((a) => ({ areaId: a.id, label: a.label, capacity: a.capacity, width: a.width, occupied: a.occupants, remaining: a.remaining })),
      activePassages: activePassages.map((p) => ({ ...p })),
      trueDepartures,
      routeReadiness,
      visitorOptions,
      queue,
      nextActions,
    },
    timeline: sim.audit,
    decisions: sim.decisions,
    counts: {
      events: sim.spec.events.length,
      applications: applications.length,
      passages: passages.length,
      handover: handover.length,
      exitReports: exitReports.length,
      staleExitReports: exitReports.filter((e) => e.generation === 'stale').length,
      siteConfirmations: siteConfirmations.length,
      fieldReports: fieldReports.length,
      layoutRevisions: sim.revisions.length,
    },
  };
  report.briefing = buildBriefing(report);
  return report;
}

// ---------------------------------------------------------------- 文本视图

function bar(label, value, width = 24) {
  return `${label.padEnd(width, ' ')}${value}`;
}

export function formatTextReport(report) {
  const out = [];
  const rule = '─'.repeat(72);
  out.push(`无障碍样间 · 通行与人工接手模拟报告`);
  if (report.case.name) out.push(`场景：${report.case.name}${report.case.version ? ' v' + report.case.version : ''}`);
  out.push(`时钟终点 t=${report.clockEnd}　当前传感器 boot=${report.boot.current ?? '（未推断）'}`);
  out.push('='.repeat(72));

  out.push('\n【现场布置与门态】');
  for (const d of report.layout.doors) {
    const stateZh = { open: '开启(有回证)', closed: '关闭', unknown: '状态未知' }[d.state] ?? d.state;
    out.push(`  门 ${zhDoor(d.id)}(${d.id}) 宽 ${String(d.width).padStart(2)}　${stateZh}${d.observedAt !== null ? ` @t${d.observedAt}` : ''}`);
  }
  for (const a of report.layout.areas) {
    const who = a.occupants.map((o) => `${o.visitorId}(${o.status === 'handoff' ? '交接保留' : '在区'})`).join('、') || '空';
    out.push(`  区域 ${zhArea(a.id)}(${a.id}) 容量 ${a.capacity}　转向宽 ${String(a.width).padStart(2)}　占用：${who}　余位 ${a.remaining}`);
  }
  if (report.layout.layoutRevisions.length) {
    for (const r of report.layout.layoutRevisions) {
      out.push(`  布置变更 ${r.id}：门 ${r.target} 宽度 ${r.from} → ${r.to}（${r.phase}；${r.reason}）`);
    }
  }

  out.push('\n【事件时间线】');
  for (const e of report.timeline) {
    const detail = [];
    if (e.visitorId) detail.push(e.visitorId);
    if (e.door) detail.push('门=' + e.door);
    if (e.matId) detail.push(e.matId + (e.state !== undefined ? '=' + e.state : ''));
    if (e.routeId) detail.push(e.routeId);
    if (e.area) detail.push('区域=' + e.area);
    if (e.revision) detail.push(`宽度 ${e.revision.from}→${e.revision.to}`);
    if (e.outcome) detail.push('→' + e.outcome);
    if (e.compatible === true) detail.push('核验通过');
    if (e.compatible === false) detail.push('核验不通过');
    out.push(`  t=${String(e.t).padStart(2)}  ${e.type.padEnd(28)} ${detail.join(' ')}`);
  }

  out.push('\n【登记申请与决定】');
  for (const app of report.applications) {
    const route = report.layout.routes.find((r) => r.id === app.routeId);
    const doors = route ? route.doors.join('→') : '';
    out.push(`  ${app.id} t=${app.requestedAt} ${app.visitorId} 申请 ${app.routeId} [${doors}] => ${app.status}`);
    if (app.status === 'queued' || app.status === 'infeasible') {
      for (const b of app.blockers) out.push(`      · [${b.code}] ${b.message}`);
    }
  }

  out.push('\n【人工接手与方向核实】');
  if (!report.handover.length) out.push('  （无）');
  for (const h of report.handover) {
    out.push(`  ${h.id} t=${h.at} ${h.visitorId} 接手人=${h.officerName} 目标=${h.target ?? '—'}`);
    const dc = h.directionChange;
    if (dc?.directional) {
      out.push(`      新方向：${dc.direction} → 门 ${dc.targetDoor} / 路线 ${dc.routeId}；兼容=${dc.compatible ? '是' : '否'}`);
      for (const b of dc.blockers) out.push(`      · [${b.code}] ${b.message}`);
    }
  }

  out.push('\n【退出报告与旧 boot 对账】');
  if (!report.exitReports.length) out.push('  （无）');
  for (const e of report.exitReports) {
    out.push(`  ${e.id} t=${e.at} ${e.visitorId} 经 ${e.door ?? '?'} 来源 boot=${e.source ?? '本地'} 代次=${e.generation} 状态=${e.status} 已清场=${e.appliedToOccupancy ? '是' : '否'}`);
    for (const reason of e.reasons) out.push(`      · ${reason}`);
  }

  out.push('\n【传感器融合 / 重叠】');
  for (const tr of report.sensorFusion.tracks) {
    if (!tr.areas.length && tr.departedAt === null) continue;
    const areas = tr.areas.map((p) => `${p.areaId}:${p.status}[${p.sources.join(',')}]`).join('；') || '（无在区轨迹）';
    out.push(`  访客 ${tr.visitorId}：${areas}${tr.departedAt !== null ? `；已于 t=${tr.departedAt} 权威离场` : ''}`);
  }
  for (const m of report.layout.mats) {
    out.push(`  垫 ${m.id} 观察[${m.regions.join(',')}] 健康=${m.health} 状态=${m.active ? 'on' : 'off'}${m.last ? `（末次 ${m.last.visitorId} ${m.last.state} @t${m.last.at} boot=${m.last.boot ?? '?'}）` : ''}`);
  }
  if (report.contingency && (report.contingency.lost?.length || report.contingency.recovered?.length)) {
    out.push(`  控制项 control.lost：${(report.contingency.lost ?? []).join('、') || '无'}（评估时刻 t=${report.contingency.at}）`);
    for (const o of report.contingency.recovered ?? []) {
      const who = o.occupants.map((x) => `${x.visitorId}(${x.status})`).join('、') || '无';
      out.push(`    恢复评估 ${zhArea(o.areaId)}(${o.areaId})：${o.outcome}；占用=${who}${o.siteCheckId ? `；现场确认单 ${o.siteCheckId}` : ''}`);
    }
  }

  out.push('\n【独立等待区安排】');
  for (const wa of report.waitingAreas) {
    out.push(`  ${zhArea(wa.areaId)}(${wa.areaId})：容量 ${wa.capacity} 宽 ${wa.width}：占用 ${wa.occupiedCount}，剩余 ${wa.remaining}`);
    for (const a of wa.arrangements) {
      out.push(`      - ${a.visitorId} 经 ${a.routeId}：需求 ${a.visitorNeed}，宽度${a.widthFits ? '满足' : '不足'}，申请状态 ${a.status}，入口就绪=${a.entryReady}`);
    }
  }

  out.push('\n【现场确认 / 回报】');
  if (!report.siteConfirmations.length && !report.fieldReports.length) out.push('  （无）');
  for (const sc of report.siteConfirmations) {
    out.push(`  ${sc.id} 区域 ${sc.areaId} t=${sc.at} 状态=${sc.status} 原因=${sc.reason}`);
  }
  for (const f of report.fieldReports) {
    out.push(`  ${f.id} t=${f.at} ${f.officerName} 关于 ${f.target}：${f.text || '（无文字）'}${f.occupants ? ` 在场=${f.occupants.join(',') || '空'}` : ''}`);
  }

  out.push('\n【当前态势：谁还在占用 / 可以怎么走 / 何时真正离场】');
  for (const s of report.situation.occupancy) {
    const who = s.occupied.map((o) => o.visitorId).join('、') || '无';
    out.push(`  区域 ${zhArea(s.areaId)}(${s.areaId})：${who}（余 ${s.remaining}/${s.capacity}）`);
  }
  for (const r of report.situation.routeReadiness) {
    out.push(`  申请 ${r.appId} ${r.visitorId} ${r.routeId} [${r.routeDoors.join('→')}]：入口就绪=${r.entryReady} 全程就绪=${r.fullReady}`);
    for (const b of r.blockers) out.push(`      · [${b.code}] ${b.message}`);
  }
  for (const d of report.situation.trueDepartures) {
    out.push(`  真正离场：${d.visitorId} @t=${d.at} 门 ${d.door}（${d.evidence}；进入 @t=${d.enteredAt} 门 ${d.entryDoor}）`);
  }

  out.push('\n【值守简报】');
  for (const line of report.briefing) out.push('  ' + line);
  out.push(rule);
  return out.join('\n');
}
