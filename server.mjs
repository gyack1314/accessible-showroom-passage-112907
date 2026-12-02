#!/usr/bin/env node
// 桌面模拟控制台服务（零依赖，Node 内置 http）。
//   npm start                 -> http://127.0.0.1:4173/
//   PORT=8080 node server.mjs
// 浏览器页面在 web/，通过 /api/state 与 /api/action 驱动同一个 Simulation 引擎；
// 也可供 Playwright 等桌面冒烟测试直接访问。

import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Simulation } from './src/engine.mjs';
import { buildReport } from './src/report.mjs';
import { loadCaseFile } from './src/runner.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(ROOT, 'web');
const DEFAULT_CASE = join(ROOT, 'inputs', 'case.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 一个可交互的现场会话：默认已完整回放脚本；也可 reset 成逐步播放模式。 */
export class ShowroomSession {
  constructor(raw, { mode = 'full' } = {}) {
    this.raw = raw;
    this.mode = mode;
    this.cursor = 0;
    this.sim = new Simulation(raw);
    this.sim.applyControlDirectives(); // control.afterWiden 作为当前布置生效
    this.events = Array.isArray(raw.events) ? raw.events : [];
    this.controlApplied = false;
    if (mode === 'full') this.replayAll();
  }

  replayAll() {
    for (; this.cursor < this.events.length; this.cursor += 1) {
      this.sim.processEvent(this.events[this.cursor]);
    }
    this.applyTailControl();
    this.mode = 'full';
    return this.state();
  }

  applyTailControl() {
    if (this.controlApplied) return;
    this.controlApplied = true;
    this.sim.runControlContingency();
  }

  step() {
    if (this.cursor >= this.events.length) {
      this.applyTailControl();
      return { done: true, cursor: this.cursor, total: this.events.length, state: this.state() };
    }
    const tuple = this.events[this.cursor];
    this.cursor += 1;
    this.sim.processEvent(tuple);
    if (this.cursor >= this.events.length) this.applyTailControl();
    return { done: false, lastEvent: tuple, cursor: this.cursor, total: this.events.length, state: this.state() };
  }

  tick(at) {
    if (typeof at === 'number') {
      this.sim.now = Math.max(this.sim.now, at);
      return at;
    }
    this.sim.now += 1;
    return this.sim.now;
  }

  state() {
    return {
      mode: this.mode,
      cursor: this.cursor,
      total: this.events.length,
      report: buildReport(this.sim),
    };
  }

  /** 操作员动作分发；返回 { result, state }。 */
  act(payload = {}) {
    const { action } = payload;
    const at = payload.at;
    let result = null;
    switch (action) {
      case 'ask':
        result = this.sim.ask(payload.visitor, payload.route, this.tick(at), { note: payload.note ?? null });
        break;
      case 'registerVisitor':
        result = this.sim.registerVisitor(payload.id, payload.data ?? { need: Number(payload.need ?? 0), label: payload.label }, this.tick(at));
        break;
      case 'addSupporter':
        result = this.sim.addSupporter(payload.id, payload.data ?? { name: payload.name, role: payload.role ?? '支援者' }, this.tick(at));
        break;
      case 'addArea':
        result = this.sim.addArea(payload.id, payload.data ?? { capacity: Number(payload.capacity ?? 1), width: Number(payload.width ?? 0), label: payload.label }, this.tick(at));
        break;
      case 'addDoor':
        result = this.sim.addDoor(payload.id, payload.data ?? { width: Number(payload.width ?? 0), label: payload.label }, this.tick(at));
        break;
      case 'addRoute':
        result = this.sim.addRoute(payload.id, payload.data ?? { areas: payload.areas ?? [], doors: payload.doors ?? [], label: payload.label }, this.tick(at));
        break;
      case 'addMat':
        result = this.sim.addMat(payload.id, payload.regions ?? [], this.tick(at));
        break;
      case 'observeDoor':
        result = this.sim.observeDoor(payload.door, payload.state ?? 'open', this.tick(at), payload.source ?? 'doorObserved');
        break;
      case 'updateDoorWidth':
        result = this.sim.applyLayoutPatch({ door: payload.door, width: Number(payload.width), phase: 'operator', reason: payload.reason ?? '值守员调整门槛' }, this.tick(at));
        break;
      case 'mat':
        result = this.sim.handleMat(payload.visitor, payload.mat, payload.state ?? 'on', this.tick(at), payload.boot ?? null);
        break;
      case 'button':
        result = this.sim.handleButton(payload.visitor, payload.region, payload.state ?? 'on', this.tick(at), payload.sourceId ?? null);
        break;
      case 'acceptEntry':
        result = this.sim.acceptEntry(payload.visitor, payload.door, this.tick(at), payload.appId ?? null);
        break;
      case 'manualTake':
        result = this.sim.manualTake(payload.visitor, payload.target ?? null, this.tick(at), payload.officerId ?? null, { note: payload.note ?? null, officerName: payload.officerName ?? null });
        break;
      case 'exit':
        result = this.sim.reportExit(payload.visitor, payload.door, this.tick(at), payload.boot ?? null);
        break;
      case 'sensorLost':
        result = this.sim.markSensorsLost(payload.mats ?? [payload.mat], this.tick(at), payload.reason ?? '现场报障');
        break;
      case 'sensorRecover':
        result = this.sim.recoverSensors(payload.mats ?? [payload.mat], this.tick(at));
        break;
      case 'fieldReport':
        result = this.sim.submitFieldReport({
          target: payload.target, text: payload.text ?? '', officerId: payload.officerId ?? null,
          officerName: payload.officerName ?? null, at: this.tick(at),
          occupants: Array.isArray(payload.occupants) ? payload.occupants : undefined,
        });
        break;
      case 'replayAll':
        return this.replayAll();
      default:
        throw new Error(`未知动作：${action}`);
    }
    return { result, state: this.state() };
  }
}

async function readBody(req, limit = 1_048_576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = normalize(join(WEB_DIR, rel));
  if (!filePath.startsWith(WEB_DIR + join('/')) && filePath !== join(WEB_DIR, 'index.html')) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  const ext = filePath.slice(filePath.lastIndexOf('.'));
  const bytes = await readFile(filePath);
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
  res.end(bytes);
}

export function createApp({ caseFile = DEFAULT_CASE, initialMode = 'full' } = {}) {
  let sessionPromise = loadCaseFile(caseFile).then(({ raw }) => new ShowroomSession(raw, { mode: initialMode }));
  // 启动时先把资料加载好；请求到来时 await。
  const getSession = () => sessionPromise;
  sessionPromise.catch(() => {});

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    try {
      if (req.method === 'GET' && pathname === '/api/state') {
        const session = await getSession();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(session.state()));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/reset') {
        const body = await readBody(req).catch(() => ({}));
        const { raw } = await loadCaseFile(caseFile);
        sessionPromise = Promise.resolve(new ShowroomSession(raw, { mode: body.mode === 'step' ? 'step' : 'full' }));
        const session = await getSession();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(session.state()));
        return;
      }
      if ((req.method === 'POST' || req.method === 'GET') && pathname === '/api/step') {
        const session = await getSession();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(session.step()));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/action') {
        const body = await readBody(req);
        const session = await getSession();
        const outcome = session.act(body);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...outcome }));
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        await serveStatic(req, res, pathname);
        return;
      }
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' }).end('Method not allowed');
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
  return server;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST ?? '127.0.0.1';
  const server = createApp();
  server.listen(port, host, () => {
    console.log(`无障碍样间桌面模拟控制台已启动：http://${host}:${port}/`);
    console.log('API：GET /api/state ｜ POST /api/action ｜ POST /api/step ｜ POST /api/reset');
  });
}
