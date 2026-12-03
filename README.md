# 计算机信息收集系统

> 一个面向 IT 资产登记场景的轻量级工具：员工电脑运行采集器（PowerShell 脚本或 .NET 可执行程序）即可一键上报硬件/系统/软件清单，管理员通过后台查看明细、按条件过滤、导出 Excel。

适用于公司内部盘点计算机资产、登记使用人与部门、统计软件安装情况等场景。

## 功能特性

**前端采集（员工侧）**
- 采集项：品牌型号、设备类型（笔记本/台式机自动识别）、主机名、设备序列号、OS 版本/Build、CPU、当前登录用户、内存规格（插槽/容量/频率/型号）、硬盘（型号/接口/容量/SN）、网卡（MAC/IP）、显卡（集显/独显，型号/显存/驱动版本）、已安装软件清单
- 上报后自动打开浏览器跳转到登记页，员工只需填「使用人 / 部门」，以及管理员在后台预置的自定义字段
- 同一台机器重复上报时复用记录，不会重复建档。识别顺序：**主板序列号 → 物理网卡 MAC → 兼容旧的主机名+序列号**，所以改主机名也会认成同一台
- 四种采集器按场景任选：
  - `collect.ps1` — PowerShell 5.1+ 脚本，无需编译
  - `collect.exe` — .NET Framework 4.0 编译产物，适用 PowerShell 被策略禁用的环境（Win7+ 自带 .NET 4）
  - `collect-ui.exe` — 同上，但带图形界面（地址输入 + 测试连接），给员工自助用
  - `collect.py` — macOS / 统信 UOS / Linux，纯 Python 3.6+ 标准库

**后台管理（IT 侧）**
- 登录鉴权（scrypt 密码哈希 + HMAC 签名 Cookie，12 小时有效期）
- 记录列表 + 关键字搜索；详情弹窗按内存/硬盘/网络/显卡/软件分区展开
- **「⚙ 显示列」**：23 个可选列（状态、上报时间、主机名、品牌/型号、类型、OS、登录用户、使用人、部门、IP、内存、CPU、集显、独立显卡、序列号……），列表与 Excel 导出共用同一份选择
- **「⚙ 自定义字段」**：管理员定义字段名/类型（文本/数字/日期/电话/邮箱）/必填，员工只负责填值；Excel 里每个字段独占一列
- **变更红框**：与上一次上报对比，变了的字段在列表里标红框、详情里显示「上次：旧值」，顶部提示「本次相比上次有 N 项变化」
- 导出 Excel：可按上报时间段（from/to）过滤，含「资产信息」「软件清单」两个工作表
- 单条删除 + 勾选批量删除
- 在线修改管理员密码
- 前端采集/登记页面无需登录，对员工透明

## 架构

```
┌─────────────── 员工电脑 ───────────────┐         ┌──────── 服务器 ────────┐
│  collect.ps1 / collect.exe              │         │  nginx / Lucky :443     │
│  collect-ui.exe / collect.py            │         │   └─ 反代到 Node :3000  │
│   ├─ WMI 读取硬件（含显卡）              │  POST   │       server.js         │
│   ├─ 注册表枚举已安装软件                 │ ──────> │       ├─ Express         │
│   ├─ HTTP POST /api/report              │         │       ├─ better-sqlite3  │
│   └─ 启动浏览器打开登记页                 │         │       ├─ ExcelJS        │
└─────────────────────────────────────────┘         │       └─ data.db (SQLite) │
                                                    │                          │
┌─────────────── 管理员浏览器 ─────────────┐         │                          │
│  /admin      后台记录列表                 │ <─────> │  /api/records (需登录)    │
│  /admin/login 登录页                     │         │  /admin/export (导出 xlsx)│
└─────────────────────────────────────────┘         └──────────────────────────┘
```

技术栈：Node.js + Express 5 + better-sqlite3 + ExcelJS，前端原生 HTML/JS（无框架），数据库 SQLite（零运维）。

## 快速开始

### 1. 飞牛 NAS / Docker 部署（推荐）

如果手上有飞牛 NAS（fnOS）或任何支持 Docker 的主机，这是最省事的部署方式——不用装 Node.js、不用编译、不用配 systemd，一条 docker-compose 起来就能用。

#### 镜像地址

```
ghcr.io/tg2651/computer-info-collector:latest
```

