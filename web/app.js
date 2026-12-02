// 桌面模拟控制台前端：纯原生 JS，通过 JSON API 驱动同一个 Node 引擎。
// 不使用任何构建步骤或外部依赖。

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let report = null;
let playTimer = null;
let lastTimelineSeq = 0;

function zhDoor(id) {
  if (!id) return '未知门';
  if (/front/i.test(id)) return '前门';
  if (/back|rear/i.test(id)) return '后门';
  if (/side/i.test(id)) return '侧门';
  return id;
}
function zhArea(id) {
  if (!id) return '未知区域';
  if (/mid|middle|vestibule|between/i.test(id)) return '两门之间中段';
  if (/wait|waiting|lounge|lobby|rest/i.test(id)) return '独立等待区';
  return id;
}

// ---------------------------------------------------------------- API

async function api(path, body) {
  const res = await fetch(path, body ? {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  } : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function refresh() {
  const data = await api('/api/state');
  report = data.report;
  renderAll(data);
  return data;
}

function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3600);
}

function setFormMsg(form, text, ok = true) {
  const msg = $('[data-msg]', form) || $('.form-msg', form);
  if (!msg) return;
  msg.textContent = text || '';
  msg.className = 'form-msg ' + (ok ? 'ok' : 'err');
}

async function submitAction(form, payload, { success, verify } = {}) {
  const msg = $('.form-msg', form);
  try {
    const out = await api('/api/action', payload);
    report = out.state.report;
    renderAll(out.state);
    if (msg) { msg.textContent = success ?? '已受理'; msg.className = 'form-msg ok'; }
    if (verify) verify(out.result);
    return out;
  } catch (error) {
    if (msg) { msg.textContent = '办理失败：' + error.message; msg.className = 'form-msg err'; }
    toast(error.message, 'err');
    throw error;
  }
}

// ---------------------------------------------------------------- 渲染

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function toneOfBriefing(line) {
  if (line.startsWith('✅')) return 'ok';
  if (line.startsWith('⛔')) return 'bad';
  if (line.startsWith('⚠️')) return 'warn';
  if (line.startsWith('🔎')) return 'hold';
  if (line.startsWith('🪑')) return 'ok';
  return '';
}

function renderHeader(state) {
  $('#clock').textContent = `时钟 t=${report.clockEnd}`;
  $('#boot').textContent = `当前 boot=${report.boot.current ?? '–'}${report.boot.oldBoots.length ? '（旧班 ' + report.boot.oldBoots.join('/') + '）' : ''}`;
  $('#cursor-hint').textContent = `脚本事件 ${state.cursor}/${state.total}${state.mode === 'step' ? '（逐步模式）' : '（完整回放）'}`;
}

function doorStateClass(d) {
  return d.state === 'open' ? 'open' : d.state === 'closed' ? 'closed' : 'unknown';
}

function matChip(m) {
  const cls = m.health === 'lost' ? 'lost' : m.active ? 'on' : '';
  const title = m.last ? `末次：${m.last.visitorId} ${m.last.state} @t${m.last.at} boot=${m.last.boot ?? '?'}` : '无信号';
  return `<span class="mat-chip ${cls}" title="${escapeHtml(title)}">${escapeHtml(m.id)}·${m.active ? 'on' : 'off'}${m.health === 'lost' ? '·丢失' : ''}</span>`;
}

function personChip(o) {
  return `<span class="person ${o.status === 'handoff' ? 'handoff' : ''}" title="${o.status === 'handoff' ? '重叠交接保留' : '融合在区'}：来源 ${escapeHtml(o.sources.join(','))}"><span class="dot"></span>${escapeHtml(o.visitorId)}${o.status === 'handoff' ? '（交接）' : ''}</span>`;
}

function zoneHtml(area, matsForZone, siteHold) {
  const cls = ['zone'];
  if (area.occupiedCount > 0) cls.push('occupied');
  if (area.occupants.some((o) => o.status === 'handoff')) cls.push('handoff');
  if (siteHold) cls.push('site-hold');
  const people = area.occupants.length
    ? `<div class="people">${area.occupants.map(personChip).join('')}</div>`
    : `<div class="people"><span class="zone-empty">无人占用（余 ${area.remaining}/${area.capacity}）</span></div>`;
  return `
    <div class="${cls.join(' ')}" data-area="${escapeHtml(area.id)}">
      <div class="zone-head">
        <span class="zone-name">${escapeHtml(zhArea(area.id))} <small>(${escapeHtml(area.id)})</small></span>
        <span class="zone-meta">容量 ${area.capacity} · 转向宽 ${area.width} · 余位 ${area.remaining}</span>
      </div>
      <div class="mats">${matsForZone.map(matChip).join('') || '<span class="zone-empty">无登记垫</span>'}</div>
      ${people}
    </div>`;
}

