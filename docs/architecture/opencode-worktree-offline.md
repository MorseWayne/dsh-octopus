# OpenCode 原生多文件工作树离线验收

本文记录独立的 CLI 沙箱实验。要在 Octopus 中派单，请看[受管工作树](opencode-native-worktree.md)或[一次性直接写入](opencode-direct-workspace.md)。下述实验把合成工作树直接挂入沙箱。正式派单使用隔离副本，完成后由宿主校验并发布改动。

此脚本默认使用 `~/.opencode/bin/opencode`，也可用 `OPENCODE_SMOKE_BIN` 指定独立程序。它先核对仓内记录的 2.5.1 Linux x86-64 ELF SHA-256，再在沙箱内核对 ACP 1 和 CLI 版本。需要 Linux x86-64、系统 Python 3、Git、Bash 和支持非特权用户与网络命名空间的 bwrap。脚本使用 Python 标准库。

在仓库根目录运行：

```bash
/usr/bin/python3 -I -S -B scripts/opencode-worktree-offline.py --self-test
/usr/bin/python3 -I -S -B scripts/opencode-worktree-offline.py
```

第一条命令运行本地单元检查，预期输出 `self-test`、`status: PASS` 和 `realOpenCode: false`。第二条命令运行真实验收。只有第二条命令退出码为 0，并输出 `result`、`status: PASS` 和 `realOpenCode: true`，才算真实 CLI 验收通过。

## 隔离与验收条件

- 启动器在 `/tmp` 建立合成 Git 仓库、基线提交、独立的真实 Git 链接工作树及合成越界目录。沙箱的唯一宿主可写挂载是该工作树。合成主检出区、主区 Git 元数据、工作树的 `.git` 指针和越界目录均以只读方式挂载。
- bwrap 清空环境并为 CLI 提供空 HOME、独立 XDG 目录和临时目录。启动 CLI 前核对命名空间、回环接口及挂载属性。模拟模型只在同一网络命名空间内的 `127.0.0.1` 上监听，无代理、MCP 服务或外部网络路径。只挂载选定的系统程序、库和合成输入。
- 模拟模型依次发出两次结构化 `edit` 和一次 `shell`。每次编辑的字节变化必须能在下一次模型请求中核对。`shell` 运行合成测试，通过实际打开文件的系统调用验证四处写入均得到 `EROFS`，然后生成随机成功标记。脚本要求 ACP 按调用 ID 报告三次工具完成、无权限申请或其他客户端工具请求，且最终答复等于关联的命令结果中的标记。
- 启动器在沙箱退出后检查文件清单和哈希。合成主检出区（包括 Git 元数据）和越界目录必须无变化。工作树只能有预期的两个未暂存文件差异，Git 状态和完整差异在 `git-evidence` 事件中输出。

失败返回非零退出码。以最早的 `model-rejected`、`sandbox-failed`、ACP 错误或 bwrap 标准错误定位失败阶段。沙箱整体超时为 100 秒，ACP 请求另设独立超时。失败时也输出可读的磁盘变化，正常退出、失败、超时和可捕获中断均清理临时目录。强制杀死宿主启动器时操作系统无法执行其清理代码。

## 实验结论与适用范围

已用真实 OpenCode 2.5.1 完成上述离线实验。该版本原生 `edit` 使用 `path`，命令工具名为 `shell`，参数中不含 `description`。模型选择和工具调用顺序由测试脚本决定；本实验不能证明线上模型自主规划、真实账号计费或插件已开放写权限。

即使同时配置 `permissions` 和 `tool.use`，允许编辑仍可能让模型看到 `write` 和 `opencode_worktree_remove`。`advertised-tools` 记录实际列出的名称，`tool-evidence` 记录实际执行的调用。不能把名称筛选当作写入边界；此脚本不在沙箱内提供 Git 程序，并从挂载层保护 Git 元数据与主检出区。

后续的 [DSH 受管工作树验收](opencode-native-worktree.md#定向验收)和[直接写入验收](opencode-direct-workspace.md#定向验证)已另行覆盖真实 CLI、模拟模型与合成仓库的派单和发布路径。生产使用仍需检查当前模型目录、代理写入开关、全局策略和主会话授权。独立脚本的通过结果不能代替这些检查。
