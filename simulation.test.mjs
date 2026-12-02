// 无障碍样间通行模拟：规则与脚本场景的完整测试。
// 运行：npm test（node --test 会同时发现本文件与 inspect-inputs.test.mjs）。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Simulation, runScenario } from './src/engine.mjs';
import { buildReport, formatTextReport } from './src/report.mjs';
import { runCaseFile } from './src/runner.mjs';
import * as showroom from './index.mjs';

const caseUrl = new URL('./inputs/case.json', import.meta.url);
const entryUrl = new URL('./simulate.mjs', import.meta.url);
const entryPath = fileURLToPath(entryUrl);
const casePath = fileURLToPath(caseUrl);

async function loadCase() {
  return JSON.parse(await readFile(caseUrl, 'utf8'));
}

/** 构造与 case.json 同构、但事件为空的最小夹具（back 初始宽 5，未做加宽）。 */
function baseFixture(overrides = {}) {
  return {
    name: 'unit-fixture',
    areas: {
      mid: { capacity: 1, width: 6 },
      eastWait: { capacity: 2, width: 8 },
    },
    doors: {
      front: { width: 7 },
      back: { width: 5 },
      side: { width: 7 },
    },
    routes: {
      frontBack: { areas: ['mid'], doors: ['front', 'back'] },
      backFront: { areas: ['mid'], doors: ['back', 'front'] },
      sideOnly: { areas: ['eastWait'], doors: ['side'] },
      frontReturn: { areas: ['mid'], doors: ['front', 'front'] },
    },
    visitors: { P: { need: 6 }, Q: { need: 5 }, U: { need: 4 }, V: { need: 6 }, W: { need: 4 } },
    mats: {
      p1: ['front', 'mid'],
      p2: ['mid', 'back'],
      p3: ['eastWait'],
    },
    overlap: [['p1', 'p2', 'mid']],
    events: [],
    control: {},
    ...overrides,
  };
}

/** 建引擎、应用控制项，并只回放 events[0..through]（含）。 */
function stepped(raw, through) {
  const sim = new Simulation(raw);
  sim.applyControlDirectives();
  for (let i = 0; i <= through; i += 1) sim.processEvent(raw.events[i]);
  return sim;
}

// --------------------------------------------------------------- 脚本端到端

