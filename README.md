# 杭州仓库管理系统

Node.js 24 + SQLite（sql.js）仓库系统，保留原有物料、出入库、盘点、报表和账号界面。正式访问地址规划为 https://warehouse.tinsmartfm.com。

## 私有数据

仓库中不包含真实库存、流水、账号凭据或数据库备份。上线前通过私有渠道将原始 `warehouse.db` 放到 `/opt/hangzhou-warehouse/data/warehouse.db`，目录权限设为 700，所属用户为容器中的 UID 1000。不要上传数据库到 GitHub、Actions artifacts 或 Docker 镜像。

首次启动会保留物料及流水，替换旧账号的弱密码哈希，为已有账号生成独立随机密码，写入私有数据目录的 `initial-credentials.json`（权限 600）。管理员应通过服务器控制台私下领取并分发密码，登录后修改。该文件包含初始密码，应保存在受控位置。服务日志不打印密码。

缺少原始数据库时禁止正式启动；不会自动创建可上线的空白业务库。

## 本机验证

安装 Node.js 24 或以上版本后执行 `npm ci --ignore-scripts`、`npm test`。测试使用临时目录中的虚构数据，验证登录、服务器权限、保存冲突、文件隔离和重启持久性。真实数据库不要用于自动化测试。

使用 `DATA_DIR` 指向私有数据目录，`PUBLIC_ORIGIN` 设置为实际 HTTPS 来源。生产默认监听 127.0.0.1；容器设置 HOST=0.0.0.0，端口仅向内部 Docker 网络提供。仅本机测试允许 COOKIE_SECURE=false，生产必须使用默认 Secure Cookie。

## 生产部署

`Dockerfile` 提供 test 与 production 两个构建目标。GitHub Actions 在 main 更新时执行测试及生产构建。`scripts/update-server.sh` 在服务器上检查该提交的 verify.yml 工作流成功后才构建部署，使用固定提交 SHA，保留旧容器用于启动失败回滚。服务器无需 GitHub PAT 或 SSH 私钥。

由管理员将更新脚本安装到 `/opt/hangzhou-warehouse/update-server.sh`，将 service/timer 文件安装至 `/etc/systemd/system/`，再启用 warehouse-update.timer。正式更新前必须核对镜像构建、原始数据导入和代理路由。更新不会把发布目录挂载为数据目录。

网站接入服务器现有 Caddy。新建独立 `warehouse-web` Docker 网络，只将仓库容器和现有 Caddy 代理接入。把 `scripts/Caddyfile.fragment` 加入现有配置前先备份，执行 `caddy validate`，成功后平滑 reload。DNS 添加 warehouse 的 A 记录到服务器公网 IP，Caddy 自动处理 HTTPS。现有 waste 与 cleaning 路由应保留。

## 安全与运维

- 服务器用 scrypt 验证密码，使用八小时 HttpOnly、Secure、SameSite=Strict 会话，重启后需重新登录。
- 接口拒绝旧共享令牌；不返回密码哈希。服务器限制操作员只能新增流水，物料及账号由管理员管理。
- 写请求验证来源；登录失败限流。原始数据及备份不通过 HTTP 提供。
- 保存采用版本校验和原子文件替换；每次保存前备份，保留最近 30 份。备份也包含敏感数据，应私有保存，并另行配置异机备份。
- 当前单实例读写，不支持多个应用容器同时打开同一数据库。不要横向扩容。
- 当前数据接口按整库快照保存；冲突时刷新并重新操作。保存失败会停止后续保存并明确提示。

上线完成后还需核对域名证书、登录、库存总量、一次可恢复的写入验证、重启恢复和定时更新状态。配置文件存在不代表已经部署成功。

## 个人 AI Portal 授权

默认没有员工授权。管理员进入“AI Portal 授权管理”，核实员工的独享账号后选择杭州仓库、查询或清单预览，选择每次生成的有效天数并保存。操作员登录自己的账号，在同一页面确认密码，生成并复制个人 Token，粘贴到公司助手集成的个人凭证框。不要填写到聊天或共享凭证中。无需为员工修改云服务器文件。详见 [授权范围和验收](docs/portal-access.md)。
