// 无障碍样间通行模拟核心引擎（零依赖，纯抽象门态 / 占用信号）。
//
// 设计要点（与 inputs/case.json 及任务说明对应）：
// 1. 申请（ask）与路线（route）是不同对象；同一访客可同时持有多个申请
//    （例如 P 的 frontBack 门到门通过 与 frontReturn 受限进入后原门返回）。
// 2. 可走方向由三类证据共同决定：真实转向宽度（area.width / door.width vs visitor.need）、
//    现场门态（只有 doorObserved 能把门关/未知变为 open，manualTake 不能替代）、
//    已占据区域（按“去重后的访客轨迹”计容量，重叠垫融合而不是算成两个人）。
// 3. 压力垫 / 门磁 / 按钮的观察区域可以重叠；p1->p2 交接时先到的 off 不能把中段划空，
//    重叠组（overlap）会把中段占用保留为 handoff，直到对侧垫 on 或权威离场。
// 4. 旧 boot（上一班传感器代次）的退出报告只按其具名通行者相关联，不驱动当前清场。
// 5. 传感器恢复后若中段占用不明，保留 siteConfirmation 现场确认要求；
//    与该区域不重合的路线（如 sideOnly -> eastWait）仍可办理。
//
// 所有时间均为脚本/操作给出的抽象整数时刻；引擎不读取时钟、不产生随机值，便于测试与回放。

export class SimulationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'SimulationError';
    this.code = 'SIMULATION_ERROR';
  }
}

const AREA_BLOCKER_CODES = new Set(['area-width', 'area-capacity', 'site-confirmation-required']);