function doorNodeHtml(d) {
  return `
    <div class="node door ${doorStateClass(d)}" data-door="${escapeHtml(d.id)}">
      <span class="width-tag">宽 ${d.width}</span>
      <span class="node-id">${escapeHtml(zhDoor(d.id))} <small>(${escapeHtml(d.id)})</small></span>
      <span class="node-state">${d.state === 'open' ? '● 开启回证' : d.state === 'closed' ? '● 关闭' : '● 状态未知'}</span>
      <span class="node-meta">${d.observedAt !== null ? `观测 @t${d.observedAt}` : '尚无观测'}</span>
    </div>`;
}

function renderFloorplan() {
  const { layout, siteConfirmations } = report;
  const areaById = new Map(layout.areas.map((a) => [a.id, a]));
  const doorById = new Map(layout.doors.map((d) => [d.id, d]));
  const matsByRegion = new Map();
  for (const m of layout.mats) {
    for (const region of m.regions) {
      if (!matsByRegion.has(region)) matsByRegion.set(region, []);
      matsByRegion.get(region).push(m);
    }
  }
  const holdAreas = new Set(siteConfirmations.filter((c) => c.status === 'pending').map((c) => c.areaId));

  const mainRoute = layout.routes.find((r) => r.id === 'frontBack')
    ?? layout.routes.find((r) => r.doors.length >= 2 && r.areas.length);
  const usedAreas = new Set();
  const usedDoors = new Set();
  let html = '<div class="plan">';

  if (mainRoute) {
    const entryDoor = doorById.get(mainRoute.doors[0]);
    const exitDoor = doorById.get(mainRoute.doors.at(-1));
    const zoneId = mainRoute.areas[0];
    const zone = areaById.get(zoneId);
    usedAreas.add(zoneId);
    mainRoute.doors.forEach((d) => usedDoors.add(d));
    html += '<div class="chain">';
    if (entryDoor) html += doorNodeHtml(entryDoor);
    html += '<span class="connector">→</span>';
    if (zone) html += zoneHtml(zone, matsByRegion.get(zoneId) ?? [], holdAreas.has(zoneId));
    html += '<span class="connector">→</span>';
    if (exitDoor) html += doorNodeHtml(exitDoor);
    html += '</div>';
  }

  // 其余单门路线（如 sideOnly -> eastWait）画成分支。
  for (const route of layout.routes) {
    if (route === mainRoute) continue;
    if (route.doors.length === 1 && route.areas.length === 1) {
      const door = doorById.get(route.doors[0]);
      const zone = areaById.get(route.areas[0]);
      if (!door || !zone) continue;
      usedDoors.add(door.id); usedAreas.add(zone.id);
      html += '<div class="chain branch">';
      html += doorNodeHtml(door);
      html += '<span class="connector">→</span>';
      html += zoneHtml(zone, matsByRegion.get(zone.id) ?? [], holdAreas.has(zone.id));
      html += '</div>';
    }
  }

  // 新接入但未进入标准链的布置。
  const extraAreas = layout.areas.filter((a) => !usedAreas.has(a.id));
  const extraDoors = layout.doors.filter((d) => !usedDoors.has(d.id));
  if (extraAreas.length || extraDoors.length) {
    html += '<div class="chain"><div style="display:flex;gap:10px;flex-wrap:wrap;flex:1">';
    for (const d of extraDoors) html += doorNodeHtml(d);
    for (const a of extraAreas) html += zoneHtml(a, (layout.mats.filter((m) => m.regions.includes(a.id))), holdAreas.has(a.id));
    html += '</div></div>';
  }
  html += '</div>';
  $('#floorplan').innerHTML = html;

  $('#legend').innerHTML = `
    <span><i class="sw ok"></i>门已开有回证</span>
    <span><i class="sw warn"></i>门态未知 / 交接保留占用</span>
    <span><i class="sw bad"></i>关闭 / 传感器丢失 / 受阻</span>
    <span><i class="sw hold"></i>现场确认 hold</span>
    <span><i class="sw brand"></i>融合占用中的访客</span>`;
}

