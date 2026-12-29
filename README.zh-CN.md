[English](README.md)

# Ramulus Sandbox

跑一次临时构建，拿到报告后自动回收计算资源。需要接着做时，把文件留在持久工作区，从另一台设备回来继续。自托管无需官方账号、联网激活、集群或云端接口。服务端内置管理页，另提供命令行和 Go SDK。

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
- 本版尚未提供出站策略后端、端口预览、内存快照、跨区切换或多租户调度。默认关闭遥测。请勿把凭据写入命令或输出。

## 构建、运维和接入

[接口规范](api/README.md) · [命令行与开发包](sdk/README.md) · [安装与恢复](deploy/README.md) · [构建示例](examples/ci/main.go) · [在线编辑器示例](examples/ide/main.go) · [安全说明](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

运行 `./scripts/verify.sh` 做离线测试和迁移演练。专用 Docker 机器可用 `./scripts/verify.sh --linux` 增加真实执行、重连和进程异常退出测试。网页逻辑测试使用 Node 24 和 `node --test internal/web/client.test.mjs`。核心只依赖 Go 标准库，构建时嵌入管理页和匹配的源码包。`GET /source.tar.gz` 无需登录即可下载。运行数据应保存在源码树之外。

[许可范围](LICENSE)规定核心采用 AGPL-3.0-only 与另行签署的商业许可双轨，独立客户端、协议、示例及兼容性测试采用 Apache-2.0。[第三方材料](THIRD_PARTY_NOTICES.md)保留各自许可。
