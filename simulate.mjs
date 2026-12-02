#!/usr/bin/env node
// 桌面模拟命令行：node simulate.mjs [case.json|目录] [--json|--text] [--out report.json]
// 默认处理内置 inputs/case.json；默认输出完整 JSON 报告，--text 输出中文值守视图。

import { writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCaseFile } from './src/runner.mjs';
import { formatTextReport } from './src/report.mjs';

const USAGE = [
  '用法：node simulate.mjs [场景文件或目录] [--json|--text] [--out <报告文件>] [--help]',
  '  默认场景：inputs/case.json（相对本项目目录，可从任意工作目录启动）',
  '  默认格式：--json（完整结构化报告）；--text 为中文终端值守视图',
  '  传入目录时读取其中的 case.json；--out 额外把 JSON 报告写入文件',
].join('\n');

function parseArgs(argv) {
  const opts = { format: 'json', casePath: null, out: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.format = 'json';
    } else if (arg === '--text') {
      opts.format = 'text';
    } else if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) throw new Error('--out 需要一个文件路径');
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else if (opts.casePath === null) {
      opts.casePath = arg;
    } else {
      throw new Error(`多余的位置参数：${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(USAGE + '\n');
      process.exit(0);
    }
    const defaultCase = fileURLToPath(new URL('./inputs/case.json', import.meta.url));
    const target = resolve(opts.casePath ?? defaultCase);
    const { report } = await runCaseFile(target);
    if (opts.out) {
      await writeFile(resolve(opts.out), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (opts.format === 'text') {
      process.stdout.write(formatTextReport(report) + '\n');
    } else {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    }
  } catch (error) {
    console.error(`${basename(process.argv[1] ?? 'simulate.mjs')}：${error.message}`);
    process.exitCode = 1;
  }
}

export { parseArgs, USAGE };