test('内置 case 完整回放：登记/融合/接手/旧 boot/真正离场结论正确', async () => {
  const raw = await loadCase();
  const sim = runScenario(raw);
  const report = buildReport(sim);

  assert.equal(report.ok, true);
  assert.equal(report.boot.current, '2'); // 所有 mat 事件来自 boot 2
  assert.equal(report.counts.applications, 5); // P×2、Q×2、U×1
  assert.equal(report.counts.passages, 1);
  assert.equal(report.counts.handover, 1);
  assert.equal(report.counts.exitReports, 2);
  assert.equal(report.counts.staleExitReports, 1);
  assert.equal(report.counts.layoutRevisions, 1);

  const byId = Object.fromEntries(report.applications.map((a) => [a.id, a]));
  assert.equal(byId['A-1'].visitorId, 'P');
  assert.equal(byId['A-1'].routeId, 'frontBack');
  assert.equal(byId['A-1'].status, 'superseded'); // t6 改向到退回路线
  assert.equal(byId['A-2'].routeId, 'frontReturn');
  assert.equal(byId['A-2'].status, 'completed');
  assert.equal(byId['A-3'].visitorId, 'Q');
  assert.equal(byId['A-3'].routeId, 'backFront');
  assert.equal(byId['A-3'].status, 'ready'); // t8 P 离场后队列释放
  assert.equal(byId['A-4'].visitorId, 'U');
  assert.equal(byId['A-4'].routeId, 'sideOnly');
  assert.equal(byId['A-4'].status, 'queued'); // side 门无开启回证
  assert.equal(byId['A-5'].status, 'ready'); // t9 重新申请时条件齐备

  const passage = report.passages[0];
  assert.equal(passage.visitorId, 'P');
  assert.equal(passage.entryDoor, 'front');
  assert.equal(passage.enteredAt, 3); // 真实前门回证
  assert.equal(passage.originRouteId, 'frontBack');
  assert.equal(passage.routeId, 'frontReturn'); // 接手改向后的路线
  assert.equal(passage.direction, 'return');
  assert.equal(passage.targetDoor, 'front');
  assert.equal(passage.status, 'completed');
  assert.equal(passage.actualExitAt, 8); // t8 新 boot 退出才是真正离场
  assert.equal(passage.exit.door, 'front');
  assert.match(passage.exit.evidence, /boot-2/);

  const handover = report.handover[0];
  assert.equal(handover.visitorId, 'P');
  assert.equal(handover.at, 6);
  assert.match(handover.officerName, /值守员/);
  assert.equal(handover.directionChange.compatible, true);
  assert.equal(handover.directionChange.direction, 'return');
  assert.equal(handover.directionChange.routeId, 'frontReturn');

  const [stale, current] = report.exitReports;
  assert.equal(stale.source, '1');
  assert.equal(stale.generation, 'stale');
  assert.equal(stale.status, 'stale-correlated');
  assert.equal(stale.appliedToOccupancy, false);
  assert.equal(current.source, '2');
  assert.equal(current.generation, 'current');
  assert.equal(current.status, 'accepted');
  assert.equal(current.appliedToOccupancy, true);

  assert.deepEqual(report.situation.occupancy.find((o) => o.areaId === 'mid').occupied, []);
  assert.deepEqual(report.situation.occupancy.find((o) => o.areaId === 'eastWait').occupied, []);
  assert.equal(report.situation.trueDepartures.length, 1);
  assert.equal(report.situation.trueDepartures[0].visitorId, 'P');
  assert.equal(report.situation.trueDepartures[0].at, 8);

  const waiting = report.waitingAreas.find((w) => w.areaId === 'eastWait');
  assert.equal(waiting.capacity, 2);
  assert.equal(waiting.remaining, 2);
  assert.equal(waiting.arrangements.length, 1);
  assert.equal(waiting.arrangements[0].visitorId, 'U');
  assert.equal(waiting.arrangements[0].widthFits, true);
  assert.equal(waiting.arrangements[0].status, 'queued');

  const qReady = report.situation.routeReadiness.filter((r) => r.visitorId === 'Q');
  assert.ok(qReady.every((r) => r.fullReady === true));
  const u = report.situation.routeReadiness.find((r) => r.visitorId === 'U');
  assert.equal(u.fullReady, false);
  assert.ok(u.blockers.some((b) => b.code === 'door-not-open' && b.target === 'side'));

  const types = report.decisions.map((d) => d.type);
  assert.ok(types.includes('direction-change-verified'));
  assert.ok(types.includes('stale-exit-correlated'));
  assert.ok(types.includes('true-departure'));
  assert.ok(types.includes('queue-released'));

  const briefing = report.briefing.join('\n');
  assert.match(briefing, /旧 boot/);
  assert.match(briefing, /t=8/);
  assert.match(briefing, /eastWait/);

  // 报告必须可 JSON 序列化（HTTP/CLI 共用）。
  assert.doesNotThrow(() => JSON.stringify(report));
});

test('runCaseFile 从文件路径返回报告与模拟器', async () => {
  const { report, sim, file } = await runCaseFile(casePath);
  assert.ok(file.endsWith('case.json'));
  assert.equal(report.counts.applications, 5);
  assert.ok(sim instanceof Simulation);
});

// --------------------------------------------------------------- 多源融合顺序

test('p1 离开先于 p2 到达时，重叠中段保持 P 的交接占用而不是被划空', async () => {
  const raw = await loadCase();

  // 只回放至 t4 的 p1 off（事件下标 5），p2 on（下标 7）尚未发生。
  const beforeP2 = stepped(raw, 5);
  const midAfterOff = beforeP2.occupantsOfArea('mid');
  assert.equal(midAfterOff.length, 1); // 去重后仍是一个访客
  assert.equal(midAfterOff[0].visitorId, 'P');
  assert.equal(midAfterOff[0].status, 'handoff'); // 交接保留
  assert.equal(midAfterOff[0].handoff.to, 'p2');
  assert.ok(beforeP2.audit.some((e) => e.type === 'presence-handoff-retained'));

  // t4 Q 的申请此时必须被中段容量与后门未回证挡住。
  const withQ = stepped(raw, 6);
  const qApp = withQ.applications.find((a) => a.visitorId === 'Q' && a.requestedAt === 4);
  assert.equal(qApp.status, 'queued');
  assert.ok(qApp.entryBlockers.some((b) => b.code === 'area-capacity' && b.target === 'mid'));
  assert.ok(qApp.entryBlockers.some((b) => b.code === 'door-not-open' && b.target === 'back'));

  // t5 p2 on 到达：同一 P 被重叠融合，状态转回 observed，仍只有一个占用者。
  const afterP2 = stepped(raw, 7);
  const midAfterP2 = afterP2.occupantsOfArea('mid');
  assert.equal(midAfterP2.length, 1);
  assert.equal(midAfterP2[0].visitorId, 'P');
  assert.equal(midAfterP2[0].status, 'observed');
  assert.deepEqual(midAfterP2[0].sources, ['p2']);
  assert.ok(afterP2.audit.some((e) => e.type === 'presence-fused'));
});