镜像由 GitHub Actions 自动构建，同时支持 `linux/amd64` 和 `linux/arm64`，覆盖飞牛常见机型（含 N1 盒子、ARM NAS）。

#### 飞牛 UI 部署步骤

1. 在飞牛文件管理里建一个空目录，例如 `/vol1/1000/docker/collector`
2. 进入「应用 - Docker」→「项目」→「创建」
3. 选刚才那个目录，把下面的 compose 内容粘进去，点「构建」：

```yaml
services:
  collector:
    image: ghcr.io/tg2651/computer-info-collector:latest
    container_name: computer-info-collector
    ports:
      - "3000:3000"
    volumes:
      - ./data:/app/data
    environment:
      - TZ=Asia/Shanghai
    restart: unless-stopped
```

4. 容器拉起后访问 `http://<飞牛IP>:3000/admin/login`
5. 默认账号 `admin` / `admin123`，**登录后立即改密码**（页面右上角"修改密码"）

数据落在飞牛目录的 `./data/` 下，重建容器数据不丢。仓库根目录的 [`docker-compose.yml`](docker-compose.yml) 是同款内容，可以直接下载后上传到飞牛。

#### 其他 Docker 主机

任何装了 Docker 的机器（Linux/Mac/Windows）都能用同样的 compose 文件部署：

```bash
curl -LO https://raw.githubusercontent.com/tg2651/computer-info-collector/main/docker-compose.yml
docker compose up -d
docker compose logs -f
```

#### 镜像标签说明

| 标签 | 含义 |
|---|---|
| `:latest` | 主分支最新构建，跟随 main 推送 |
| `:1.0.0` / `:1.0` / `:1` | 打 git tag `v1.0.0` 时附带生成，方便锁版本 |
| `:sha-<短哈希>` | 每次构建对应的 commit 短哈希，可追溯 |

#### 在飞牛上本地构建（可选，访问 ghcr 慢时）

把整个仓库（含 Dockerfile）上传到飞牛目录，在 compose 里把 `build: .` 放开、`image:` 注释掉，再点构建即可。首次构建会装 python3/make/g++ 编译 better-sqlite3，amd64 机型约 2-3 分钟，ARM 机型约 5-10 分钟。

```yaml
services:
  collector:
    build: .
    # image: ghcr.io/tg2651/computer-info-collector:latest
    container_name: computer-info-collector
    ports:
      - "3000:3000"
    volumes:
      - ./data:/app/data
    environment:
      - TZ=Asia/Shanghai
    restart: unless-stopped
```

> 飞牛若拉取镜像超时，可在 Docker 配置里加国内镜像源：`https://docker.1ms.run`、`https://docker.1panel.live` 等。

### 2. 服务端部署（裸机 Linux）

详见 [`deploy/setup.sh`](deploy/setup.sh)。简要步骤（CentOS 7 / Ubuntu / Debian 通用）：

```bash
# 1. 安装 Node.js 20+ 与构建工具
curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -     # CentOS/RHEL
# 或:  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -   # Debian/Ubuntu
yum install -y nodejs   # 或 apt-get install -y nodejs

# 2. 上传项目文件到 /opt/collector
mkdir -p /opt/collector
cd /opt/collector
# 把 server.js package.json public/ 复制到这里
npm install --omit=dev

# 3. 用 systemd 守护进程（推荐）
cat > /etc/systemd/system/collector.service <<'EOF'
[Unit]
Description=Computer Info Collector
After=network.target

[Service]
WorkingDirectory=/opt/collector
ExecStart=/usr/bin/node server.js
Restart=always
Environment=PORT=3000

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now collector

# 4. 配置 nginx 反向代理
cat > /etc/nginx/conf.d/collector.conf <<'EOF'
server {
    listen 80;
    server_name _;
    client_max_body_size 10m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
EOF
nginx -t && systemctl reload nginx
```

启动后访问 `http://<服务器IP>/admin/login`，默认账号 **admin** / 密码 **admin123**（**首次登录后请立即在右上角"修改密码"修改！**）。

> ⚠️ 强烈建议在 nginx 启用 HTTPS（Let's Encrypt 免费证书），否则员工上报的硬件信息和 Cookie 都将明文传输。

### 3. 员工侧采集

提供三种采集器，按场景选用：

