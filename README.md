# 无障碍样间的多源到位感知与通行交接

社区无障碍样间用于看改造方案：到访者可能从宽门（`front`，宽 7）进来，在两段门之间的中段
（`mid`，容量 1、转向宽 6）停一会儿。后门（`back`）门槛调整后宽度由 5 变为 6，前台仍可能
按“门宽都够”显示两人都能通过，但中段只够一台模拟轮椅掉头。本项目用**抽象门态与占用信号**
在桌面模拟中办理登记、感知融合、通行审批、人工接手与现场交接，**项目无真实门控、无外部依赖**，
Node.js 22 即可运行。

> 领域约定（来自离线资料 `inputs/case.json` 的说明）：座位和宽度是抽象通行单位。每条路线
> 描述的 `area` 是申请进入后可能占用的区域。`overlap` 记录两个垫不能分别计为两个访客的部分。
> `manualTake` 表示工作人员已实际接手，`doorObserved` 表示现场门态。旧 boot 的退出报告按其
> 当时访客解释。门到门通过（`frontBack` / `backFront`）与受限进入后从原门返回（`frontReturn`）
> 是**不同申请**。进入必须有真实前门回证（`acceptEntry`），返回路线受同一中段约束。

## 规则如何落地

| 任务要求 | 实现位置 | 行为 |
| --- | --- | --- |
| 压力垫/门磁/按钮观察区重叠，移垫时先到的 `off` 不能把中段划空 | `src/engine.mjs` `ingestPresence` / `removeAreaSource` / `overlapByArea` | 占用按**去重后的访客轨迹**计；`p1` 与 `p2` 在 `mid` 的 overlap 交接会把中段保留为 `handoff`，直到 `p2 on` 融合确认或权威离场 |
| 转向宽度、开门状态、已占据区域共同决定可走方向 | `evaluateRoute` / `doorCheck` / `areaCheck` | 每个门核验 `width ≥ visitor.need` 与 `state==='open'`；每个区域核验转向宽、容量、现场确认 hold；阻断分 `hard / wait / conflict / hold` |
| 手动扶助不能替代确认后门开启 | `manualTake` vs `observeDoor` | 接手是事实记录（`H-*`），但改向必须通过 `planDirection` 对**当时**门态/宽度/占用的核验；`manualTake` 绝不修改门态 |
| 申请未进入可考虑其他入口；已在两门之间要保留继续/退回路径 | `ask`、`alternativesFor`、`planDirection` | 同一访客可持多个申请；`P` 在 t2 同时有 `frontBack`（入口可办、后门未回证）与 `frontReturn`（全程就绪）；t6 接手改向 `front` 时核验退回路径兼容 |
| 独立等待区还能安排什么 | `report.waitingAreas` | `eastWait`（容量 2、宽 8）与 `sideOnly` 路线和中段不重合；报告给出余位与可安排访客（`U`） |
| 值守员确认接手并改向，系统核实新方向与门槛/占用兼容 | `Simulation.manualTake` + 报告 `handover[].directionChange` | 兼容才把通行路线切到新方向并把原申请置 `superseded`；不兼容则记录原因、改向不生效，接手事实仍保留 |
| 上一班旧退出消息只能用于相应通行者 | `reportExit` + boot 代次分类 | mat 事件尾部 boot 推断当前代次（脚本中为 `2`）；`exit ... 1` 判为 `stale`：只与具名访客 `P` 的记录对账，**不清场、不放行队列、不影响 Q/U**；t8 boot 2 退出才是 `true-departure` |
| 传感器恢复时不知访客是否在中段：保留现场确认，允许不重合路线 | `markSensorsLost` / `recoverSensors` / `submitFieldReport` | 恢复后存在 `handoff` 轨迹即生成 `siteConfirmation`（pending），经过该区域的路线排队；不含该区域的路线（`sideOnly→eastWait`）照常办理；值守员 `fieldReport` 可确认在场名单并解除 |
| 下一场开放日仍可用：接入新布置、支援者、现场回报，看到占用/方向/真正离场 | 引擎 API + HTTP 控制台 + JSON 报告 | `addDoor/addArea/addRoute/addMat/applyLayoutPatch/addSupporter/registerVisitor/submitFieldReport`；报告含 `situation.occupancy / routeReadiness / trueDepartures / nextActions` |

## 目录结构