// --------------------------------------------------------------- 旧 boot 隔离

test('旧 boot 退出只对账相应通行者，不清场、不放行队列；新 boot 退出才离场', async () => {
  const raw = await loadCase();
  const atStaleExit = stepped(raw, 10); // 含 t6 manualTake、back 开启、boot1 旧退出

  const passage = atStaleExit.activePassageFor('P');
  assert.ok(passage);
  assert.equal(passage.status, 'returning'); // 改向 front 已生效
  assert.equal(passage.targetDoor, 'front');
  assert.equal(atStaleExit.occupantsOfArea('mid').length, 1); // 旧退出未清场
  const staleReport = atStaleExit.exitReports[0];
  assert.equal(staleReport.generation, 'stale');
  assert.equal(staleReport.appliedToOccupancy, false);
  assert.equal(staleReport.passageId, passage.id);
  assert.ok(!atStaleExit.decisions.some((d) => d.type === 'true-departure'));

  // U 的不重合路线申请照常登记；Q 仍排队。
  const atU = stepped(raw, 11);
  assert.equal(atU.applications.find((a) => a.visitorId === 'U').status, 'queued'); // side 无回证
  assert.equal(atU.applications.find((a) => a.visitorId === 'Q' && a.requestedAt === 4).status, 'queued');

  // t8 boot2 退出 -> 真正离场，Q 队列释放。
  const atNewExit = stepped(raw, 12);
  assert.deepEqual(atNewExit.occupantsOfArea('mid'), []);
  assert.equal(atNewExit.activePassageFor('P'), null);
  assert.equal(atNewExit.applications.find((a) => a.visitorId === 'Q' && a.requestedAt === 4).status, 'ready');
  const current = atNewExit.exitReports[1];
  assert.equal(current.generation, 'current');
  assert.equal(current.appliedToOccupancy, true);

  // t9 Q 再次申请直接就绪。
  const finalSim = stepped(raw, 13);
  const q2 = finalSim.applications.filter((a) => a.visitorId === 'Q');
  assert.equal(q2.length, 2);
  assert.equal(q2[1].status, 'ready');
});

test('无在途记录的退出报告只存档；旧代次来源不会影响其他通行者', () => {
  const sim = new Simulation(baseFixture(), { currentBoot: 2 });
  sim.observeDoor('front', 'open', 1);
  sim.observeDoor('back', 'open', 2);
  sim.ask('P', 'frontBack', 3);
  sim.acceptEntry('P', 'front', 3);
  sim.handleMat('P', 'p1', 'on', 3);
  sim.handleMat('P', 'p1', 'off', 4);
  sim.handleMat('P', 'p2', 'on', 5);
  sim.ask('Q', 'backFront', 6);

  const staleP = sim.reportExit('P', 'front', 6, 1);
  assert.equal(staleP.status, 'stale-correlated');
  assert.equal(sim.occupantsOfArea('mid').length, 1);
  assert.equal(sim.applications.find((a) => a.visitorId === 'Q').status, 'queued');

  const strayQ = sim.reportExit('Q', 'front', 6, 1);
  assert.equal(strayQ.status, 'unmatched');
  assert.equal(strayQ.appliedToOccupancy, false);

  const realP = sim.reportExit('P', 'front', 8, 2);
  assert.equal(realP.status, 'accepted');
  assert.deepEqual(sim.occupantsOfArea('mid'), []);
  assert.equal(sim.applications.find((a) => a.visitorId === 'Q').status, 'ready');
});

// --------------------------------------------------------------- 方向变更核验

