# dsh-session-migrator

DeepSeek Harness (DSH) 插件：将本机 **Codex**（`~/.codex`）与 **Claude Code**（`~/.claude`）的工作区、关联目录及完整会话历史无损迁移到 DeepSeek Harness。

## 特性

- **严格只读源目录**：仅读取 `~/.codex` 与 `~/.claude`，绝不修改或删除任何源文件与目录。
- **保留工作区与关联目录**：自动匹配并复用 DSH 已有工作区；新建工作区时同时保留 Codex 的主目录与多关联目录（`rootPaths`）。
- **缺失目录默认跳过，会话保留**：源目录已被删除或移动时默认跳过该工作区，源会话原封不动保留。
- **完整历史还原**：还原用户消息、助手回复、思考过程（`reasoning`）、工具调用与返回结果、图片附件、原始标题、时间戳与归档状态，迁移后可直接继续对话。
- **幂等防重复**：记录源会话与 DSH 会话映射，重复执行仅增量迁移新会话。
- **在线热写入**：通过 DSH 原生服务 API 写入并自动刷新侧边栏，无需重启 DSH。

## 安装方式

### 通过 npm 安装（推荐）

在 DeepSeek Harness 中打开 **插件 → 添加插件**，输入包名 `dsh-session-migrator` 安装并启用。

### 从本地目录安装

1. 克隆本仓库到本地目录：
   ```bash
   git clone https://github.com/Blithetem/dsh-session-migrator.git
   ```
2. 在 DeepSeek Harness 中打开 **插件 → 添加插件**，选择克隆下来的本地目录安装并启用。

## 使用方式

启用后可通过以下任一入口打开迁移向导：

- **插件详情页**：点击顶部 **「打开迁移向导」** 按钮，或在「设置」标签下打开。
- **左侧边栏**：点击「工作区」标题栏右侧的文件夹迁移图标。

## 离线干跑测试

在不写入 DSH 的情况下只读扫描并验证所有本机会话的转换结果：

```bash
node test-dry-run.mjs
```

## License

MIT