```
inputs/case.json          离线脚本场景（布局、门、路线、访客、垫、overlap、14 条事件、control）
inspect-inputs.mjs        资料目录检查入口（既有，含测试）
simulate.mjs              命令行：回放 case 并输出 JSON / 中文文本报告
index.mjs                 库入口（导出 Simulation、runCaseFile、buildReport 等）
server.mjs                零依赖 HTTP 桌面控制台 + /api/* JSON 接口
web/                      浏览器控制台（index.html / app.js / styles.css，无构建）
src/
  engine.mjs              状态机：融合感知、可行性、申请、通行、接手改向、退出对账、传感器恢复
  report.mjs              结构化报告 + 中文值守简报/文本视图
  runner.mjs              读取 case 文件 → 跑场景 → 出报告
simulation.test.mjs       16 个规则/脚本/CLI 测试
server.test.mjs          5 个 HTTP 接口测试
inspect-inputs.test.mjs   既有资料检查测试（3 个）
```

## 本地运行

要求 Node.js 22（`package.json` 声明 `engines.node: 22.x`，无第三方依赖）。

```sh
npm ci --ignore-scripts --no-audit --no-fund   # 锁定环境（本项目零依赖，离线可装）
node inspect-inputs.mjs                        # 检查 inputs/ 资料
npm test                                       # node --test：24 个测试全部通过
```

### 命令行模拟

```sh
node simulate.mjs                       # 回放内置 inputs/case.json，输出完整 JSON 报告
node simulate.mjs --text                # 中文终端值守视图（时间线/申请/交接/对账/态势/简报）
node simulate.mjs [case.json|目录]      # 运行其他场景；传目录时读取其中 case.json
node simulate.mjs --out /tmp/report.json   # 同时把 JSON 报告写入文件
node simulate.mjs --help
```

CLI 从任意工作目录启动都能找到内置 `inputs/case.json`（路径相对模块 URL 解析）；
错误以 `simulate.mjs：<文件名>：原因` 输出到 stderr 并返回非零码。

### 桌面控制台（浏览器）

```sh
npm start                 # 或 node server.mjs；默认 http://127.0.0.1:4173/
PORT=8080 node server.mjs
```

页面提供：平面示意图（门态/宽度、垫 on-off-丢失、重叠融合后的访客徽章与交接脉冲）、
值守简报与每个申请的就绪度、审计时间线、**逐步播放脚本**；右侧面板可办理：

- 登记新访客、提交路线申请；
- 录入垫信号 / 门磁门态 / `acceptEntry` 进入回证；
- 确认人工接手并选择新方向（门/路线/支援者），即时显示兼容核验结果；
- 录入带 boot 代次的退出报告（可用 boot `1` 复现旧班消息）；
- 标记/恢复 p1、p2 传感器，提交带在场名单的现场回报；
- 接入新访客、支援者、新门/区域/路线/垫与门槛宽度变更；
- 展开查看完整 JSON 报告。

HTTP 接口：`GET /api/state`、`POST /api/reset`（`{"mode":"full"|"step"}`）、
`POST /api/step`、`POST /api/action`（`{action, ...payload}`）。

### 作为库使用

```js
import { runCaseFile, Simulation, buildReport, formatTextReport } from './index.mjs';

const { report, sim } = await runCaseFile('./inputs/case.json');
console.log(report.briefing.join('\n'));

// 也可以逐步驱动，便于自定义脚本/测试：
const sim2 = new Simulation(caseJson);
sim2.applyControlDirectives();          // 应用 control.afterWiden（back 5→6）
sim2.processEvent(caseJson.events[8]); // manualTake P front @t6（改向核验）
sim2.handleMat('P', 'p2', 'on', 5, 2); // 直接调用领域 API
```

## 事件元组约定（`inputs/case.json` 与自定义场景）

事件是数组，时间戳为抽象整数时刻；同刻事件按数组顺序处理（脚本中 t6 的
`manualTake` 先于 `doorObserved back open`，这对“扶助不能替代门开”的核验顺序很关键）。

```text
["doorObserved", doorId, "open"|"closed"|"unknown", t]
["ask", visitorId, routeId, t]
["mat", visitorId, matId, "on"|"off", t, bootId?]
["button", visitorId, regionId, "on"|"off", t, sourceId?]
["acceptEntry", visitorId, doorId, t, appId?]
["manualTake", visitorId, targetDoorOrRouteOrStaff, t, officerId?]
["exit", visitorId, doorId, t, bootId?]      // 尾部 boot 区分传感器代次
["addSupporter", staffId, {name,role}, t]
["registerVisitor", visitorId, {need,label}, t]
["updateDoor", doorId, width, t]
["sensorLost", [matId...], t] / ["sensorRecover", [matId...], t]
["fieldReport", targetAreaOrVisitor, text, t, officerId?]
```