| 采集器 | 适用场景 | 特点 |
|---|---|---|
| `collect.ps1` | PowerShell 未被禁用（Windows） | 脚本无需编译，双击即跑 |
| `collect.exe` | PowerShell 被禁用 / 需要批量下发（Windows） | 控制台程序，支持命令行参数，适合脚本自动化 |
| `collect-ui.exe` | 员工自行配置 / 首次部署（Windows） | **图形界面**，地址输入框 + 测试连接 + 采集按钮，零门槛 |
| `collect.py` | **macOS / 统信 UOS / Linux** | 纯 Python 3.6+ 标准库，零依赖，终端运行 |

#### collect-ui.exe 图形界面版（推荐给员工）

双击打开后界面包含：
- **服务端地址**输入框（自动读取同目录 `server.txt`）
- **测试连接**按钮：验证服务器是否可达（5 秒超时，2xx/3xx/4xx 算成功，5xx 或网络错误算失败）
- **保存配置**按钮：把当前地址写入 `server.txt`
- **运行日志**区：实时显示采集进度（黑底白字）
- **开始采集**按钮：执行采集+上报（后台线程，UI 不卡死），成功后**自动打开浏览器登记页并退出程序**

使用流程：
1. 双击 `collect-ui.exe`
2. 填入服务端地址（如 `http://192.168.1.100`）
3. 点 **测试连接** 确认服务器可达
4. 点 **保存配置**（下次启动自动读取）
5. 点 **开始采集**，程序会自动完成：采集 → 上报 → 打开浏览器登记页 → 退出
6. 在自动弹出的浏览器页面里填写使用人和部门即可

#### 控制台版（collect.exe / collect.ps1）

运行后：
1. 控制台显示采集进度
2. 自动 POST 到服务器
3. 自动打开浏览器跳转登记页，员工填入"使用人"和"部门"点提交即可

#### macOS / 统信 UOS 版（collect.py）

适用于 macOS 和统信 UOS 等 Linux 发行版，纯 Python 3.6+ 标准库实现，**无需 pip install 任何依赖**。

**前置条件**：系统自带 Python 3（macOS 10.15+ 和 UOS 20+ 默认带）

```bash
# 检查 Python 版本（需 3.6+）
python3 --version
```

**获取脚本**：从仓库根目录下载 [`collect.py`](collect.py)，或在首页 `http://<服务端>/` 下载（如已纳入镜像）。

**运行**：

```bash
# 方式 1：直接传服务端地址
python3 collect.py http://192.168.1.100:3000

# 方式 2：不传地址，首次运行交互输入并自动保存到 server.txt
python3 collect.py

# 方式 3：把地址预先写进 server.txt，双击/拖到终端运行
python3 collect.py
```

运行后流程与 Windows 控制台版一致：采集 → 上报 → 自动打开浏览器登记页 → 员工填使用人/部门提交。

**macOS 注意事项**：

- 首次运行可能弹"无法验证开发者"安全提示，到「系统设置 → 隐私与安全性」点「仍要打开」即可
- 软件/硬件信息读取不需要管理员权限
- 软件清单扫描 `/Applications` 目录下的 `.app`，读取 `Info.plist` 中的版本和 Bundle ID

**统信 UOS 注意事项**：

- 软件清单通过 `dpkg-query` 拉取所有已安装 deb 包（自动过滤 `lib*`、`python3-*`、语言包等系统库）
- 内存条详情、序列号等需读 `/sys/class/dmi/id/`，部分字段需 root；普通用户能拿到总量但拿不到每条详情，属正常
- 硬盘信息优先用 `lsblk -J`（JSON 输出更稳），无 `lsblk` 时降级读 `/sys/block/`
- 网卡读取 `/sys/class/net/` + `ip addr`，过滤 `lo` 回环接口

#### 服务器地址配置

三种采集器都支持以下方式指定服务器地址（按优先级）：

| 优先级 | 方式 | collect.exe 示例 | collect.ps1 示例 |
|---|---|---|---|
| 1 | 命令行参数 | `collect.exe http://192.168.1.100` | `.\collect.ps1 -ServerUrl http://192.168.1.100` |
| 2 | 同目录 `server.txt` 文件 | 第一行写 `http://192.168.1.100` | 同左 |
| 3 | 首次运行交互输入 | 控制台提示后输入，自动保存到 `server.txt` | 同左 |