function clone(value) {
  return structuredClone(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 标准化并轻度校验场景描述；返回可直接驱动引擎的原始规格（深拷贝）。 */
export function normalizeCase(raw) {
  if (!isPlainObject(raw)) throw new SimulationError('场景资料应为 JSON 对象');
  const spec = clone(raw);
  for (const key of ['areas', 'doors', 'routes', 'visitors', 'mats']) {
    if (spec[key] === undefined) spec[key] = {};
    if (!isPlainObject(spec[key])) throw new SimulationError(`资料字段 ${key} 应为对象`);
  }
  spec.control = isPlainObject(spec.control) ? spec.control : {};
  spec.staff = isPlainObject(spec.staff) ? spec.staff : {};
  spec.overlap = Array.isArray(spec.overlap) ? spec.overlap : [];
  spec.events = Array.isArray(spec.events) ? spec.events : [];

  const regionIds = new Set([...Object.keys(spec.areas), ...Object.keys(spec.doors)]);
  for (const [routeId, route] of Object.entries(spec.routes)) {
    if (!isPlainObject(route)) throw new SimulationError(`路线 ${routeId} 应为对象`);
    if (!Array.isArray(route.areas)) throw new SimulationError(`路线 ${routeId} 缺少 areas 数组`);
    if (!Array.isArray(route.doors)) throw new SimulationError(`路线 ${routeId} 缺少 doors 数组`);
    for (const areaId of route.areas) {
      if (!spec.areas[areaId]) throw new SimulationError(`路线 ${routeId} 引用了未知区域 ${areaId}`);
    }
    for (const doorId of route.doors) {
      if (!spec.doors[doorId]) throw new SimulationError(`路线 ${routeId} 引用了未知门 ${doorId}`);
    }
  }
  for (const [matId, regions] of Object.entries(spec.mats)) {
    if (!Array.isArray(regions)) throw new SimulationError(`垫 ${matId} 的观察区域应为数组`);
    for (const region of regions) {
      if (!regionIds.has(region)) throw new SimulationError(`垫 ${matId} 引用了未知观察区域 ${region}`);
    }
  }
  for (const triple of spec.overlap) {
    if (!Array.isArray(triple) || triple.length !== 3) {
      throw new SimulationError('overlap 条目应为 [垫A, 垫B, 重叠区域]');
    }
    const [a, b, areaId] = triple;
    if (!spec.mats[a] || !spec.mats[b]) throw new SimulationError(`overlap 引用了未知垫：${a}/${b}`);
    if (!spec.areas[areaId]) throw new SimulationError(`overlap 引用了未知区域 ${areaId}`);
    if (!spec.mats[a].includes(areaId) || !spec.mats[b].includes(areaId)) {
      throw new SimulationError(`overlap 声明 ${a} 与 ${b} 在 ${areaId} 重叠，但垫观察列表未覆盖该区域`);
    }
  }
  return spec;
}

/** 从 mat 事件尾部的 boot 标识推断当前传感器代次（出现最多的来源）。 */
function inferCurrentBoot(spec) {
  const counts = new Map();
  for (const tuple of spec.events) {
    if (Array.isArray(tuple) && tuple[0] === 'mat' && tuple.length >= 6 && tuple[5] !== undefined && tuple[5] !== null) {
      const key = String(tuple[5]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let best = null;
  let bestCount = -1;
  for (const [boot, count] of counts) {
    if (count > bestCount) {
      best = boot;
      bestCount = count;
    }
  }
  return best;
}

function waitingAreaOf(areaId, area) {
  if (area && area.waiting === true) return true;
  const haystack = `${areaId ?? ''} ${area?.label ?? ''}`;
  return /wait|waiting|lounge|lobby|rest|等候|等待|休息|候车|候车/i.test(haystack);
}

export class Simulation {
  /**
   * @param {object} rawCase 场景描述（inputs/case.json 同构，可含扩展字段）
   * @param {object} [options]
   * @param {string|number} [options.currentBoot] 显式指定当前传感器 boot 代次
   * @param {string} [options.sourceFile] 仅用于报告元数据
   */
  constructor(rawCase, options = {}) {
    this.spec = normalizeCase(rawCase);
    this.options = options;
    this.sourceFile = options.sourceFile ?? null;
    this.now = 0;

    this.areas = new Map(Object.entries(this.spec.areas).map(([id, value]) => [
      id, { id, capacity: Number(value.capacity ?? 1), width: Number(value.width ?? 0), label: value.label ?? id, waiting: waitingAreaOf(id, value), raw: value },
    ]));
    this.doors = new Map(Object.entries(this.spec.doors).map(([id, value]) => [
      id, { id, width: Number(value.width ?? 0), state: 'unknown', observedAt: null, observedSource: null, label: value.label ?? id },
    ]));
    this.routes = new Map(Object.entries(this.spec.routes).map(([id, value]) => [
      id, { id, areas: [...value.areas], doors: [...value.doors], label: value.label ?? id },
    ]));
    this.visitors = new Map(Object.entries(this.spec.visitors).map(([id, value]) => [
      id, { id, need: Number(value.need ?? 0), label: value.label ?? id },
    ]));
    this.mats = new Map(Object.entries(this.spec.mats).map(([id, regions]) => [
      id, { id, regions: [...regions], health: 'ok', active: false, activeVisitor: null, last: null },
    ]));
    this.staff = new Map(Object.entries(this.spec.staff).map(([id, value]) => [
      id, { id, name: value.name ?? id, role: value.role ?? '支援者', ...value },
    ]));

    /** areaId -> Array<{a,b}> 重叠垫组 */
    this.overlapByArea = new Map();
    for (const [a, b, areaId] of this.spec.overlap) {
      if (!this.overlapByArea.has(areaId)) this.overlapByArea.set(areaId, []);
      this.overlapByArea.get(areaId).push({ a, b });
    }

    this.applications = [];
    this.passages = new Map();
    this.activePassageByVisitor = new Map();
    this.handoverRecords = [];
    this.exitReports = [];
    this.fieldReports = [];
    this.siteChecks = [];
    this.sensorOutages = [];
    this.revisions = [];
    this.audit = [];
    this.decisions = [];
    this.tracks = new Map();
    this.queueByArea = new Map();
    this.contingency = null;

    this.seq = { app: 0, passage: 0, handover: 0, exit: 0, field: 0, site: 0, revision: 0, decision: 0, report: 0, outage: 0 };

    const explicitBoot = options.currentBoot ?? this.spec.control?.currentBoot;
    this.currentBoot = explicitBoot !== undefined && explicitBoot !== null ? String(explicitBoot) : inferCurrentBoot(this.spec);
    this.oldBoots = new Set((this.spec.control?.oldBoots ?? []).map(String));
  }

  // ---------------------------------------------------------------- 基础工具

  log(type, at, details = {}) {
    const entry = { seq: this.audit.length + 1, t: at, type, ...clone(details) };
    this.audit.push(entry);
    return entry;
  }

  nextId(prefix, key) {
    this.seq[key] += 1;
    return `${prefix}-${this.seq[key]}`;
  }

  requireVisitor(visitorId) {
    const visitor = this.visitors.get(visitorId);
    if (!visitor) throw new SimulationError(`未知通行者：${visitorId}`);
    return visitor;
  }

  requireRoute(routeId) {
    const route = this.routes.get(routeId);
    if (!route) throw new SimulationError(`未知路线：${routeId}`);
    return route;
  }

  requireDoor(doorId) {
    const door = this.doors.get(doorId);
    if (!door) throw new SimulationError(`未知门：${doorId}`);
    return door;
  }

  requireMat(matId) {
    const mat = this.mats.get(matId);
    if (!mat) throw new SimulationError(`未知压力垫：${matId}`);
    return mat;
  }

  trackFor(visitorId) {
    let track = this.tracks.get(visitorId);
    if (!track) {
      track = { visitorId, sources: new Map(), areas: new Map(), departedAt: null };
      this.tracks.set(visitorId, track);
    }
    return track;
  }

  activePassageFor(visitorId) {
    const id = this.activePassageByVisitor.get(visitorId);
    if (!id) return null;
    const passage = this.passages.get(id);
    if (!passage || passage.status === 'completed') return null;
    return passage;
  }

  queuedAppsForArea(areaId) {
    return this.queueByArea.get(areaId) ?? new Set();
  }

  // ------------------------------------------------------------ 场景控制项

  /** 应用 control.afterWiden 这类“新样间布置”布局补丁（在事件回放前生效）。 */
  applyLayoutPatch(patch, at = null, phase = 'control') {
    if (!isPlainObject(patch) || !patch.door) throw new SimulationError('布局补丁需要 { door, width }');
    const door = this.requireDoor(patch.door);
    const width = Number(patch.width);
    if (!Number.isFinite(width) || width < 0) throw new SimulationError(`门 ${patch.door} 的新宽度非法`);
    const revision = {
      id: this.nextId('R', 'revision'),
      kind: 'door-width',
      target: door.id,
      from: door.width,
      to: width,
      at,
      phase: patch.phase ?? phase,
      reason: patch.reason ?? '值守员接入新的样间布置 / 门槛调整',
    };
    door.width = width;
    this.revisions.push(revision);
    this.log('layout-revision', at ?? this.now, { revision });
    this.reevaluateQueued(at ?? this.now);
    return revision;
  }

  applyControlDirectives() {
    const control = this.spec.control ?? {};
    if (control.afterWiden) {
      this.applyLayoutPatch(control.afterWiden, null, 'control.afterWiden');
    }
    return this;
  }

  /**
   * 处理 control.lost：把指定垫标记为丢失并立即做恢复评估（控制项演练 / 接入）。
   * 真实流程中 lost 与 recover 是两次现场动作；API 也分别提供 markSensorsLost / recoverSensors。
   */
  runControlContingency(at = this.now) {
    const lost = Array.isArray(this.spec.control?.lost) ? [...this.spec.control.lost] : [];
    let recovery = null;
    if (lost.length) {
      this.markSensorsLost(lost, at, 'control.lost');
      recovery = this.recoverSensors(lost, at, { drill: true });
    }
    this.contingency = { lost, recovered: lost.length ? recovery : null, at };
    return this.contingency;
  }

  // ------------------------------------------------------------ 多源感知融合

  /**
   * 录入一路占用证据（压力垫 / 室内按钮 / 门磁区域信号均可）。
   * active=true 表示该来源报告“有人”，false 表示“离开该观察区”。
   */
  ingestPresence({ visitorId, sourceId, sourceKind = 'sensor', regions, active, at, boot = null }) {
    this.requireVisitor(visitorId);
    const track = this.trackFor(visitorId);
    const source = track.sources.get(sourceId) ?? { sourceId, sourceKind, regions: new Set(), active: false, at: null, boot: null };
    source.regions = new Set(regions);
    source.active = Boolean(active);
    source.at = at;
    source.boot = boot ?? source.boot;
    track.sources.set(sourceId, source);

    for (const region of regions) {
      if (this.areas.has(region)) {
        if (active) this.addAreaPresence(track, region, sourceId, at);
        else this.removeAreaSource(track, region, sourceId, at);
      } else if (this.doors.has(region) && active) {
        // 门区观察（如 p1 同时覆盖 front 门区）只用于位置提示，不计区域容量。
        const passage = this.activePassageFor(visitorId);
        if (passage) {
          passage.lastDoorZone = region;
          this.log('zone-hint', at, { visitorId, door: region, source: sourceId });
        }
      }
    }
    return this.occupancySnapshot();
  }

  addAreaPresence(track, areaId, sourceId, at) {
    const existing = track.areas.get(areaId);
    if (existing) {
      existing.sources.add(sourceId);
      existing.updatedAt = at;
      if (existing.status === 'handoff') {
        const previous = existing.handoff ?? null;
        existing.status = 'observed';
        existing.handoff = null;
        this.log('presence-fused', at, {
          visitorId: track.visitorId, area: areaId, confirmedBy: sourceId,
          retainedFrom: previous?.from ?? null, counterpart: previous?.to ?? null,
          rule: 'overlap 重叠垫属于同一通行轨迹，不重复计访客',
        });
      }
      return existing;
    }
    const presence = { status: 'observed', sources: new Set([sourceId]), since: at, updatedAt: at, handoff: null };
    track.areas.set(areaId, presence);
    this.log('presence-on', at, { visitorId: track.visitorId, area: areaId, source: sourceId });
    return presence;
  }

  removeAreaSource(track, areaId, sourceId, at) {
    const presence = track.areas.get(areaId);
    if (!presence) return;
    presence.sources.delete(sourceId);
    presence.updatedAt = at;
    if (presence.sources.size > 0) return;

    // 该来源已无 active 证据。若与另一块垫在同一区域构成 overlap 交接，
    // 且该访客确有经过此区域的申请/通行，则保留中段占用（handoff），不能划空。
    const overlap = this.findOverlapCounterpart(areaId, sourceId);
    const passage = this.activePassageFor(track.visitorId);
    const routeTouchesArea = passage?.routeId
      ? this.routes.get(passage.routeId)?.areas.includes(areaId)
      : false;
    const applicationTouchesArea = this.applications.some((app) => {
      if (app.visitorId !== track.visitorId) return false;
      if (['completed', 'cancelled', 'superseded'].includes(app.status)) return false;
      return this.routes.get(app.routeId)?.areas.includes(areaId);
    });

    if (overlap && (passage || applicationTouchesArea)) {
      presence.status = 'handoff';
      presence.handoff = { from: sourceId, to: overlap.other, at, pair: overlap.pair };
      this.log('presence-handoff-retained', at, {
        visitorId: track.visitorId, area: areaId, leavingSource: sourceId, awaitingSource: overlap.other,
        rule: '先收到离开也不把重叠中段划空；等待对侧垫/现场确认',
      });
      return;
    }

    track.areas.delete(areaId);
    this.log('presence-off', at, { visitorId: track.visitorId, area: areaId, source: sourceId });
  }

  findOverlapCounterpart(areaId, matId) {
    const pairs = this.overlapByArea.get(areaId) ?? [];
    for (const pair of pairs) {
      if (pair.a === matId) return { other: pair.b, pair: [pair.a, pair.b, areaId] };
      if (pair.b === matId) return { other: pair.a, pair: [pair.a, pair.b, areaId] };
    }
    return null;
  }

  /** 某区域当前去重后的占用者（按访客轨迹计，重叠垫不会产生两个人）。 */
  occupantsOfArea(areaId) {
    const result = [];
    for (const track of this.tracks.values()) {
      const presence = track.areas.get(areaId);
      if (presence) {
        result.push({
          visitorId: track.visitorId,
          status: presence.status, // observed | handoff
          sources: [...presence.sources],
          since: presence.since,
          updatedAt: presence.updatedAt,
          handoff: presence.handoff ? { ...presence.handoff } : null,
        });
      }
    }
    return result;
  }

  occupancySnapshot(at = this.now) {
    const snapshot = {};
    for (const areaId of this.areas.keys()) {
      const occupants = this.occupantsOfArea(areaId);
      const area = this.areas.get(areaId);
      snapshot[areaId] = {
        areaId, capacity: area.capacity, width: area.width,
        occupants, count: occupants.length,
        remaining: Math.max(0, area.capacity - occupants.length),
      };
    }
    return snapshot;
  }

  handleMat(visitorId, matId, state, at, boot = null) {
    const mat = this.requireMat(matId);
    if (mat.health === 'lost') {
      this.log('mat-event-dropped-sensor-lost', at, { matId, visitorId, state, boot });
      return { ignored: true, reason: 'sensor-lost', matId };
    }
    const active = state === 'on';
    mat.active = active;
    mat.activeVisitor = active ? visitorId : null;
    mat.last = { visitorId, state, at, boot: boot === null ? null : String(boot) };
    const occupancy = this.ingestPresence({
      visitorId, sourceId: matId, sourceKind: 'mat', regions: mat.regions, active, at, boot,
    });
    this.log('mat', at, { matId, visitorId, state, boot: boot === null ? null : String(boot), occupancyByArea: this.countsByArea() });
    this.reevaluateQueued(at);
    return { ignored: false, mat: { ...mat, regions: [...mat.regions] }, occupancy };
  }

  /** 室内按钮等其他来源的区域信号（观察区域可以与垫重叠）。 */
  handleButton(visitorId, regionId, state, at, sourceId = null) {
    const source = sourceId ?? `button:${regionId}`;
    const active = state === 'on' || state === 'pressed' || state === true;
    const occupancy = this.ingestPresence({
      visitorId, sourceId: source, sourceKind: 'button', regions: [regionId], active, at,
    });
    this.log('button', at, { source, visitorId, region: regionId, state });
    this.reevaluateQueued(at);
    return { occupancy };
  }

  countsByArea() {
    const out = {};
    for (const areaId of this.areas.keys()) out[areaId] = this.occupantsOfArea(areaId).length;
    return out;
  }

  // ------------------------------------------------------------ 门态与布置

  observeDoor(doorId, state, at, source = 'doorObserved') {
    const door = this.requireDoor(doorId);
    if (!['open', 'closed', 'unknown'].includes(state)) {
      throw new SimulationError(`门 ${doorId} 的状态非法：${state}（应为 open/closed/unknown）`);
    }
    const previous = door.state;
    door.state = state;
    door.observedAt = at;
    door.observedSource = source;
    this.log('door-observed', at, { door: doorId, state, previous, source });
    this.reevaluateQueued(at);
    return { ...door };
  }

  registerVisitor(visitorId, data = {}, at = this.now) {
    if (this.visitors.has(visitorId)) throw new SimulationError(`通行者已存在：${visitorId}`);
    const visitor = { id: visitorId, need: Number(data.need ?? 0), label: data.label ?? visitorId };
    this.visitors.set(visitorId, visitor);
    this.log('visitor-registered', at, { visitor });
    return visitor;
  }

  addSupporter(staffId, data = {}, at = this.now) {
    if (this.staff.has(staffId)) throw new SimulationError(`支援者已存在：${staffId}`);
    const staff = { id: staffId, name: data.name ?? staffId, role: data.role ?? '支援者', ...data };
    this.staff.set(staffId, staff);
    this.log('supporter-added', at, { staff });
    return staff;
  }

  addArea(areaId, data = {}, at = this.now) {
    if (this.areas.has(areaId)) throw new SimulationError(`区域已存在：${areaId}`);
    const area = {
      id: areaId, capacity: Number(data.capacity ?? 1), width: Number(data.width ?? 0),
      label: data.label ?? areaId, waiting: waitingAreaOf(areaId, data), raw: data,
    };
    this.areas.set(areaId, area);
    this.log('area-added', at, { area: { ...area, raw: undefined } });
    return area;
  }

  addDoor(doorId, data = {}, at = this.now) {
    if (this.doors.has(doorId)) throw new SimulationError(`门已存在：${doorId}`);
    const door = {
      id: doorId, width: Number(data.width ?? 0), state: 'unknown',
      observedAt: null, observedSource: null, label: data.label ?? doorId,
    };
    this.doors.set(doorId, door);
    this.log('door-added', at, { door: { ...door } });
    return door;
  }

  addRoute(routeId, data = {}, at = this.now) {
    if (this.routes.has(routeId)) throw new SimulationError(`路线已存在：${routeId}`);
    const areas = Array.isArray(data.areas) ? data.areas : [];
    const doors = Array.isArray(data.doors) ? data.doors : [];
    for (const areaId of areas) if (!this.areas.has(areaId)) throw new SimulationError(`新路线引用未知区域 ${areaId}`);
    for (const doorId of doors) if (!this.doors.has(doorId)) throw new SimulationError(`新路线引用未知门 ${doorId}`);
    const route = { id: routeId, areas: [...areas], doors: [...doors], label: data.label ?? routeId };
    this.routes.set(routeId, route);
    this.log('route-added', at, { route: { ...route } });
    return route;
  }

  addMat(matId, regions = [], at = this.now) {
    if (this.mats.has(matId)) throw new SimulationError(`垫已存在：${matId}`);
    const list = Array.isArray(regions) ? regions : [regions];
    const regionIds = new Set([...this.areas.keys(), ...this.doors.keys()]);
    for (const region of list) {
      if (!regionIds.has(region)) throw new SimulationError(`新垫引用未知观察区域 ${region}`);
    }
    const mat = { id: matId, regions: [...list], health: 'ok', active: false, activeVisitor: null, last: null };
    this.mats.set(matId, mat);
    this.log('mat-added', at, { mat: { ...mat } });
    return mat;
  }

  // ------------------------------------------------------------ 可行性评估

  doorCheck(doorId, visitor, role) {
    const door = this.requireDoor(doorId);
    const widthOk = door.width >= visitor.need;
    const openOk = door.state === 'open';
    const check = {
      kind: 'door', role, doorId,
      doorWidth: door.width, need: visitor.need,
      widthOk, state: door.state, openOk, observedAt: door.observedAt,
      ok: widthOk && openOk,
    };
    const blockers = [];
    if (!widthOk) {
      blockers.push({
        code: 'door-too-narrow', severity: 'hard', gate: role === 'entry' ? 'entry' : 'full',
        target: doorId,
        message: `门「${door.label}」(${doorId}) 净宽 ${door.width} 小于通行需求 ${visitor.need}`,
      });
    }
    if (!openOk) {
      blockers.push({
        code: 'door-not-open', severity: 'wait', gate: role === 'entry' ? 'entry' : 'full',
        target: doorId,
        message: `门「${door.label}」(${doorId}) 尚未取得现场开启回证（当前 ${door.state}）；手动扶助不能替代门态确认`,
      });
    }
    return { check, blockers };
  }

  areaCheck(areaId, visitor, excludeVisitorId) {
    const area = this.areas.get(areaId);
    if (!area) throw new SimulationError(`未知区域：${areaId}`);
    const widthOk = area.width >= visitor.need;
    const tight = widthOk && area.width === visitor.need;
    const others = this.occupantsOfArea(areaId).filter((o) => o.visitorId !== excludeVisitorId);
    const capacityOk = others.length < area.capacity;
    const pendingCheck = this.siteChecks.find((c) => c.areaId === areaId && c.status === 'pending' && c.required);
    const check = {
      kind: 'area', areaId, areaWidth: area.width, capacity: area.capacity, need: visitor.need,
      widthOk, tight, occupiedBy: others.map((o) => o.visitorId),
      occupancyStatus: Object.fromEntries(others.map((o) => [o.visitorId, o.status])),
      count: others.length, remaining: Math.max(0, area.capacity - others.length),
      capacityOk, siteHold: Boolean(pendingCheck), ok: widthOk && capacityOk && !pendingCheck,
    };
    const blockers = [];
    if (!widthOk) {
      blockers.push({
        code: 'area-too-narrow', severity: 'hard', gate: 'entry', target: areaId,
        message: `区域「${area.label}」(${areaId}) 转向宽度 ${area.width} 不足以完成需求 ${visitor.need} 的掉头`,
      });
    }
    if (!capacityOk) {
      blockers.push({
        code: 'area-capacity', severity: 'conflict', gate: 'entry', target: areaId,
        message: `区域「${area.label}」(${areaId}) 容量 ${area.capacity}，已被 ${others.map((o) => `${o.visitorId}(${o.status === 'handoff' ? '交接保留' : '在区'})`).join('、')} 占据；同一段只够一台模拟轮椅`,
      });
    }
    if (pendingCheck) {
      blockers.push({
        code: 'site-confirmation-required', severity: 'hold', gate: 'entry', target: areaId,
        checkId: pendingCheck.id,
        message: `区域 ${areaId} 传感器恢复后无法确认访客是否仍在中段，须先取得值守员现场确认（不重合路线不受此限）`,
      });
    }
    return { check, blockers };
  }

  /**
   * 评估一条路线对某访客在 t 时刻是否可走。
   * @param {string} routeId
   * @param {string} visitorId
   * @param {number} at
   * @param {{excludeVisitorId?:string}} [opts] 容量计数时排除的访客（方向变更时排除本人）
   */
  evaluateRoute(routeId, visitorId, at = this.now, opts = {}) {
    const route = this.requireRoute(routeId);
    const visitor = this.requireVisitor(visitorId);
    const excludeVisitorId = opts.excludeVisitorId ?? visitorId;

    const doorChecks = [];
    const doorBlockers = [];
    const seenDoors = new Set();
    route.doors.forEach((doorId, index) => {
      if (seenDoors.has(doorId)) return; // 重复门（frontReturn 的 [front, front]）按同一门态核验
      seenDoors.add(doorId);
      const role = index === 0 ? 'entry' : (index === route.doors.length - 1 ? 'exit' : 'transit');
      const { check, blockers } = this.doorCheck(doorId, visitor, role);
      doorChecks.push(check);
      doorBlockers.push(...blockers);
    });

    const areaChecks = [];
    const areaBlockers = [];
    for (const areaId of route.areas) {
      const { check, blockers } = this.areaCheck(areaId, visitor, excludeVisitorId);
      areaChecks.push(check);
      areaBlockers.push(...blockers);
    }

    const entryDoorId = route.doors[0];
    const entryBlockers = doorBlockers.filter((b) => b.gate === 'entry' && b.target === entryDoorId)
      .concat(areaBlockers); // 进入路线区域所需的转向/容量/现场确认
    const blockers = [...doorBlockers, ...areaBlockers];
    // 去重（同一 code+target）
    const dedup = (list) => {
      const seen = new Set();
      return list.filter((b) => {
        const key = `${b.code}:${b.target}:${b.checkId ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const entry = dedup(entryBlockers);
    const all = dedup(blockers);

    return {
      routeId, visitorId, at, need: visitor.need,
      checks: [...doorChecks, ...areaChecks],
      entryChecks: [doorChecks.find((c) => c.doorId === entryDoorId) ?? doorChecks[0], ...areaChecks].filter(Boolean),
      blockers: all,
      entryBlockers: entry,
      entryReady: entry.length === 0,
      fullReady: all.length === 0,
      feasible: all.length === 0,
    };
  }

  /** 某访客当前可考虑的全部路线/入口（申请尚未进入时用于改选其他入口）。 */
  alternativesFor(visitorId, at = this.now) {
    this.requireVisitor(visitorId);
    return [...this.routes.values()].map((route) => {
      const assessment = this.evaluateRoute(route.id, visitorId, at);
      return {
        routeId: route.id, label: route.label, doors: [...route.doors], areas: [...route.areas],
        entryReady: assessment.entryReady, fullReady: assessment.fullReady,
        blockers: assessment.blockers,
      };
    });
  }

  /** 找出某访客当前在中段时，朝向目标门/路线的方向计划（纯计算，不改变状态）。 */
  planDirection(visitorId, target, at = this.now) {
    const visitor = this.requireVisitor(visitorId);
    const passage = this.activePassageFor(visitorId);
    let routeId = null;
    let direction = null;
    let targetDoor = null;
    let basis = null;

    if (this.routes.has(target)) {
      routeId = target;
      const route = this.routes.get(routeId);
      const entryDoor = passage?.entryDoor ?? route.doors[0];
      targetDoor = route.doors.at(-1);
      direction = targetDoor === entryDoor ? 'return' : 'through';
      basis = 'route';
    } else if (this.doors.has(target)) {
      targetDoor = target;
      const entryDoor = passage?.entryDoor ?? this.applications
        .filter((a) => a.visitorId === visitorId)
        .map((a) => this.routes.get(a.routeId).doors[0])
        .find(Boolean) ?? target;
      direction = target === entryDoor ? 'return' : 'through';
      const candidates = [...this.routes.values()].filter((r) => r.doors.includes(target)
        && r.areas.some((a) => (passage ? this.passageAreas(passage).includes(a) : true)));
      const score = (r) => {
        let s = 0;
        if (direction === 'return') {
          if (r.doors.every((d) => d === target)) s += 10;
          if (r.doors[0] === entryDoor && r.doors.at(-1) === target) s += 5;
        } else {
          if (r.doors[0] === entryDoor && r.doors.at(-1) === target) s += 10;
          if (r.doors[0] === entryDoor) s += 3;
        }
        if (r.areas.length) s += 1;
        return s;
      };
      candidates.sort((a, b) => score(b) - score(a));
      const chosen = candidates[0];
      if (chosen) routeId = chosen.id;
      basis = 'door';
    } else if (this.staff.has(target)) {
      return { directional: false, compatible: true, reason: `target ${target} 是支援者，仅记录接手指派，不改变方向`, officerId: target, at };
    } else {
      throw new SimulationError(`无法识别的方向目标：${target}（应为门 id、路线 id 或支援者 id）`);
    }

    if (!routeId) {
      return {
        directional: true, compatible: false, at, visitorId, target, direction, targetDoor, routeId: null,
        blockers: [{ code: 'no-route', severity: 'hard', target, message: `布局中没有可实现该方向的路线` }],
        assessment: null,
      };
    }
    const assessment = this.evaluateRoute(routeId, visitorId, at, { excludeVisitorId: visitorId });
    return {
      directional: true, compatible: assessment.fullReady, at, visitorId, target, basis,
      direction, targetDoor, routeId, assessment, blockers: assessment.blockers,
      entryReady: assessment.entryReady, fullReady: assessment.fullReady,
    };
  }

  passageAreas(passage) {
    const route = this.routes.get(passage.routeId);
    return route ? route.areas : [];
  }

  /** 核验“人工接手 + 改变方向”的新方向是否与当时门槛、门态、占用兼容（不产生副作用的版本见 planDirection）。 */
  verifyDirectionChange(visitorId, target, at) {
    return this.planDirection(visitorId, target, at);
  }

  // ------------------------------------------------------------ 登记申请

  ask(visitorId, routeId, at, options = {}) {
    this.requireVisitor(visitorId);
    const route = this.requireRoute(routeId);
    const id = this.nextId('A', 'app');
    const assessment = this.evaluateRoute(routeId, visitorId, at);

    let status;
    if (assessment.entryBlockers.some((b) => b.severity === 'hard')) status = 'infeasible';
    else if (assessment.entryBlockers.length > 0) status = 'queued';
    else status = 'ready';

    const app = {
      id,
      visitorId,
      routeId,
      requestedAt: at,
      source: options.source ?? 'event',
      note: options.note ?? null,
      status,
      entryReady: assessment.entryReady,
      throughReady: assessment.fullReady,
      blockers: assessment.blockers,
      entryBlockers: assessment.entryBlockers,
      boundPassageId: null,
      redirectedFrom: null,
      queueAreas: route.areas,
      assessment,
    };
    this.applications.push(app);
    for (const areaId of route.areas) {
      if (status === 'queued') {
        if (!this.queueByArea.has(areaId)) this.queueByArea.set(areaId, new Set());
        this.queueByArea.get(areaId).add(id);
      }
    }
    const decision = {
      id: this.nextId('D', 'decision'), at, type: 'ask', appId: id,
      visitorId, routeId, outcome: status,
      entryReady: assessment.entryReady, throughReady: assessment.fullReady,
      blockers: assessment.blockers,
    };
    this.decisions.push(decision);
    this.log('ask', at, {
      appId: id, visitorId, routeId, outcome: status,
      entryBlockers: assessment.entryBlockers.map((b) => `${b.code}:${b.target}`),
      fullBlockers: assessment.blockers.map((b) => `${b.code}:${b.target}`),
    });
    return { application: app, decision, assessment };
  }

  /** 条件变化后重新评估所有排队申请（FIFO 公平：按申请时刻排序）。 */
  reevaluateQueued(at = this.now) {
    const changed = [];
    const queued = this.applications
      .filter((a) => a.status === 'queued')
      .sort((a, b) => a.requestedAt - b.requestedAt || (a.id < b.id ? -1 : 1));
    for (const app of queued) {
      const assessment = this.evaluateRoute(app.routeId, app.visitorId, at);
      app.entryReady = assessment.entryReady;
      app.throughReady = assessment.fullReady;
      app.blockers = assessment.blockers;
      app.entryBlockers = assessment.entryBlockers;
      if (assessment.entryReady) {
        app.status = 'ready';
        for (const areaId of app.queueAreas) this.queueByArea.get(areaId)?.delete(app.id);
        const decision = {
          id: this.nextId('D', 'decision'), at, type: 'queue-released', appId: app.id,
          visitorId: app.visitorId, routeId: app.routeId, outcome: 'ready',
          throughReady: assessment.fullReady,
        };
        this.decisions.push(decision);
        this.log('queue-released', at, { appId: app.id, visitorId: app.visitorId, routeId: app.routeId });
        changed.push(app.id);
      }
    }
    return changed;
  }

  // ------------------------------------------------------------ 进入回证 / 通行

  /**
   * acceptEntry 是真实的前门（入口门）回证：证明访客已实际进入。
   * 垫信号只是观察，不能替代该回证。
   */
  acceptEntry(visitorId, doorId, at, appId = null) {
    this.requireVisitor(visitorId);
    this.requireDoor(doorId);
    let app = null;
    if (appId) {
      app = this.applications.find((a) => a.id === appId && a.visitorId === visitorId) ?? null;
      if (!app) throw new SimulationError(`回证引用了不存在的申请 ${appId}`);
    } else {
      const candidates = this.applications.filter((a) => {
        if (a.visitorId !== visitorId) return false;
        if (['completed', 'cancelled', 'superseded'].includes(a.status)) return false;
        return this.routes.get(a.routeId).doors[0] === doorId;
      });
      app = candidates.find((a) => a.status === 'ready' || a.status === 'queued') ?? candidates[0] ?? null;
    }

    const passage = {
      id: this.nextId('PS', 'passage'),
      visitorId,
      entryDoor: doorId,
      enteredAt: at,
      entryReceipt: { at, door: doorId, source: 'acceptEntry' },
      appId: app?.id ?? null,
      originRouteId: app?.routeId ?? null,
      routeId: app?.routeId ?? null,
      direction: null,
      targetDoor: null,
      status: 'inside',
      handoverId: null,
      lastDoorZone: null,
      staleExitReports: [],
      completedAt: null,
      actualExitAt: null,
      exit: null,
    };
    this.passages.set(passage.id, passage);
    this.activePassageByVisitor.set(visitorId, passage.id);
    if (app) {
      app.status = 'active';
      app.boundPassageId = passage.id;
    }
    this.log('accept-entry', at, {
      passageId: passage.id, visitorId, door: doorId, appId: app?.id ?? null, routeId: passage.routeId,
    });
    return passage;
  }

  /** 值守员确认实际接手；若给出 target（门/路线），同时核实并应用方向变更。 */
  manualTake(visitorId, target = null, at = this.now, officerId = null, options = {}) {
    this.requireVisitor(visitorId);
    const officer = officerId ? this.staff.get(officerId) : null;
    const record = {
      id: this.nextId('H', 'handover'),
      visitorId,
      at,
      officerId: officerId ?? null,
      officerName: officer?.name ?? options.officerName ?? '值守员（现场）',
      target: target ?? null,
      note: options.note ?? null,
      kind: options.kind ?? 'manual-takeover',
      directionChange: null,
    };
    this.handoverRecords.push(record);
    this.log('manual-take', at, { handoverId: record.id, visitorId, target, officerId: record.officerId });

    const passage = this.activePassageFor(visitorId);
    if (passage) {
      passage.handoverId = record.id;
      passage.status = 'handed-over';
    }

    if (target !== null && target !== undefined && target !== '') {
      const verification = this.verifyDirectionChange(visitorId, target, at);
      record.directionChange = verification;
      this.decisions.push({
        id: this.nextId('D', 'decision'), at, type: 'direction-change-verified',
        handoverId: record.id, visitorId, target,
        compatible: verification.compatible,
        direction: verification.direction ?? null,
        routeId: verification.routeId ?? null,
        targetDoor: verification.targetDoor ?? null,
        blockers: verification.blockers ?? [],
      });

      if (verification.directional && verification.compatible) {
        if (passage) {
          passage.direction = verification.direction;
          passage.targetDoor = verification.targetDoor;
          passage.routeId = verification.routeId;
          passage.status = verification.direction === 'return' ? 'returning' : 'continue-through';

          // 把方向变更落到对应申请上：原申请标记为 superseded，新路线申请激活；
          // 若访客此前没有该路线的申请（现场改走另一条路），则以“接手改向”补登一条。
          let targetApp = this.applications
            .filter((a) => a.visitorId === visitorId && a.routeId === verification.routeId)
            .sort((a, b) => b.requestedAt - a.requestedAt)[0];
          if (!targetApp) {
            const created = this.ask(visitorId, verification.routeId, at, {
              source: 'direction-change',
              note: `值守员接手后改向：${verification.direction === 'return' ? '退回' : '继续走向'} ${verification.targetDoor ?? verification.routeId}`,
            });
            targetApp = created.application;
          }
          if (targetApp) {
            if (passage.appId && passage.appId !== targetApp.id) {
              const origin = this.applications.find((a) => a.id === passage.appId);
              if (origin && origin.status === 'active') {
                origin.status = 'superseded';
                origin.redirectedTo = targetApp.id;
              }
            }
            targetApp.status = 'active';
            targetApp.boundPassageId = passage.id;
            passage.appId = targetApp.id;
          }
        }
        this.log('direction-changed', at, {
          handoverId: record.id, visitorId, direction: verification.direction,
          routeId: verification.routeId, targetDoor: verification.targetDoor,
          appliedToPassage: Boolean(passage),
        });
      } else if (verification.directional) {
        this.log('direction-change-rejected', at, {
          handoverId: record.id, visitorId, target,
          blockers: verification.blockers.map((b) => `${b.code}:${b.target}`),
        });
      }
    }
    return record;
  }

  // ------------------------------------------------------------ 退出报告 / 旧 boot

  classifyBoot(source) {
    if (source === null || source === undefined) return 'local';
    const key = String(source);
    if (this.oldBoots.has(key)) return 'stale';
    if (this.currentBoot !== null && this.currentBoot !== undefined && key === String(this.currentBoot)) return 'current';
    // 没有推断出当前代次时：显式标注的旧代次之外，按本地可信报告处理需要调用方传 null；
    // 这里对“带数字来源且与当前垫来源不同”的报告保守判为 stale。
    if (this.currentBoot !== null && this.currentBoot !== undefined) return 'stale';
    return 'current';
  }

  /**
   * 录入退出报告。source 为 boot 代次（case 事件尾部数字）。
   * 旧 boot 报告只与具名通行者的记录相关联，绝不用来清空当前中段占用或影响其他通行者。
   */
  reportExit(visitorId, doorId, at, source = null) {
    this.requireVisitor(visitorId);
    if (doorId) this.requireDoor(doorId);
    const generation = this.classifyBoot(source);
    const report = {
      id: this.nextId('E', 'exit'),
      visitorId, door: doorId ?? null, at,
      source: source === null || source === undefined ? null : String(source),
      generation, // current | stale | local
      passageId: null,
      consistent: null,
      status: 'received',
      appliedToOccupancy: false,
      reasons: [],
    };
    this.exitReports.push(report);
    this.log('exit-report-received', at, {
      reportId: report.id, visitorId, door: doorId, source: report.source, generation,
    });

    const passage = this.activePassageFor(visitorId);
    if (!passage) {
      report.status = 'unmatched';
      report.reasons.push('没有该通行者的在途通行记录；报告仅存档，不改变任何占用');
      this.log('exit-unmatched', at, { reportId: report.id, visitorId });
      return report;
    }
    report.passageId = passage.id;

    const expectedDoor = passage.targetDoor ?? passage.exit?.door ?? passage.entryDoor;
    if (doorId && expectedDoor && doorId !== expectedDoor) {
      report.consistent = false;
      report.reasons.push(`退出门 ${doorId} 与已核实方向门 ${expectedDoor} 不一致`);
    } else {
      report.consistent = true;
    }

    if (generation === 'stale') {
      report.status = 'stale-correlated';
      report.appliedToOccupancy = false;
      passage.staleExitReports.push(report.id);
      report.reasons.push(`来自旧 boot(${report.source})/上一班的退出报告，只能用于相应通行者 ${visitorId} 的对账，不能作为当前真正离场依据`);
      this.decisions.push({
        id: this.nextId('D', 'decision'), at, type: 'stale-exit-correlated',
        reportId: report.id, visitorId, passageId: passage.id, applied: false,
        message: '旧退出消息已按具名通行者归档，未清空中段占用',
      });
      this.log('stale-exit-not-applied', at, { reportId: report.id, visitorId, passageId: passage.id });
      return report;
    }

    if (!report.consistent) {
      report.status = 'inconsistent-held';
      report.appliedToOccupancy = false;
      this.createSiteCheck(doorId ? this.doorAreaHint(doorId) : null, at, {
        reason: 'exit-door-mismatch', visitors: [visitorId], reportId: report.id,
      });
      this.log('exit-inconsistent-held', at, { reportId: report.id, visitorId });
      return report;
    }

    report.status = 'accepted';
    report.appliedToOccupancy = true;
    this.completePassage(passage, {
      at, exitDoor: doorId ?? expectedDoor,
      evidence: generation === 'local' ? 'local-exit-report' : `exit:boot-${report.source}`,
      reportId: report.id,
    });
    return report;
  }

  doorAreaHint(doorId) {
    for (const [areaId, area] of this.areas) {
      if (this.routes) {
        for (const route of this.routes.values()) {
          if (route.doors.includes(doorId) && route.areas.includes(areaId)) return areaId;
        }
      }
    }
    return null;
  }

  completePassage(passage, { at, exitDoor, evidence, reportId = null }) {
    passage.status = 'completed';
    passage.completedAt = at;
    passage.actualExitAt = at;
    passage.exit = { door: exitDoor, at, evidence, reportId };
    this.activePassageByVisitor.delete(passage.visitorId);

    // 权威离场：清除该访客的融合轨迹占用。
    const track = this.tracks.get(passage.visitorId);
    if (track) {
      track.areas.clear();
      track.departedAt = at;
    }
    for (const app of this.applications.filter((candidate) => candidate.visitorId === passage.visitorId)) {
      if (app.boundPassageId === passage.id && app.status === 'active') app.status = 'completed';
    }
    this.log('visitor-actually-departed', at, {
      passageId: passage.id, visitorId: passage.visitorId, exitDoor, evidence, reportId,
    });
    this.decisions.push({
      id: this.nextId('D', 'decision'), at, type: 'true-departure',
      visitorId: passage.visitorId, passageId: passage.id, door: exitDoor, evidence,
    });
    this.reevaluateQueued(at);
  }

  // ------------------------------------------------------------ 传感器丢失 / 恢复 / 现场回报

  markSensorsLost(matIds, at = this.now, reason = 'sensor-fault') {
    const ids = Array.isArray(matIds) ? matIds : [matIds];
    const outage = { id: this.nextId('OUT', 'outage'), mats: [], at, reason, status: 'lost' };
    for (const matId of ids) {
      const mat = this.requireMat(matId);
      mat.health = 'lost';
      outage.mats.push(matId);
      this.log('sensor-lost', at, { matId, reason });
    }
    this.sensorOutages.push(outage);
    return outage;
  }

  createSiteCheck(areaId, at, { reason, visitors = [], reportId = null } = {}) {
    const existing = this.siteChecks.find((c) => c.areaId === areaId && c.status === 'pending');
    if (existing) return existing;
    const check = {
      id: this.nextId('SC', 'site'),
      areaId, at, reason: reason ?? 'occupancy-uncertain',
      required: true, status: 'pending', visitors: [...visitors],
      reportId, resolvedAt: null, resolution: null, officerId: null,
    };
    this.siteChecks.push(check);
    this.log('site-confirmation-required', at, { checkId: check.id, areaId, reason });
    return check;
  }

  /**
   * 传感器恢复：若恢复区域的占用无法由可信轨迹确定（存在 handoff/未清轨迹），
   * 保留现场确认要求；若已有权威离场证据使区域确定为空，则直接解除。
   * 不重合路线的办理不被该 hold 阻断（评估时只检查路线自身区域）。
   */
  recoverSensors(matIds, at = this.now, options = {}) {
    const ids = Array.isArray(matIds) ? matIds : [matIds];
    const touchedAreas = new Set();
    for (const matId of ids) {
      const mat = this.requireMat(matId);
      mat.health = 'ok';
      for (const region of mat.regions) if (this.areas.has(region)) touchedAreas.add(region);
      for (const [areaId, pairs] of this.overlapByArea) {
        if (pairs.some((p) => p.a === matId || p.b === matId)) touchedAreas.add(areaId);
      }
      this.log('sensor-recovered', at, { matId, drill: Boolean(options.drill) });
    }
    const outcomes = [];
    for (const areaId of touchedAreas) {
      const occupants = this.occupantsOfArea(areaId);
      const uncertain = occupants.some((o) => o.status === 'handoff');
      const outcome = { areaId, at, occupants, outcome: uncertain ? 'confirmation-required' : 'known', drill: Boolean(options.drill) };
      if (uncertain) {
        const check = this.createSiteCheck(areaId, at, {
          reason: 'sensor-recovery-unknown-occupancy',
          visitors: occupants.map((o) => o.visitorId),
        });
        outcome.siteCheckId = check.id;
      } else {
        // 占用已知：若该区域此前有遗留 pending 检查且现在确无不确定轨迹，保持检查直到现场回报？
        // 这里仅当区域完全无占用且最后离场有权威证据时自动关闭；否则保留人工确认。
        const pending = this.siteChecks.find((c) => c.areaId === areaId && c.status === 'pending');
        if (pending && occupants.length === 0) {
          const lastDeparture = [...this.passages.values()]
            .filter((p) => p.visitorId && p.completedAt !== null)
            .sort((a, b) => b.completedAt - a.completedAt)[0];
          const recentExitForArea = lastDeparture && this.routes.get(lastDeparture.originRouteId ?? lastDeparture.routeId)?.areas.includes(areaId);
          if (recentExitForArea) {
            pending.status = 'auto-resolved';
            pending.resolvedAt = at;
            pending.resolution = 'authoritative-exit-before-recovery';
            this.log('site-check-auto-resolved', at, { checkId: pending.id, areaId });
            outcome.siteCheckId = pending.id;
            outcome.outcome = 'resolved-by-authoritative-exit';
          }
        }
      }
      outcomes.push(outcome);
    }
    this.reevaluateQueued(at);
    return outcomes;
  }

  /** 值守员现场回报：可确认某区域占用名单（或某访客状态），解除/更新现场确认。 */
  submitFieldReport({ target, text = '', officerId = null, officerName = null, at = this.now, occupants = undefined, confirms = null } = {}) {
    if (!target) throw new SimulationError('现场回报需要 target（区域 id 或通行者 id）');
    const report = {
      id: this.nextId('FR', 'field'), at, target, text,
      officerId: officerId ?? null, officerName: officerName ?? (officerId ? this.staff.get(officerId)?.name : null) ?? '值守员（现场）',
      occupants: Array.isArray(occupants) ? [...occupants] : null,
      confirms,
    };
    this.fieldReports.push(report);
    this.log('field-report', at, { reportId: report.id, target, text, officer: report.officerName });

    if (this.areas.has(target)) {
      const check = this.siteChecks.find((c) => c.areaId === target && c.status === 'pending');
      if (check) {
        check.status = 'confirmed';
        check.resolvedAt = at;
        check.resolution = 'field-report';
        check.officerId = report.officerId;
        check.fieldReportId = report.id;
      }
      if (Array.isArray(occupants)) this.reconcileAreaOccupancy(target, occupants, at, report.id);
      this.reevaluateQueued(at);
    } else if (this.visitors.has(target)) {
      const passage = this.activePassageFor(target);
      if (passage) {
        passage.fieldReports = passage.fieldReports ?? [];
        passage.fieldReports.push(report.id);
      }
    }
    return report;
  }

  /** 以现场回报为准修正区域占用（抽象登记，不伪造垫证据）。 */
  reconcileAreaOccupancy(areaId, visitorIds, at, reportId) {
    const wanted = new Set(visitorIds);
    for (const track of this.tracks.values()) {
      const presence = track.areas.get(areaId);
      if (!presence) continue;
      if (!wanted.has(track.visitorId)) {
        track.areas.delete(areaId);
        this.log('occupancy-corrected-empty', at, { area: areaId, visitorId: track.visitorId, reportId });
      } else {
        presence.status = 'observed';
        presence.handoff = null;
        presence.sources.add(`field-report:${reportId}`);
      }
    }
    for (const visitorId of wanted) {
      if (!this.visitors.has(visitorId)) continue;
      const track = this.trackFor(visitorId);
      if (!track.areas.has(areaId)) {
        track.areas.set(areaId, {
          status: 'observed', sources: new Set([`field-report:${reportId}`]), since: at, updatedAt: at, handoff: null,
        });
      }
    }
  }

  // ------------------------------------------------------------ 事件元组回放

  /** 处理一条脚本事件元组（case.json events 的元素）。 */
  processEvent(tuple) {
    if (!Array.isArray(tuple)) throw new SimulationError(`事件必须是数组：${JSON.stringify(tuple)}`);
    const [kind, ...rest] = tuple;
    const timeOf = (idx) => {
      const value = tuple[idx];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new SimulationError(`事件 ${kind} 的第 ${idx + 1} 项应为时间数字，实际为 ${JSON.stringify(value)}`);
      }
      return value;
    };
    switch (kind) {
      case 'doorObserved': {
        const [doorId, state] = rest;
        const at = timeOf(3);
        this.now = Math.max(this.now, at);
        return this.observeDoor(doorId, state, at);
      }
      case 'ask': {
        const [visitorId, routeId] = rest;
        const at = timeOf(3);
        this.now = Math.max(this.now, at);
        return this.ask(visitorId, routeId, at);
      }
      case 'mat': {
        const [visitorId, matId, state, , boot] = rest;
        const at = timeOf(4);
        this.now = Math.max(this.now, at);
        return this.handleMat(visitorId, matId, state, at, boot ?? null);
      }
      case 'button': {
        const [visitorId, regionId, state, , sourceId] = rest;
        const at = timeOf(4);
        this.now = Math.max(this.now, at);
        return this.handleButton(visitorId, regionId, state, at, sourceId ?? null);
      }
      case 'acceptEntry': {
        const [visitorId, doorId, , appId] = rest;
        const at = timeOf(3);
        this.now = Math.max(this.now, at);
        return this.acceptEntry(visitorId, doorId, at, appId ?? null);
      }
      case 'manualTake': {
        const [visitorId, target, , officerId] = rest;
        const at = timeOf(3);
        this.now = Math.max(this.now, at);
        return this.manualTake(visitorId, target ?? null, at, officerId ?? null);
      }
      case 'exit': {
        const [visitorId, doorId, , boot] = rest;
        const at = timeOf(3);
        this.now = Math.max(this.now, at);
        return this.reportExit(visitorId, doorId, at, boot ?? null);
      }
      case 'addSupporter': {
        const [staffId, data] = rest;
        const at = timeOf(2);
        this.now = Math.max(this.now, at);
        return this.addSupporter(staffId, data ?? {}, at);
      }
      case 'registerVisitor': {
        const [visitorId, data] = rest;
        const at = timeOf(2);
        this.now = Math.max(this.now, at);
        return this.registerVisitor(visitorId, data ?? {}, at);
      }
      case 'updateDoor': {
        const [doorId, width] = rest;
        const at = timeOf(2);
        this.now = Math.max(this.now, at);
        return this.applyLayoutPatch({ door: doorId, width, phase: 'event' }, at);
      }
      case 'sensorLost': {
        const [matIds] = rest;
        const at = timeOf(2);
        this.now = Math.max(this.now, at);
        return this.markSensorsLost(Array.isArray(matIds) ? matIds : [matIds], at);
      }
      case 'sensorRecover': {
        const [matIds] = rest;
        const at = timeOf(2);
        this.now = Math.max(this.now, at);
        return this.recoverSensors(Array.isArray(matIds) ? matIds : [matIds], at);
      }
      case 'fieldReport': {
        const [target, text, , officerId] = rest;
        const at = timeOf(2);
        this.now = Math.max(this.now, at);
        return this.submitFieldReport({ target, text: text ?? '', at, officerId: officerId ?? null });
      }
      default:
        throw new SimulationError(`未知事件类型：${kind}`);
    }
  }

  replay(events = this.spec.events) {
    for (const tuple of events) this.processEvent(tuple);
    return this;
  }
}

/** 按既定控制顺序跑完整场景：布局控制项生效 -> 事件回放 -> 控制 contingency。 */
export function runScenario(rawCase, options = {}) {
  const sim = new Simulation(rawCase, options);
  sim.applyControlDirectives();
  sim.replay();
  sim.runControlContingency();
  return sim;
}
