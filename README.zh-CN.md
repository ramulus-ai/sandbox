[English](README.md)

# Ramulus Sandbox

跑一次临时构建，拿到报告后自动回收计算资源。需要接着做时，把文件留在持久工作区，从另一台设备回来继续。自托管无需官方账号、联网激活、集群或云端接口。服务端内置管理页，另提供命令行、Go SDK 和 TypeScript SDK。

## 第一次运行

准备独立的 Ubuntu 机器或虚拟机，**每台只承载一个信任域**。使用有权访问本机 Docker 套接字的非 root 账号。准备 Bash，以及支持 cgroup v2、内存、CPU、进程数和 seccomp 限制的 Docker Engine。服务进程与引擎须能访问相同路径，使用一致的数字用户身份。暂不支持远程引擎、无根模式或用户命名空间重映射。

安装 Git 和 Go 1.25 或以上版本后，克隆仓库并运行首次构建。

```sh
git clone https://github.com/ramulus-ai/sandbox.git
cd sandbox
./scripts/quickstart.sh --pull
```

脚本仅在缺少 `alpine:3.22` 时下载镜像。已有本地镜像时，去掉 `--pull` 即可离线安装。如果你有已校验的 [Linux 离线包](deploy/README.md#install-a-binary-bundle)，在解压后的 `sandbox/` 目录里运行 `./scripts/quickstart.sh --prebuilt --pull`，无需 Git 和 Go。

脚本安装服务端与客户端，临时开启回环端口，在容器里生成并检查 HTML，取回 `build-report.txt`，确认清理后退出。安装目录和数据会保留。以后直接启动服务。

```sh
export PATH="$HOME/.local/lib/ramulus-sandbox:$PATH"
sandboxd
```

在同一台机器上用浏览器打开[本地管理页](http://127.0.0.1:7460)，也可在另一个终端运行以下命令。

```sh
export PATH="$HOME/.local/lib/ramulus-sandbox:$PATH"
export SANDBOX_TOKEN_FILE="$HOME/.local/share/ramulus-sandbox/admin.token"
sandbox info
sandbox run -- sh -c 'printf "hello from %s\n" "$PWD"'
sandbox volume create notes
```

连接另一台设备时，用 `-listen`、`-tls-cert` 和 `-tls-key` 在可信地址开启加密入口。在网页上申请配对码，或运行 `sandbox login --pair`。核对设备上的短码后，管理员在本机执行 `sandbox pair CODE laptop --ttl 1h --volume VOLUME_ID`。省略 `--volume` 会授权访问整个信任域的数据。设备凭据只向发起配对的设备交付一次。请勿分享管理员令牌文件。

## 哪些数据会保留

- 关闭标签页后任务继续，直至完成或达到时限。用 `sandbox job wait JOB_ID` 找回结果。运行中可连接按行交互的 `sh`，切网后能接回，任务结束后清空终端内存。
- 每个持久卷同一时间只有一个写入者。停机保留文件，下次运行自动唤醒。管理员必须先停机，再提供完整卷号确认删除。快照单独保留。
- 快照加密后会回读校验，默认仅支持本机手动快照。指定 `-backup-dir` 并挂载独立存储后，才开启自动备份。请把 `recovery.key` 另行保管，并实际演练恢复。新实例不会从工作区备份继承旧设备凭据。
- 任务默认断开外网，根文件系统只读，限制 CPU、内存、进程数和输出量。工作区逻辑容量在文件操作和任务边界检查。需要实时硬限制时，请给数据盘配置文件系统配额。禁止把 Docker 套接字、管理数据和备份挂入任务。容器与宿主共享内核，互不信任的租户应分配独立虚拟机。

## 从第一次运行到日常使用

在「工作区」选择临时任务或保留文件。运行示例后，查看报告与清理状态，再打开生成的文件。配对后的另一台设备可以继续使用同一工作区。文件、运行记录、终端和备份在同一页切换，详情面板会提示哪些修改尚未完成备份校验。手机上可用底部导航和详情抽屉。

[工作台](packages/workbench-ui/README.md)采用独立的 React 和 TypeScript 应用，支持简体中文、英语、跟随系统外观与键盘操作，随 Go 二进制一起安装。单机仍保留[旧版控制台](http://127.0.0.1:7460/classic)。切换版本前先保存草稿，核对未决写入。旧版界面没有条件编辑能力。

- [文件版本](api/file-revisions.md)保护文本编辑。遇到其他设备修改时可以对比差异、另存副本。连接旧服务时编辑器保持只读，上传替换前请核对风险提示。
- [受管模板](api/templates.md)使用预载镜像和一次性依赖挂载。可选的[依赖下载](api/templates.md#verified-input)允许服务按审批为一次构建取回一个文件。[离线恢复演练](deploy/template-rehearsal.md)会核对仅保留源码和锁文件时能否重新构建。
- [交互会话](api/interactive.md)支持可选的伪终端和独立本机来源预览。预览只返回获授权且大小受限的静态内容。公网端口转发和容器直接出网保持关闭。
- [TypeScript SDK](sdk/typescript/README.md) 和 [Go SDK](sdk/README.md) 可独立接入编辑器、智能体和自动化系统。可从[独立示例](examples/typescript/README.md)与[兼容性测试](conformance/README.md)开始，无需安装 Ramulus。

## 选择部署方式

| 使用范围 | 所需组件与限制 |
| --- | --- |
| 个人或受信团队 | 从一个 Go 服务和本机 Docker 起步。无需常驻 Node 进程、数据库、计费账号或许可服务器。默认关闭遥测。 |
| 受保护的单机 | 先为每个执行槽准备有硬限制的文件系统和独立备份目标，再启用[生产模式](deploy/README.md#opt-in-protected-storage-on-one-trusted-linux-machine)。整机状态和单卷数据分别演练恢复。参考[容量实测](deploy/capacity.md)及[负载演练](deploy/soak.md)。 |
| 企业专属试点 | 可选的 [Node 和 Hono 服务](apps/control-plane/README.md)使用 PostgreSQL 和 OIDC，提供项目角色、服务账号、审计、排队、事件和预算。搭配[专属节点](deploy/node.md)、[单项目存储](deploy/node-storage.md)和[已校验的迁移副本](deploy/team-transfers.md)。恢复副本不会自动接管源卷。 |
| 共享托管 | 保持关闭。[硬件隔离适配器](deploy/hardware.md)要求已批准的基础设施和独立验证服务。开放前请完成[证据审查](deploy/hosting-review.md)。跨故障域可用性和结算尚无生产签收。 |

专属部署另需规划[运维审批](deploy/team-operator.md)、[数据库恢复](deploy/team-recovery.md)和[成本对比](deploy/costs.md)。进行采购和利润测算前，请用实际数据替换示例单价及负载。当前不承诺内存快照或透明跨区切换。请勿将凭据写入命令或输出。

核对连续两个账期时，可用离线运维命令 `ledger` 导出 v1 JSON，或用 [`ledger-stream`](deploy/team-operator.md#stream-a-v2-capture) 生成私有 v2 NDJSON 文件。流式格式最多接收 2,000,000 笔投递。

## 构建、运维和接入

[接口规范](api/README.md) · [安装、升级与恢复](deploy/README.md) · [构建示例](examples/ci/main.go) · [在线编辑器示例](examples/ide/main.go) · [安全说明](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

用 `./scripts/verify.sh` 运行离线测试和迁移演练。在专用 Docker 机器上使用 `./scripts/verify.sh --linux` 验证容器执行、重连和进程异常退出。开发者可按说明[构建网页](apps/web/README.md)、[离线重建](deploy/offline-web.md)和[验证制品来源](deploy/provenance.md)。默认 Go 构建包含编译好的资源及其对应源码，访问 `GET /source.tar.gz` 无需登录即可下载。运行数据应保存在源码树之外。

[许可范围](LICENSE)规定核心采用 AGPL-3.0-only 与另行签署的商业许可双轨，独立客户端、协议、示例及兼容性测试采用 Apache-2.0。[第三方材料](THIRD_PARTY_NOTICES.md)保留各自许可。