function renderBriefing() {
  $('#briefing').innerHTML = report.briefing
    .map((line) => `<li class="${toneOfBriefing(line)}">${escapeHtml(line)}</li>`)
    .join('');

  const cards = report.situation.routeReadiness.map((r) => {
    const cls = r.fullReady ? 'ready' : 'blocked';
    const blk = r.blockers.slice(0, 3).map((b) => `<div class="dir-blk">· ${escapeHtml(b.message)}</div>`).join('');
    return `<div class="dir-card ${cls}">
      <div class="dir-title">${escapeHtml(r.visitorId)} · ${escapeHtml(r.routeId)} <small>[${r.routeDoors.join('→')}]</small></div>
      <div>申请 ${r.appId}（${r.applicationStatus}）：入口 ${r.entryReady ? '✅就绪' : '⛔受阻'} ／ 全程 ${r.fullReady ? '✅就绪' : '⛔未就绪'}</div>
      ${blk}
    </div>`;
  }).join('');
  $('#directions').innerHTML = cards || '<p class="hint">暂无登记申请。</p>';
}

function renderTimeline(state) {
  const rows = report.timeline.map((e, i) => {
    const detail = [];
    if (e.visitorId) detail.push(e.visitorId);
    if (e.door) detail.push('门=' + e.door);
    if (e.matId) detail.push(e.matId + (e.state !== undefined ? '=' + e.state : ''));
    if (e.routeId) detail.push(e.routeId);
    if (e.area) detail.push('区域=' + e.area);
    if (e.outcome) detail.push('→' + e.outcome);
    if (e.revision) detail.push(`${e.revision.target} ${e.revision.from}→${e.revision.to}`);
    if (e.compatible === true) detail.push('核验通过');
    if (e.compatible === false) detail.push('核验不通过');
    const tone = ['stale-exit-not-applied', 'direction-change-rejected', 'exit-inconsistent-held', 'site-confirmation-required', 'mat-event-dropped-sensor-lost'].includes(e.type)
      ? 'tone-warn'
      : ['visitor-actually-departed', 'queue-released', 'direction-changed', 'accept-entry', 'presence-fused'].includes(e.type) ? 'tone-ok' : '';
    const isLast = state && i === report.timeline.length - 1 && state.cursor > 0;
    return `<div class="tl-row ${tone} ${isLast ? 'last' : ''}">
      <span class="tl-t">t=${e.t}</span>
      <span class="tl-type" title="${escapeHtml(e.type)}">${escapeHtml(e.type)}</span>
      <span class="tl-detail">${escapeHtml(detail.join(' '))}</span>
    </div>`;
  }).join('');
  const box = $('#timeline');
  box.innerHTML = rows;
  box.scrollTop = box.scrollHeight;
  lastTimelineSeq = report.timeline.length;
}

function fillSelect(select, options, currentValue) {
  if (!select) return;
  const prev = currentValue ?? select.value;
  select.innerHTML = options;
  if (prev && [...select.options].some((o) => o.value === prev)) select.value = prev;
}