场景顶层字段：`areas{id:{capacity,width,label?,waiting?}}`、`doors{id:{width,label?}}`、
`routes{id:{areas:[],doors:[]}}`（`doors` 可重复，如 `frontReturn` 的 `["front","front"]`）、
`visitors{id:{need}}`、`mats{matId:[观察区域或门区 id...]}`、
`overlap:[[matA,matB,共享区域]]`、`control.afterWiden{door,width}`、`control.lost:[matId...]`、
可选 `staff{}`、`control.currentBoot` / `control.oldBoots`。

## 内置脚本的预期结论（验收锚点）

1. t1 `front` 有开启回证；t2 `P`（需求 6）同时申请 `frontBack` 与 `frontReturn`：
   两者入口（前门宽 7、中段转向宽 6 恰好等于需求）都可进入；`frontBack` 的远端 `back`
   当时状态未知（且基线宽 5 < 6），全程未就绪；`frontReturn` 全程就绪。
2. t3 `p1 on` 与 `acceptEntry P front`（真实前门回证）建立 P 的在途通行；t4 `p1 off`
   先到，引擎凭 `overlap[p1,p2,mid]` 把中段保留为 P 的 `handoff`；t4 `Q` 申请
   `backFront` 因**中段容量 1 被 P 交接占用 + 后门无开启回证**排队。
3. t5 `p2 on` 把同一 P 融合为 `observed`（占用者始终只有 1 人）。
4. t6 值守员实际接手 P 并改向 `front`（退回）：此刻 `frontReturn` 核验通过
   （前门已开/宽 7、中段仅本人、转向宽度刚好）；同刻随后 `back` 才取得开启回证，
   叠加 `control.afterWiden` 把后门宽度调到 6，继续走后门也变得宽度兼容，但已确认方向仍是退回。
5. t6 来自 **boot 1（旧班）** 的 `exit P front` 被判 `stale-correlated`：只归档到 P，
   不清空中段；`U` 的 `sideOnly` 登记进入独立等待区安排（`eastWait` 余 2，U 需求 4 宽度满足），
   但 `side` 门无开启回证，申请排队。
6. t8 **boot 2** 的 `exit P front` 与已核实退回方向一致，P 于 t=8 真正离场，中段释放；
   Q 的 t4 申请自动转 `ready`。t9 Q 再次申请 `backFront` 立即全程就绪，等待 Q 在后门的
   真实进入回证（脚本到此结束，作为下一场开放日的待办交接）。
7. `control.lost=[p1,p2]` 的丢失/恢复评估在终态（P 已有权威离场）下为 `known`；
   而“恢复时占用不明”的保守分支由 `simulation.test.mjs` 第 8、9 个测试用独立夹具证明：
   生成现场确认单、阻断中段路线、放行不重合路线、现场回报后解除。

## 测试

```sh
npm test
# 24 tests / 0 fail：
#  - inspect-inputs.test.mjs   资料检查既有行为（3）
#  - simulation.test.mjs      脚本端到端、融合顺序、旧 boot 隔离、改向核验、
#                             传感器恢复/现场回报、开放日接入、CLI 黑盒（16）
#  - server.test.mjs          HTTP API 与静态资源（5）
```

浏览器侧另用镜像内 Playwright + Chromium 做过 16 项冒烟（渲染、逐步播放、表单改向核验、
门态联动、控制台无错误）；该冒烟脚本不在仓库内，CI 中可按需对 `npm start` 后的
`http://127.0.0.1:4173/` 自行添加。

## 设计说明与边界

- 全部判定是**纯函数式状态机 + 审计日志**：时间与 ID 确定性，不读系统时钟、不发网络、
  不写真实门控；方便回放、测试与接入新的现场适配器。
- 报告 JSON 的 schema 为 `accessible-showroom-passage/report@1`，字段即值守工作台的数据契约；
  CLI、HTTP API 与网页共用 `buildReport`，不会出现三套结论。
- 抽象宽度单位只表达“净宽/转向余量 vs 通行需求”的相对关系；容量按去重访客轨迹计数，
  `handoff`（重叠交接保留）同样占容量——这正是“两门之间只够一台轮椅掉头”的序列化约束。