> `collect-ui.exe` 在输入框里填地址 + 点"保存配置"即可，等价于写入 `server.txt`。
>
> 推荐方式 2：IT 把 `collect.exe`（或 `collect-ui.exe`）和 `server.txt` 一起打包发给员工，员工零配置直接双击。

`server.txt` 格式：
```
http://192.168.1.100
# 井号开头的行是注释，可以写说明
```

### 4. 编译采集器（可选）

仓库**不包含**编译好的 `collect.exe` / `collect-ui.exe`，请按需自行编译。Win7+ 自带的 .NET Framework 4 已附带 `csc.exe`，无需安装任何 SDK：

```bat
:: 控制台版
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe ^
  /nologo /platform:anycpu ^
  /r:System.Management.dll ^
  /out:collect.exe ^
  collector-src\collect.cs

:: 图形界面版（需额外引用 System.Windows.Forms 和 System.Drawing）
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe ^
  /nologo /platform:anycpu ^
  /r:System.Management.dll ^
  /r:System.Windows.Forms.dll ^
  /r:System.Drawing.dll ^
  /out:collect-ui.exe ^
  collector-src\collect-ui.cs
```

- `collect.exe` 约 19KB，无外部依赖
- `collect-ui.exe` 约 24KB，无外部依赖
- 所有 Windows 7 SP1+ / Win10 / Win11 均可直接运行

## 后台使用

| 路径 | 说明 |
|---|---|
| `/admin/login` | 管理员登录 |
| `/admin` | 记录列表（搜索、显示列、自定义字段、批量删除、查看详情） |
| `/admin/export` | 导出 `.xlsx`，支持 `?from=YYYY-MM-DD&to=YYYY-MM-DD` |
| `/api/admin/columns` | 显示列设置（GET 读 / POST 存，列表与导出共用） |
| `/api/admin/extra-fields` | 自定义字段定义（GET 读 / POST 存） |
| `/api/admin/change-password` | 修改密码（页面右上角入口） |
| `/?id=<guid>` | 员工登记页（员工上报后自动打开） |

### 显示列怎么用

后台工具栏「⚙ 显示列」勾选要看的字段，保存即可。**列表和 Excel 导出用的是同一份选择**——勾了 6 列，导出的 xlsx 就只有这 6 列，不会把序列号、内存明细这些一起带出去。默认显示原来的列 + CPU + 集显 + 独立显卡。

### 自定义字段怎么用

后台工具栏「⚙ 自定义字段」→ 新增（如「固定资产编号」，类型文本，必填）→ 保存。员工登记页会自动多出这一栏，填完跟着记录走；Excel 里它是一列独立字段，不会挤在同一个单元格。字段定义存在数据库 `settings` 表，不随镜像更新丢失。

## 资产识别与变更标注

**怎么认出「同一台机器」**：优先用主板序列号（`Win32_BaseBoard.SerialNumber`，组装机取不到时回退 `Win32_BIOS`），拿不到再用物理网卡 MAC（自动排除 VMware / VirtualBox / Hyper-V / TAP / VPN / 蓝牙 / WSL / Docker / Tailscale 等虚拟网卡），最后兼容最早版本的「主机名 + 序列号」guid。命中旧记录就更新，同时把 `device_id` 回填进老数据。

**变更标注的规则**：每次上报和上一次比，比较品牌/型号、设备类型、主机名、序列号、OS、CPU、登录用户、内存、硬盘、MAC 集合。**故意不比 IP**（DHCP 下天天变，比了全是误报），也不比软件清单（装个软件就报红没意义）。命中变更的字段在列表里加红框，详情里给「上次：旧值」。

## 项目结构

