# 无障碍样间的多源到位感知与通行交接

座位和宽度是抽象通行单位，项目无真实门控。每条路线描述的 area 是申请进入后可能占用的区域。overlap 记录两个垫不能分别计为两个访客的部分。manualTake 表示工作人员已接手，doorObserved 表示现场门态。旧 boot 的退出报告按其当时访客解释。 门到门通过与受限进入后从原门返回是不同申请。进入必须有真实前门回证，返回路线受同一中段约束。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
