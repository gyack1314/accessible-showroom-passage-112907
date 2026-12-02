// 桌面控制台 HTTP 层测试：启动零依赖 server 到随机端口，验证 API 与静态资源。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from './server.mjs';

async function withServer(fn) {
  const server = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /api/state 返回内置 case 的完整报告', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/state`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.report.counts.applications, 5);
    assert.equal(data.total, 14);
    assert.equal(data.cursor, 14);
  });
});

test('静态控制台页面与脚本样式可访问', async () => {
  await withServer(async (base) => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /无障碍样间/);
    const js = await fetch(`${base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const css = await fetch(`${base}/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
  });
});

test('POST /api/action 驱动引擎并返回新报告；非法动作 400', async () => {
  await withServer(async (base) => {
    const ok = await fetch(`${base}/api/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'observeDoor', door: 'side', state: 'open' }),
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.ok, true);
    assert.equal(data.state.report.layout.doors.find((d) => d.id === 'side').state, 'open');

    const bad = await fetch(`${base}/api/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'does-not-exist' }),
    });
    assert.equal(bad.status, 400);
    const body = await bad.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /未知动作/);
  });
});

test('reset(step) 与 /api/step 逐步回放脚本事件', async () => {
  await withServer(async (base) => {
    const reset = await fetch(`${base}/api/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'step' }),
    });
    const resetData = await reset.json();
    assert.equal(resetData.cursor, 0);
    assert.equal(resetData.report.counts.applications, 0);

    const step1 = await (await fetch(`${base}/api/step`, { method: 'POST' })).json();
    assert.equal(step1.cursor, 1);
    assert.deepEqual(step1.lastEvent.slice(0, 3), ['doorObserved', 'front', 'open']);

    const step2 = await (await fetch(`${base}/api/step`, { method: 'POST' })).json();
    assert.equal(step2.cursor, 2);
    assert.equal(step2.lastEvent[0], 'ask');
  });
});

test('静态目录越权路径不会读到 web 之外的文件', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/../server.mjs`);
    assert.notEqual(res.status, 200);
  });
});
