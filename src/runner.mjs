import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { SimulationError, runScenario } from './engine.mjs';
import { buildReport } from './report.mjs';

/** 读取场景文件；传入目录时自动找其中的 case.json（与资料目录检查习惯一致）。 */
export async function loadCaseFile(path) {
  let file = path;
  const info = await stat(path).catch(() => null);
  if (info && info.isDirectory()) file = join(path, 'case.json');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new SimulationError(`无法读取场景资料 ${file}：${error.message}`, { cause: error });
  }
  if (!text.trim()) throw new SimulationError(`场景资料为空：${file}`);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new SimulationError(`场景 JSON 解析失败 ${file}：${error.message}`, { cause: error });
  }
  if (raw === null || Array.isArray(raw) || typeof raw !== 'object') {
    throw new SimulationError(`场景资料应为 JSON 对象：${file}`);
  }
  return { raw, file };
}

/** 加载并跑完一个 case 文件，返回可序列化报告（同时保留 sim 供高级调用）。 */
export async function runCaseFile(path, options = {}) {
  const { raw, file } = await loadCaseFile(path);
  const sim = runScenario(raw, { ...options, sourceFile: file });
  const report = buildReport(sim, { sourceFile: file });
  return { report, sim, file };
}