test('手动接手是事实，但改向必须按当时宽度/门态/占用核验；扶助不能替代后门开启', () => {
  const sim = new Simulation(baseFixture()); // back 宽 5，且无任何门态观测
  sim.observeDoor('front', 'open', 1);
  sim.ask('P', 'frontBack', 2);
  sim.acceptEntry('P', 'front', 3);
  sim.handleMat('P', 'p1', 'on', 3);
  sim.handleMat('P', 'p1', 'off', 4);
  sim.handleMat('P', 'p2', 'on', 5);

  // t6 值守员接手并要求改向 back（继续穿过后门）：此时 back 既窄于 P 需求又无开启回证。
  const takeReject = sim.manualTake('P', 'back', 6, null, { officerName: '林值守' });
  assert.equal(takeReject.officerName, '林值守'); // 接手事实已记录
  assert.equal(takeReject.directionChange.compatible, false);
  const codes = takeReject.directionChange.blockers.map((b) => b.code);
  assert.ok(codes.includes('door-too-narrow'));
  assert.ok(codes.includes('door-not-open'));
  assert.equal(sim.doors.get('back').state, 'unknown'); // 接手没有改变门态
  const passage = sim.activePassageFor('P');
  assert.equal(passage.targetDoor, null); // 被拒方向未生效
  assert.equal(passage.routeId, 'frontBack');

  // 门槛调整到 6 并取得后门现场开启回证后，同一改向兼容（恰好等于 P 的转向/通行需求 6）。
  sim.applyLayoutPatch({ door: 'back', width: 6 }, 7, 'threshold-adjust');
  sim.observeDoor('back', 'open', 7);
  const takeContinue = sim.manualTake('P', 'back', 7);
  assert.equal(takeContinue.directionChange.compatible, true);
  assert.equal(takeContinue.directionChange.direction, 'through');
  assert.equal(takeContinue.directionChange.routeId, 'frontBack');
  assert.equal(passage.targetDoor, 'back');
  assert.equal(passage.status, 'continue-through');

  // 随后又改回 front 退回：front 已开、宽 7，中段仅本人，核验通过并切换到 frontReturn。
  const takeReturn = sim.manualTake('P', 'front', 8);
  assert.equal(takeReturn.directionChange.compatible, true);
  assert.equal(takeReturn.directionChange.routeId, 'frontReturn');
  assert.equal(passage.direction, 'return');
  assert.equal(passage.targetDoor, 'front');
  const fbApp = sim.applications.find((a) => a.routeId === 'frontBack');
  const frApp = sim.applications.find((a) => a.routeId === 'frontReturn');
  assert.equal(fbApp.status, 'superseded');
  assert.equal(frApp.status, 'active');
});

test('t2 尚未进入时可看到其他入口：frontReturn 立即全程就绪，frontBack 缺后门回证', async () => {
  const raw = await loadCase();
  const sim = stepped(raw, 2); // 只到两条 ask
  const options = sim.alternativesFor('P', 2);
  const fb = options.find((o) => o.routeId === 'frontBack');
  const fr = options.find((o) => o.routeId === 'frontReturn');
  assert.equal(fb.entryReady, true);
  assert.equal(fb.fullReady, false);
  assert.ok(fb.blockers.some((b) => b.code === 'door-not-open' && b.target === 'back'));
  assert.equal(fr.fullReady, true);
});

// --------------------------------------------------------------- 传感器恢复

test('传感器恢复后占用不明：保留现场确认；不重合路线照常办理；回报可解除', () => {
  const sim = new Simulation(baseFixture());
  sim.observeDoor('front', 'open', 1);
  sim.observeDoor('side', 'open', 7);
  sim.observeDoor('back', 'open', 7);
  sim.ask('V', 'frontReturn', 2);
  sim.acceptEntry('V', 'front', 3);
  sim.handleMat('V', 'p1', 'on', 3);
  sim.handleMat('V', 'p1', 'off', 4); // 重叠交接保留，p2 永远未 on

  sim.markSensorsLost(['p1', 'p2'], 5);
  const outcomes = sim.recoverSensors(['p1', 'p2'], 6);
  assert.equal(outcomes[0].areaId, 'mid');
  assert.equal(outcomes[0].outcome, 'confirmation-required');
  assert.equal(sim.siteChecks.length, 1);
  assert.equal(sim.siteChecks[0].status, 'pending');

  // 与 mid 不重合的 sideOnly -> eastWait 不受 hold 影响。
  const w = sim.ask('W', 'sideOnly', 7);
  assert.equal(w.application.status, 'ready');
  assert.equal(w.assessment.entryReady, true);

  // 经过 mid 的 Q 同时被“交接占用 + 现场确认 hold”挡住。
  const q = sim.ask('Q', 'backFront', 7);
  assert.equal(q.application.status, 'queued');
  assert.ok(q.application.entryBlockers.some((b) => b.code === 'site-confirmation-required'));
  assert.ok(q.application.entryBlockers.some((b) => b.code === 'area-capacity'));

  // 值守员现场回报中段无人 -> 解除确认并修正占用，Q 随即就绪。
  sim.submitFieldReport({ target: 'mid', occupants: [], text: '已现场查看，中段无人', officerName: '阿明', at: 8 });
  assert.equal(sim.siteChecks[0].status, 'confirmed');
  assert.equal(sim.occupantsOfArea('mid').length, 0);
  assert.equal(q.application.status, 'ready');
});

