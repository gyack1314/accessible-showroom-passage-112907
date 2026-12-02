// 公共库入口：隐藏内部文件结构，供测试与未来的桌面控制台复用。
export {
  Simulation,
  SimulationError,
  normalizeCase,
  runScenario,
} from './src/engine.mjs';
export { buildReport, formatTextReport, buildBriefing } from './src/report.mjs';
export { loadCaseFile, runCaseFile } from './src/runner.mjs';
