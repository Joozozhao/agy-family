# agy-family 反馈复查与优化记录

2026-12-26 复查了 [GitHub 的全部 issue](https://github.com/xy-tuoren/agy-family/issues?q=is%3Aissue)，共 35 条、52 条评论，创建时间为 12 月 8 日至 25 日。基线为 [v0.7.26 的 8fe7141](https://github.com/xy-tuoren/agy-family/commit/8fe7141dde2cf0258f7a094f8941f90a5d40bca8)。下文的“本次”指本地改动。GitHub 上 [#54](https://github.com/xy-tuoren/agy-family/issues/54)、[#58](https://github.com/xy-tuoren/agy-family/issues/58)、[#59](https://github.com/xy-tuoren/agy-family/issues/59)、[#61](https://github.com/xy-tuoren/agy-family/issues/61) 仍开放，其他 31 条已关闭。关闭状态和边界条件是否通过分开判断。

## 优先处理的风险

| 优先级与反馈 | 复查结果 | 本次改动与验收 |
| --- | --- | --- |
| 高 · [#60](https://github.com/xy-tuoren/agy-family/issues/60) 周中重置 | 重置前已报 100 步，同小时累计至 105 步，旧版把 105 步全算进新周期。手动指定时间的双设备用例计入 45 步 | 用重置前最后一次上报的计数作基准，自动重置后计 5 步，手动重置后计 13 步。另一个用例在 135 次同步中的第 130 次后重置，看板、成员详情和周历史均计 5 步，清除标记后恢复 135 步。[分摊和详情测试](../test/cycle-floor.test.mjs) |
| 高 · [#54](https://github.com/xy-tuoren/agy-family/issues/54) 多账号 | 桌面端确认 12 个输入 Token，IDE 账号不明时新增 100 个，随后登录家庭号再用 5 个。沿用桌面端身份或事后追认都会误计 117 个 | 本地记录身份不明时的计数，仅计入可确认的 17 个。保留 CLI 同一轮身份信息迟到的兼容处理，核对步骤时间与计数。手动同步提示排除情况，`doctor --offline` 分端列出匹配状态。[多账号回归测试](../test/core.test.mjs) |
| 说明 · [#61](https://github.com/xy-tuoren/agy-family/issues/61) 额外调用与凭据 | [原回复](https://github.com/xy-tuoren/agy-family/issues/61#issuecomment-8060224155) 对默认行为描述过强。自动同步可能调用官方 CLI，身份识别可能读本地凭据。默认同步路径没有把 Google 令牌发给看板 | 保留默认刷新行为和已有的单次 `sync --no-probe`。澄清本机读取、官方 CLI 查询及看板接收的数据范围。`audit` 只查本地保存的成员上报内容，不唤醒后台刷新。没有增加全局模式。[隐私说明](../README.md) |
| 中 · [#4](https://github.com/xy-tuoren/agy-family/issues/4)、[#57](https://github.com/xy-tuoren/agy-family/issues/57) 多设备 | 旧版发出第 17 个附加码会撤销最早的附加码 | 原子检查数量并签发。满额返回 409，并发申请最后一个名额只成功一次。已有凭据保留。最多 16 个附加码，另有每成员 8 台活跃设备限制。[设备测试](../test/server.test.mjs) |
| 中 · [#58](https://github.com/xy-tuoren/agy-family/issues/58) 独立采集 | 原升级命令总会安装 Hook，默认家庭变更也可能改变无组名的定时任务目标 | 升级只刷新已启用的 Hook，提供 `update --no-hook`。先绑定再登录，定时任务指定 `--group`。两个空看板联调无需占用成员席位。[采集测试](../test/multi-master.test.mjs) |
| 中 · [#39](https://github.com/xy-tuoren/agy-family/issues/39)、[#59](https://github.com/xy-tuoren/agy-family/issues/59) 多家庭 | CLI 已能管理多个看板。服务端每实例管理一个家庭。单纯换端口无法隔离同名浏览器 Cookie | 保持独立实例，提供[双家庭 Compose 模板](../examples/compose.families.yml)。独立数据卷、查看口令、管理密钥和主机名。参考 [RFC 6265](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5) 和[配置示例](../examples/.env.example) |

## 其余反馈的处理结论

| 反馈 | 现有能力、复查及取舍 |
| --- | --- |
| [#20](https://github.com/xy-tuoren/agy-family/issues/20)、[#21](https://github.com/xy-tuoren/agy-family/issues/21)、[#50](https://github.com/xy-tuoren/agy-family/issues/50)、[#56](https://github.com/xy-tuoren/agy-family/issues/56) | 已有双池独立份额、尾差分配、模型倍率和 Ultra Claude 独立告警下限。本次在同一次计算中复用模型分类与价格，保持参考费用和分摊权重分开。重置后的审计、单人样本、掉额检测和周快照使用相同扣除规则。 |
| [#3](https://github.com/xy-tuoren/agy-family/issues/3)、[#22](https://github.com/xy-tuoren/agy-family/issues/22)、[#29](https://github.com/xy-tuoren/agy-family/issues/29)、[#30](https://github.com/xy-tuoren/agy-family/issues/30)、[#35](https://github.com/xy-tuoren/agy-family/issues/35) | 已有离线告警、已核实水位、上周费率参考和核实后锁定选项。缺少可靠样本时仍会暂估。文档已说明误锁风险和排查方法，未改动家庭原有的锁定策略。 |
| [#15](https://github.com/xy-tuoren/agy-family/issues/15)、[#16](https://github.com/xy-tuoren/agy-family/issues/16)、[#17](https://github.com/xy-tuoren/agy-family/issues/17)、[#19](https://github.com/xy-tuoren/agy-family/issues/19)、[#33](https://github.com/xy-tuoren/agy-family/issues/33)、[#43](https://github.com/xy-tuoren/agy-family/issues/43)、[#44](https://github.com/xy-tuoren/agy-family/issues/44) | 已有加入时起计、多组账本、分端识别、扫库后重新取时、Windows 凭据与 WSL 兼容。保留单一来源兼容行为，新增混合登录诊断。 |
| [#5](https://github.com/xy-tuoren/agy-family/issues/5)、[#26](https://github.com/xy-tuoren/agy-family/issues/26)、[#31](https://github.com/xy-tuoren/agy-family/issues/31)、[#34](https://github.com/xy-tuoren/agy-family/issues/34)、[#37](https://github.com/xy-tuoren/agy-family/issues/37) | 已覆盖第三方来源、分叉去重和升级校正。Orca 缺少可靠的逐步归属信息，绑定时仍默认跳过。[#37](https://github.com/xy-tuoren/agy-family/issues/37) 的本机估算提议已由维护者明确暂缓。 |
| [#7](https://github.com/xy-tuoren/agy-family/issues/7)、[#10](https://github.com/xy-tuoren/agy-family/issues/10)、[#14](https://github.com/xy-tuoren/agy-family/issues/14)、[#48](https://github.com/xy-tuoren/agy-family/issues/48)、[#52](https://github.com/xy-tuoren/agy-family/issues/52)、[#53](https://github.com/xy-tuoren/agy-family/issues/53) | 保留版本门禁、分池拦截、Windows 启动脚本、轻量 statusLine 入口、节流期暂存和删除后补传。 |

## 验证范围

- 原版在 Node.js 24.21.0 通过 310 项测试。修改后在 22.13.0 和 24.21.0 分别通过 323 项，均无失败、无跳过。版本一致性和空白检查通过。
- 用打包后的 CLI、两个模拟会话库和本地看板验证切号。IDE 身份不明、登录家庭号、切到个人号、再切回家庭号时，累计输入 Token 依次为 12、17、27、29。两次全量重传没有改变合计。另用两份独立账本模拟了 2 万次归属核对。
- Gemini 和 Claude 在同一小时的不同时刻重置，新周期分别计入 5 步和 3 步。周期结束后补传 2 步和 4 步，周历史分别变为 7 步和 7 步。用原版创建的 SQLite 文件升级并重启两次，历史总量与重置后的增量均正确。
- 从本地 npm 包解压运行 CLI 与 Node.js 服务，验证帮助信息、单次跳过探测的同步预览、健康检查、看板和管理概览。检查内嵌和外置脚本中的双语加入指南及隐私说明。Docker Compose 5.8.1 验证了双家庭配置及缺失密钥时的报错。
- 采集流程使用模拟的官方 CLI 和两个本地看板。D1 测试使用 SQLite 模拟绑定。未调用真实 Google 账号、部署到 Cloudflare、启动实际容器或在原生 Windows 上测试。Chrome DevTools 连接超时，未实测桌面与移动端布局。

## 性能复测

在 macOS arm64、Node.js 24.21.0 上使用 6 名成员、12 台设备、2 个模型和 4,032 条合成小时记录。对照脚本交替运行两版，预热 7 次后各取 35 次的中位数，重复 3 轮。每轮先比对完整看板 JSON 和三种设置下的分摊结果。

| 测量项 | 基线中位耗时范围 | 本次中位耗时范围 | 各轮降幅 |
| --- | ---: | ---: | ---: |
| 双池分摊 | 4.54–10.90 ms | 1.54–3.07 ms | 59%–72% |
| 七日看板请求处理与 JSON 解析 | 28.34–45.49 ms | 24.98–39.44 ms | 12%–20% |

测试使用进程内请求与 SQLite 内存库，无网络往返、浏览器渲染、真实用户数据或线上 D1。基准采用正常周期数据，重置场景单独用验收测试覆盖。在仓库根目录可复测。

```sh
baseline="$(mktemp -d)"
git archive 8fe7141 packages/core/src packages/server-core/src packages/server-node/src | tar -xf - -C "$baseline"
node scripts/benchmark-board.mjs "$baseline"
```

## 上线与后续

1. 先备份数据库，再升级服务端。Node.js 启动自动升级，D1 应用到 [0025](../packages/worker/migrations/0025_quota_checkpoints.sql)。客户端上报格式不变。每个小时桶只在累计值增长时追加旧计数和服务器接收时间偏移，临时读数不对外返回，超过 15 天定期清理，保留原始小时统计。
2. [高频同步测试](../test/worker-adapter.test.mjs)覆盖了每 15 秒一次、整小时 240 次上报。单桶临时记录达到 8 KiB 后，同一秒内连续上报会合并。极密集写入、旧库缺失记录或首次离线补传跨过重置时刻，均无法精确拆分。
3. 身份不明的历史用量可能少计。担心数据不齐导致误锁的家庭可启用 `autoLockRequireFullSync`。单次 `sync --no-probe` 对后续 Hook 无效。建议维护者同步更新 [#61 的回复](https://github.com/xy-tuoren/agy-family/issues/61#issuecomment-8060224155)。
4. 设备码仍属于成员级长期凭据，移除设备不会单独吊销该码。若要实现逐台撤销，需要设计设备绑定、旧码迁移及恢复流程。