```
.
├── server.js                 # 服务端：API + 鉴权 + SQLite + Excel 导出
├── package.json
├── public/                   # 前端静态资源
│   ├── index.html            # 员工登记页（带 id 参数时）/ 下载引导页（无 id）
│   ├── admin.html            # 后台记录管理页
│   ├── login.html            # 管理员登录页
│   └── collect.exe / collect-ui.exe / collect.py   # 由 Actions 在构建时拷入镜像，仓库不含二进制
├── collect.ps1               # Windows PowerShell 采集器
├── collect.py               # macOS / Linux / UOS Python 采集器（纯标准库）
├── collector-src/
│   ├── collect.cs            # C# 控制台采集器源码（编译为 collect.exe）
│   └── collect-ui.cs         # C# WinForms 图形界面采集器源码（编译为 collect-ui.exe）
├── deploy/                   # 部署辅助脚本
│   ├── setup.sh              # 服务器一键安装
│   ├── 第一步-安装密钥.bat    # 安装 SSH 公钥到服务器（需先填入服务器 IP）
│   └── fix-v12.sh            # CentOS 7 上从源码编译 better-sqlite3 v12
├── 启动服务.bat               # Windows 本地开发启动脚本（用 runtime/ 里的便携 Node）
├── Dockerfile                # 多阶段构建镜像（builder 编译 better-sqlite3 + runtime 最小化）
├── docker-compose.yml        # 飞牛 NAS / Docker 主机一键部署
├── .dockerignore             # Docker 构建上下文排除规则
├── .github/workflows/
│   └── docker.yml            # GitHub Actions 多架构构建推送到 ghcr.io
├── .gitignore
├── LICENSE
└── README.md
```

## 安全说明

- **认证**：管理员密码用 scrypt + 16 字节随机盐哈希存储；登录态用 HMAC-SHA256 签名的 base64url Token，放在 HttpOnly + SameSite=Lax 的 Cookie 中，TTL 12 小时。所有鉴权逻辑只用 Node 内置 `crypto` 模块，零第三方依赖。
- **权限**：前台 `/api/report`（员工上报）、`/api/submit`、`/api/info`、`/api/extra-fields` 与 `/?id=...`（登记页）开放；后台 `/api/records*`、`/api/admin/*`、`/admin`、`/admin/export` 全部需要登录。
- **数据**：SQLite 数据库文件 `data.db` 在 `.gitignore` 中，请勿提交到仓库。删除记录不可撤销，生产环境请自行加备份。
- **传输**：默认 HTTP，**强烈建议**在 nginx（或 Lucky / 反代）上启用 HTTPS；如经公网反代，建议把 `/admin*`、`/api/records*` 单独加认证或限制来源 IP，只对员工侧路径免认证。

## 采集器原理

- 硬件信息：通过 WMI 查询 `Win32_ComputerSystem` / `Win32_OperatingSystem` / `Win32_BIOS` / `Win32_BaseBoard` / `Win32_Processor` / `Win32_PhysicalMemory` / `Win32_DiskDrive` / `Win32_NetworkAdapterConfiguration` / `Win32_SystemEnclosure` / `Win32_VideoController`
- 显卡：`Win32_VideoController` 枚举全部显示适配器（过滤 `Microsoft Basic Display` / `Microsoft Remote Display`），显存优先读注册表 `HKLM\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-...}` 下的 `HardwareInformation.qwMemorySize`（WMI 的 `AdapterRAM` 是 uint32，超过 4GB 会溢出成错误值）
- 集显/独显判定：型号名里含 Intel UHD/HD/Iris、Radeon Graphics/Vega、Apple M 归为集显；GeForce/RTX/GTX/Quadro、Radeon RX/Pro、Arc 归为独显
- 已安装软件：枚举注册表 `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*`（同时读 64 位和 32 位视图）以及 `HKCU` 下的同名键，过滤掉系统更新（KB 开头）和系统组件
- 设备类型识别：优先看 `Win32_ComputerSystem.PCSystemType`（2 = 移动设备即笔记本），其次看 `Win32_SystemEnclosure.ChassisTypes`（8/9/10/11/12/14/18/21/30/31/32 为笔记本机箱）
- 无需管理员权限即可运行（WMI 和注册表 HKLM 都是普通用户可读）
- macOS 显卡用 `system_profiler SPDisplaysDataType`，Linux/UOS 用 `lspci` 里的 VGA/3D/Display 设备

## 技术栈

| 层 | 选型 |
|---|---|
| 后端 | Node.js 20+, Express 5 |
| 数据库 | better-sqlite3 (SQLite) |
| Excel 导出 | ExcelJS |
| 前端 | 原生 HTML + JavaScript（无框架） |
| 采集器 | PowerShell 5.1 / C# .NET Framework 4.0 |
| Web 服务器 | nginx（反向代理） |
| 鉴权 | scrypt + HMAC-SHA256（Node 内置 crypto） |

## License

本项目基于 [Apache License 2.0](LICENSE) 开源。

```
Copyright 2026 计算机信息收集系统 contributors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```