test('现场回报确认访客仍在中段时，占用保留且后来者仍被容量挡住', () => {
  const sim = new Simulation(baseFixture());
  sim.observeDoor('front', 'open', 1);
  sim.ask('V', 'frontReturn', 2);
  sim.acceptEntry('V', 'front', 3);
  sim.handleMat('V', 'p1', 'on', 3);
  sim.handleMat('V', 'p1', 'off', 4);
  sim.markSensorsLost(['p1', 'p2'], 5);
  sim.recoverSensors(['p1', 'p2'], 6);

  sim.submitFieldReport({ target: 'mid', occupants: ['V'], text: '轮椅仍在中段', at: 7 });
  assert.equal(sim.siteChecks[0].status, 'confirmed');
  const occupants = sim.occupantsOfArea('mid');
  assert.equal(occupants.length, 1);
  assert.equal(occupants[0].visitorId, 'V');

  sim.observeDoor('back', 'open', 8);
  const q = sim.ask('Q', 'backFront', 8);
  assert.equal(q.application.status, 'queued');
  assert.ok(q.application.entryBlockers.some((b) => b.code === 'area-capacity'));
});

// --------------------------------------------------------------- 开放日接入能力

test('值守员可接入新布置、支援者与新登记，并在接手记录中体现支援者', () => {
  const sim = new Simulation(baseFixture());
  sim.addSupporter('S1', { name: '阿明', role: '扶助员' }, 1);
  sim.registerVisitor('R', { need: 3, label: '新访客' }, 2);
  sim.addArea('lobby', { capacity: 3, width: 9, label: '新等候厅' }, 3);
  sim.addDoor('gate', { width: 8, label: '新门' }, 3);
  sim.addRoute('lobbyRoute', { areas: ['lobby'], doors: ['gate'] }, 4);
  sim.addMat('m9', ['lobby'], 4);
  sim.observeDoor('gate', 'open', 5);

  const asked = sim.ask('R', 'lobbyRoute', 5);
  assert.equal(asked.application.status, 'ready');
  const take = sim.manualTake('R', 'gate', 6, 'S1');
  assert.equal(take.officerId, 'S1');
  assert.equal(take.officerName, '阿明');
  assert.equal(take.directionChange.compatible, true);

  const report = buildReport(sim);
  assert.ok(report.layout.staff.some((s) => s.id === 'S1' && s.name === '阿明'));
  assert.ok(report.layout.areas.some((a) => a.id === 'lobby'));
  assert.ok(report.layout.routes.some((r) => r.id === 'lobbyRoute'));
  assert.equal(formatTextReport(report).includes('阿明'), true);
});

test('库入口导出核心 API', () => {
  assert.equal(typeof showroom.Simulation, 'function');
  assert.equal(typeof showroom.runCaseFile, 'function');
  assert.equal(typeof showroom.buildReport, 'function');
  assert.equal(typeof showroom.formatTextReport, 'function');
});

// --------------------------------------------------------------- CLI 黑盒

test('CLI 默认处理内置 case，从任意工作目录启动输出合法 JSON 报告', () => {
  const got = spawnSync(process.execPath, [entryPath], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.equal(report.counts.applications, 5);
  assert.equal(report.schema, 'accessible-showroom-passage/report@1');
  assert.ok(report.case.sourceFile.endsWith('case.json'));
});

test('CLI --text 输出中文值守视图，含真正离场与旧 boot 结论', () => {
  const got = spawnSync(process.execPath, [entryPath, '--text'], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /真正离场|真正离场：P @t=8/);
  assert.match(got.stdout, /旧 boot/);
  assert.match(got.stdout, /独立等待区/);
});

test('CLI 支持显式 case 路径与 --out 报告文件', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'showroom-cli-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const out = join(folder, 'report.json');
  const got = spawnSync(process.execPath, [entryPath, casePath, '--out', out], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const saved = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(saved.counts.applications, 5);
});

test('CLI 对缺失场景给出带文件名的非零错误', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'showroom-cli-bad-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const missing = join(folder, 'missing.json');
  const got = spawnSync(process.execPath, [entryPath, missing], { encoding: 'utf8' });
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /missing\.json/);
});

test('CLI 可把自定义目录中的 case.json 作为输入', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'showroom-dir-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const raw = await loadCase();
  await writeFile(join(folder, 'case.json'), JSON.stringify(raw));
  const got = spawnSync(process.execPath, [entryPath, folder], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(JSON.parse(got.stdout).counts.applications, 5);
});