function opt(value, label, group) {
  return `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
}

function renderSelects() {
  const visitors = report.visitors.map((v) => opt(v.id, `${v.id}（需求 ${v.need}）`)).join('');
  const routes = report.layout.routes.map((r) => opt(r.id, `${r.id} [${r.doors.join('→')}]`)).join('');
  const mats = report.layout.mats.map((m) => opt(m.id, `${m.id} 观察[${m.regions.join(',')}]`)).join('');
  const doors = report.layout.doors.map((d) => opt(d.id, `${zhDoor(d.id)}(${d.id}) 宽${d.width}·${d.state}`)).join('');
  const officers = `<option value="">值守员（现场）</option>` + report.layout.staff.map((s) => opt(s.id, `${s.name}（${s.role}）`)).join('');
  const targets = `<optgroup label="方向门">${report.layout.doors.map((d) => opt(d.id, `走向 ${zhDoor(d.id)}(${d.id})`)).join('')}</optgroup>
    <optgroup label="路线">${report.layout.routes.map((r) => opt(r.id, r.id)).join('')}</optgroup>
    <optgroup label="支援者（仅指派）">${report.layout.staff.map((s) => opt(s.id, s.name)).join('')}</optgroup>`;
  const reportTargets = `<optgroup label="区域">${report.layout.areas.map((a) => opt(a.id, `${zhArea(a.id)}(${a.id})`)).join('')}</optgroup>
    <optgroup label="通行者">${report.visitors.map((v) => opt(v.id, v.id)).join('')}</optgroup>`;

  fillSelect($('#ask-visitor'), visitors);
  fillSelect($('#ask-route'), routes);
  fillSelect($('#mat-visitor'), visitors);
  fillSelect($('#mat-id'), mats);
  fillSelect($('#door-id'), doors);
  fillSelect($('#entry-visitor'), visitors);
  fillSelect($('#entry-door'), doors);
  fillSelect($('#take-visitor'), visitors);
  fillSelect($('#take-officer'), officers);
  fillSelect($('#take-target'), targets);
  fillSelect($('#exit-visitor'), visitors);
  fillSelect($('#exit-door'), doors);
  fillSelect($('#report-target'), reportTargets);

  $('#occupant-checks').innerHTML = report.visitors.map((v) =>
    `<label><input type="checkbox" name="occupants" value="${escapeHtml(v.id)}" />${escapeHtml(v.id)}</label>`).join('');

  $('#json-report').textContent = JSON.stringify(report, null, 2);
}

function renderAll(state) {
  renderHeader(state ?? { cursor: report.counts.events, total: report.counts.events, mode: 'full' });
  renderFloorplan();
  renderBriefing();
  renderTimeline(state);
  renderSelects();
}

// ---------------------------------------------------------------- 播放

function stopPlay() {
  if (playTimer) { clearInterval(playTimer); playTimer = null; }
  $('#btn-step-play').hidden = false;
  $('#btn-stop').hidden = true;
}

async function startStepPlay() {
  stopPlay();
  $('#take-verify').className = 'verify';
  await api('/api/reset', { mode: 'step' });
  const first = await api('/api/step', {});
  report = first.state.report;
  renderAll(first);
  if (first.done) return;
  $('#btn-step-play').hidden = true;
  $('#btn-stop').hidden = false;
  playTimer = setInterval(async () => {
    try {
      const data = await api('/api/step', {});
      report = data.state.report;
      renderAll(data);
      if (data.done) { stopPlay(); toast('脚本播放完成'); }
    } catch (error) {
      stopPlay();
      toast(error.message, 'err');
    }
  }, 900);
}

// ---------------------------------------------------------------- 表单绑定

function bindForms() {
  $('#form-ask').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    await submitAction(f, { action: 'ask', visitor: f.visitor.value, route: f.route.value },
      { success: `申请已登记：${f.visitor.value} → ${f.route.value}` });
  });

  $('#form-mat').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const boot = f.boot.value ? Number(f.boot.value) : null;
    await submitAction(f, { action: 'mat', visitor: f.visitor.value, mat: f.mat.value, state: f.state.value, boot },
      { success: `垫 ${f.mat.value} 信号已融合（${f.state.value}）` });
  });

  $('#form-door').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    await submitAction(f, { action: 'observeDoor', door: f.door.value, state: f.state.value },
      { success: `门 ${f.door.value} 现场态已更新为 ${f.state.value}` });
  });

  $('#form-entry').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    await submitAction(f, { action: 'acceptEntry', visitor: f.visitor.value, door: f.door.value },
      { success: `已记录 ${f.visitor.value} 经 ${f.door.value} 的真实进入回证` });
  });

  $('#form-take').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const box = $('#take-verify');
    const out = await submitAction(f, {
      action: 'manualTake',
      visitor: f.visitor.value,
      target: f.target.value || null,
      officerId: f.officer.value || null,
      note: f.note.value || null,
    }, {
      success: `已确认 ${f.visitor.value} 实际接手`,
      verify: (record) => {
        const dc = record?.directionChange;
        if (!dc || !dc.directional) {
          box.className = 'verify show ok';
          box.textContent = '接手已记录（未指定改向）。';
          return;
        }
        if (dc.compatible) {
          box.className = 'verify show ok';
          box.innerHTML = `✅ 新方向核验通过：${dc.direction === 'return' ? '退回' : '继续走向'} <b>${escapeHtml(dc.targetDoor)}</b>（路线 ${escapeHtml(dc.routeId)}）；当时门槛宽度、门态与占用均兼容。`;
        } else {
          box.className = 'verify show bad';
          box.innerHTML = `⛔ 新方向 <b>${escapeHtml(dc.target)}</b> 未通过兼容核验，改向未生效：<ul>${(dc.blockers ?? []).map((b) => `<li>${escapeHtml(b.message)}</li>`).join('')}</ul>`;
        }
      },
    });
    if (!out) return;
  });

  $('#form-exit').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const boot = f.boot.value === '' ? null : Number(f.boot.value);
    await submitAction(f, { action: 'exit', visitor: f.visitor.value, door: f.door.value, boot },
      { success: `退出报告已录入（boot=${boot ?? '本地'}）` });
  });

  $('#form-report').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const occupants = $$('input[name="occupants"]:checked', f).map((c) => c.value);
    await submitAction(f, {
      action: 'fieldReport', target: f.target.value, text: f.text.value,
      occupants: f.target.value.startsWith('mid') || report.layout.areas.some((a) => a.id === f.target.value) ? occupants : undefined,
    }, { success: '现场回报已提交，相关确认单与队列已重新评估' });
    f.text.value = '';
  });

  $('#form-onboard-visitor').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    await submitAction(f, { action: 'registerVisitor', id: f.id.value.trim(), need: Number(f.need.value) || 0 },
      { success: `新访客 ${f.id.value} 已登记` });
    f.reset();
  });

  $('#form-onboard-staff').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    await submitAction(f, { action: 'addSupporter', id: f.id.value.trim(), name: f.name.value.trim(), role: f.role.value.trim() || '支援者' },
      { success: `支援者 ${f.name.value} 已接入` });
    f.reset();
  });

  $('#form-layout').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const kind = f.kind.value;
    const id = f.id.value.trim();
    const param = f.param.value.trim();
    let payload;
    if (kind === 'doorWidth') payload = { action: 'updateDoorWidth', door: id, width: Number(param) };
    else if (kind === 'addDoor') payload = { action: 'addDoor', id, data: { width: Number(param) || 0 } };
    else if (kind === 'addArea') payload = { action: 'addArea', id, data: { width: Number(param) || 0, capacity: 1 } };
    else if (kind === 'addMat') payload = { action: 'addMat', id, regions: param.split(',').map((s) => s.trim()).filter(Boolean) };
    else if (kind === 'addRoute') {
      // 格式：区域:门1,门2  例如 lobby:gate
      const [areasPart, doorsPart] = param.split(':');
      payload = { action: 'addRoute', id, areas: areasPart.split(',').map((s) => s.trim()).filter(Boolean), doors: doorsPart.split(',').map((s) => s.trim()).filter(Boolean) };
    }
    await submitAction(f, payload, { success: `布置变更 ${kind}(${id}) 已接入` });
    f.reset();
    $('#layout-kind').dispatchEvent(new Event('change'));
  });

  $('#layout-kind').addEventListener('change', (e) => {
    const param = $('input[name="param"]', $('#form-layout'));
    const hints = {
      doorWidth: '新门宽，如 6', addDoor: '门宽，如 7', addArea: '转向宽，如 8',
      addRoute: '区域:门1,门2，如 lobby:gate', addMat: '观察区域逗号分隔，如 lobby',
    };
    param.placeholder = hints[e.target.value] ?? '参数';
  });

  $('#btn-lost').addEventListener('click', async () => {
    await api('/api/action', { action: 'sensorLost', mats: ['p1', 'p2'] });
    await refresh();
    toast('p1/p2 已标记丢失');
  });
  $('#btn-recover').addEventListener('click', async () => {
    const out = await api('/api/action', { action: 'sensorRecover', mats: ['p1', 'p2'] });
    report = out.state.report; renderAll(out.state);
    const need = report.siteConfirmations.some((c) => c.status === 'pending');
    toast(need ? '恢复后占用不明：已保留现场确认要求' : '恢复评估完成：占用状态已知', need ? 'err' : 'ok');
  });

  $('#btn-replay').addEventListener('click', async () => {
    stopPlay();
    await api('/api/reset', { mode: 'full' });
    await refresh();
    toast('已完整重播内置脚本');
  });
  $('#btn-step-play').addEventListener('click', startStepPlay);
  $('#btn-stop').addEventListener('click', stopPlay);
}

// ---------------------------------------------------------------- 启动

bindForms();
refresh().catch((error) => {
  toast('加载现场状态失败：' + error.message, 'err');
  console.error(error);
});
