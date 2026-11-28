// build: 2026-10-17 custom-fields-admin
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const ExcelJS = require('exceljs');

const app = express();
const PORT = process.env.PORT || 3000;
// 数据库目录：本地默认写在项目根目录，Docker 通过 DATA_DIR=/app/data 挂卷持久化
const DATA_DIR = process.env.DATA_DIR || __dirname;

// ---------- 数据库 ----------
const db = new Database(path.join(DATA_DIR, 'data.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reported_at TEXT,
  submitted_at TEXT,
  brand TEXT DEFAULT '',
  model TEXT DEFAULT '',
  device_type TEXT DEFAULT '',
  hostname TEXT DEFAULT '',
  serial TEXT DEFAULT '',
  os_version TEXT DEFAULT '',
  os_build TEXT DEFAULT '',
  cpu TEXT DEFAULT '',
  logged_user TEXT DEFAULT '',
  memory_total_gb TEXT DEFAULT '',
  memory_json TEXT DEFAULT '[]',
  disk_json TEXT DEFAULT '[]',
  network_json TEXT DEFAULT '[]',
  software_json TEXT DEFAULT '[]',
  gpu_json TEXT DEFAULT '[]',
  user_name TEXT DEFAULT '',
  department TEXT DEFAULT '',
  extra_json TEXT DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// 迁移：旧库缺列时自动添加（CREATE TABLE IF NOT EXISTS 不会改已有表）
{
  const cols = db.prepare("PRAGMA table_info(records)").all();
  if (!cols.find((c) => c.name === 'extra_json')) {
    db.exec("ALTER TABLE records ADD COLUMN extra_json TEXT DEFAULT '[]'");
  }
  // 设备唯一标识（主板序列号优先，其次物理网卡 MAC），用于识别同一台机器
  if (!cols.find((c) => c.name === 'device_id')) {
    db.exec("ALTER TABLE records ADD COLUMN device_id TEXT DEFAULT ''");
  }
  // 最近一次上报相比上一次发生变化的字段：[{field,label,old,new}]
  if (!cols.find((c) => c.name === 'changes_json')) {
    db.exec("ALTER TABLE records ADD COLUMN changes_json TEXT DEFAULT '[]'");
  }
  // 显卡：集显 + 独立显卡 [{name, vram_gb, driver, type}]
  if (!cols.find((c) => c.name === 'gpu_json')) {
    db.exec("ALTER TABLE records ADD COLUMN gpu_json TEXT DEFAULT '[]'");
  }
}

// 清洗字符串：白名单方式，只保留 XML 1.0 合法字符，避免 ExcelJS 生成损坏的 .xlsx
function cleanXml(v) {
  if (typeof v !== 'string') return v;
  // XML 1.0 合法字符：\t(\x09) \n(\x0A) \r(\x0D) \x20-\xD7FF \xE000-\xFFFD
  // 过滤控制字符、代理对(\uD800-\uDFFF)、非字符(\uFFFE \uFFFF)等
  return v.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD]/g, '');
}

// ---------- 工具 ----------
function s(v, max = 300) {
  if (v === undefined || v === null) return '';
  return String(v).trim().slice(0, max);
}

function fmtNow(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function parseJson(str, fallback) {
  try {
    const v = JSON.parse(str);
    return Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

// ---------- 设备唯一标识 ----------
// 以主板/BIOS 序列号优先，其次物理网卡 MAC；主机名只作为兜底，避免改主机名后重复登记
const BAD_SERIALS = new Set([
  '', 'default string', 'to be filled by o.e.m.', 'none', 'unknown', 'not specified',
  'system serial number', '0', 'n/a', 'null', 'invalid', 'base board serial number',
  '123456789', '0123456789', '0000000000',
]);

function normSerial(v) {
  const t = s(v).trim();
  if (!t || BAD_SERIALS.has(t.toLowerCase())) return '';
  return t.toUpperCase();
}

// 虚拟/蓝牙/VPN 等网卡的 MAC 不稳定，不能作为设备标识
const VIRTUAL_NIC = /virtual|vmware|virtualbox|hyper-v|vethernet|tap|tun|loopback|vpn|bluetooth|wan miniport|wsl|docker|bridge|zerotier|tailscale|hamachi|npcap|radmin|parallels|qemu|wireguard/i;

function isMac(v) {
  return /^([0-9A-F]{2}[:-]){5}[0-9A-F]{2}$/i.test(s(v));
}

function pickPhysicalMac(network) {
  if (!Array.isArray(network)) return '';
  const macs = network
    .filter((n) => n && !VIRTUAL_NIC.test(s(n.name)))
    .map((n) => s(n.mac).replace(/-/g, ':').toUpperCase())
    .filter(isMac);
  return macs.sort()[0] || '';
}

function computeDeviceId(serial, network) {
  const sn = normSerial(serial);
  if (sn) return `SN:${sn}`.slice(0, 120);
  const mac = pickPhysicalMac(network);
  return mac ? `MAC:${mac}` : '';
}

// 上报记录的 guid：优先用设备标识，没有标识时退回旧逻辑（主机名+序列号）
function makeGuid(deviceId, hostname, serial) {
  const raw = deviceId || `${s(hostname).toUpperCase()}_${s(serial)}`;
  const clean = s(raw, 160).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || crypto.randomUUID();
}

// ---------- 上报信息变化检测 ----------
// 只比较采集到的设备信息；IP、软件列表等易变项不参与，避免天天报红
const DIFF_TEXT_FIELDS = [
  ['brand', '品牌'], ['model', '型号'], ['device_type', '设备类型'],
  ['hostname', '主机名'], ['serial', '设备序列号'], ['os_version', '操作系统'],
  ['os_build', '系统版本'], ['cpu', 'CPU'], ['logged_user', '当前登录用户'],
  ['memory_total_gb', '内存大小'],
];

function sumOf(json, fn) {
  return parseJson(json, []).map(fn).filter(Boolean).sort().join('; ');
}

const MEM_SUM = (json) => sumOf(json, (m) => `${s(m.slot)}|${s(m.capacity_gb)}GB|${s(m.partno)}`);
const DISK_SUM = (json) => sumOf(json, (d) => `${s(d.model)}|${s(d.size_gb)}GB|${s(d.serial)}`);
const NIC_SUM = (json) => sumOf(json, (n) => s(n.mac).replace(/-/g, ':').toUpperCase());
const GPU_SUM = (json) => sumOf(json, (g) => `${s(g.name)}|${s(g.type)}`);

function brief(v, max = 90) {
  const t = s(v, 1000);
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function diffRecord(oldRow, data) {
  const out = [];
  const push = (field, label, oldVal, newVal) => {
    const a = s(oldVal, 1000);
    const b = s(newVal, 1000);
    if (a !== b) out.push({ field, label, old: brief(a), new: brief(b) });
  };

  for (const [field, label] of DIFF_TEXT_FIELDS) {
    push(field, label, oldRow[field], data[field]);
  }
  // 复杂结构按稳定摘要比较，只记录"有变化"，不展开明细
  const complex = [
    ['memory', '内存条配置', MEM_SUM(oldRow.memory_json), MEM_SUM(data.memory_json)],
    ['disk', '硬盘配置', DISK_SUM(oldRow.disk_json), DISK_SUM(data.disk_json)],
    ['network', '网卡 MAC', NIC_SUM(oldRow.network_json), NIC_SUM(data.network_json)],
    ['gpu', '显卡', GPU_SUM(oldRow.gpu_json), GPU_SUM(data.gpu_json)],
  ];
  for (const [field, label, a, b] of complex) {
    if (a !== b) out.push({ field, label, old: brief(a), new: brief(b) });
  }
  return out.slice(0, 20);
}

// 按设备标识查找已有记录：精确匹配 → 有效序列号 → 物理网卡 MAC
// （MAC 兜底用于老采集器只上报了 MAC、升级后又带上主板序列号的情况）
function findExistingRecord(deviceId, serial, network) {
  if (deviceId) {
    const hit = db.prepare('SELECT * FROM records WHERE device_id = ? ORDER BY id LIMIT 1').get(deviceId);
    if (hit) return hit;
  }
  const sn = normSerial(serial);
  if (sn) {
    const hit = db.prepare('SELECT * FROM records WHERE UPPER(TRIM(serial)) = ? ORDER BY id LIMIT 1').get(sn);
    if (hit) return hit;
  }
  const mac = pickPhysicalMac(network);
  if (mac) {
    const hit = db.prepare('SELECT * FROM records WHERE device_id = ? ORDER BY id LIMIT 1').get(`MAC:${mac}`);
    if (hit) return hit;
  }
  return null;
}

// 回填旧记录的设备标识（旧库里只存了序列号和网卡信息）
{
  const rows = db.prepare("SELECT id, serial, network_json FROM records WHERE device_id IS NULL OR device_id = ''").all();
  const upd = db.prepare('UPDATE records SET device_id = ? WHERE id = ?');
  for (const r of rows) {
    const id = computeDeviceId(r.serial, parseJson(r.network_json, []));
    if (id) upd.run(id, r.id);
  }
}

function rowOut(row, withJson = false) {
  if (!row) return null;
  const base = {
    id: row.id,
    guid: row.guid,
    status: row.status,
    reported_at: row.reported_at,
    submitted_at: row.submitted_at,
    brand: row.brand,
    model: row.model,
    device_type: row.device_type,
    hostname: row.hostname,
    serial: row.serial,
    os_version: row.os_version,
    os_build: row.os_build,
    cpu: row.cpu,
    logged_user: row.logged_user,
    memory_total_gb: row.memory_total_gb,
    user_name: row.user_name,
    department: row.department,
    extra: parseJson(row.extra_json, []),
    device_id: row.device_id || '',
    changes: parseJson(row.changes_json, []),
  };
  const network = parseJson(row.network_json, []);
  base.network = network;
  base.ip = [...new Set(network.map((n) => n.ip).filter(Boolean))].join(', ');
  const gpus = parseJson(row.gpu_json, []);
  base.gpus = gpus;
  // 集显/独显分开汇总，供列表和 Excel 展示
  base.gpu_integrated = gpus.filter((g) => g.type === 'integrated').map((g) => g.name).join(' / ');
  base.gpu_discrete = gpus.filter((g) => g.type !== 'integrated').map((g) => g.name).join(' / ');
  // 列表若选择明细列，直接用这些摘要文本
  base.memory_detail = parseJson(row.memory_json, [])
    .map((m) => `${m.slot || ''} ${m.capacity_gb || '?'}GB ${m.speed || '?'}MHz`.trim()).join('\n');
  base.disk_detail = parseJson(row.disk_json, [])
    .map((d) => `${d.model || ''} ${d.size_gb || '?'}GB`.trim()).join('\n');
  base.net_detail = network.map((n) => `${n.name || ''} IP:${n.ip || ''} MAC:${n.mac || ''}`).join('\n');
  base.extra_detail = parseJson(row.extra_json, [])
    .map((x) => `${x.label || ''}: ${x.value || ''}`).join('\n');
  if (withJson) {
    base.memory = parseJson(row.memory_json, []);
    base.disks = parseJson(row.disk_json, []);
    base.software = parseJson(row.software_json, []);
  } else {
    base.disk_count = parseJson(row.disk_json, []).length;
    base.software_count = parseJson(row.software_json, []).length;
  }
  return base;
}

// ---------- 后台认证（scrypt 密码哈希 + HMAC Cookie Token，无第三方依赖） ----------
const ADMIN_USERNAME = 'admin';
const DEFAULT_PASSWORD = 'admin123';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// 自定义字段定义：[{ key, label, type, required }]，存 settings 表 key=extra_fields
function getExtraFields() {
  const v = getSetting('extra_fields');
  if (!v) return [];
  try {
    const arr = JSON.parse(v);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function setExtraFields(fields) {
  setSetting('extra_fields', JSON.stringify(fields));
}
// 生成稳定的列 key（extra_N），返回 { label -> key } 映射
function buildExtraFieldMap() {
  return getExtraFields().map((f, i) => ({ ...f, colKey: `extra_${i}` }));
}

// ---------- 后台可配置的显示 / 导出列 ----------
const COLUMN_DEFS = [
  { key: 'status', label: '状态', width: 10 },
  { key: 'reported_at', label: '上报时间', width: 20 },
  { key: 'submitted_at', label: '提交时间', width: 20 },
  { key: 'hostname', label: '主机名', width: 18 },
  { key: 'brand_model', label: '品牌 / 型号', width: 30 },
  { key: 'device_type', label: '类型', width: 10 },
  { key: 'os_version', label: '操作系统', width: 24 },
  { key: 'logged_user', label: '当前登录用户', width: 18 },
  { key: 'user_name', label: '使用人', width: 12 },
  { key: 'department', label: '部门', width: 16 },
  { key: 'ip', label: 'IP 地址', width: 18 },
  { key: 'memory_total_gb', label: '内存', width: 10 },
  { key: 'cpu', label: 'CPU', width: 36 },
  { key: 'gpu_integrated', label: '集显', width: 30 },
  { key: 'gpu_discrete', label: '独立显卡', width: 30 },
  { key: 'serial', label: '设备序列号', width: 20 },
  { key: 'os_build', label: '系统版本号', width: 18 },
  { key: 'disk_count', label: '硬盘数', width: 8 },
  { key: 'software_count', label: '软件数', width: 8 },
  { key: 'memory_detail', label: '内存明细', width: 40 },
  { key: 'disk_detail', label: '硬盘明细', width: 46 },
  { key: 'net_detail', label: '网卡/IP/MAC', width: 40 },
  { key: 'extra_all', label: '自定义字段（每字段一列）', width: 22 },
];
const COLUMN_KEYS = new Set(COLUMN_DEFS.map((c) => c.key));
const DEFAULT_COLUMNS = [
  'status', 'reported_at', 'hostname', 'brand_model', 'device_type', 'os_version',
  'logged_user', 'user_name', 'department', 'ip', 'memory_total_gb',
  'disk_count', 'software_count', 'cpu', 'gpu_integrated', 'gpu_discrete',
];

// 列表与 Excel 导出共用同一份列选择
function getListColumns() {
  const v = getSetting('list_columns');
  if (!v) return DEFAULT_COLUMNS.slice();
  try {
    const arr = JSON.parse(v);
    const keys = Array.isArray(arr) ? arr.filter((k) => COLUMN_KEYS.has(k)) : [];
    return keys.length ? keys : DEFAULT_COLUMNS.slice();
  } catch { return DEFAULT_COLUMNS.slice(); }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  let hashBuf;
  try { hashBuf = Buffer.from(hash, 'hex'); } catch { return false; }
  const test = crypto.scryptSync(String(password), salt, 64);
  if (test.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(hashBuf, test);
}

// 首次启动：初始密码与签名密钥
if (!getSetting('admin_password')) setSetting('admin_password', hashPassword(DEFAULT_PASSWORD));
let TOKEN_SECRET = getSetting('token_secret');
if (!TOKEN_SECRET) {
  TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  setSetting('token_secret', TOKEN_SECRET);
}

function signToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return false;
  const dot = token.lastIndexOf('.');
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let expect;
  try { expect = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url'); } catch { return false; }
  if (Buffer.byteLength(sig) !== Buffer.byteLength(expect)) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch { return false; }
}
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  header.split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isAuthed(req) {
  return verifyToken(parseCookies(req.headers.cookie).admin_token);
}
function authCookie(token) {
  return `admin_token=${token}; HttpOnly; Path=/; Max-Age=${Math.round(TOKEN_TTL_MS / 1000)}; SameSite=Lax`;
}
function clearAuthCookie() {
  return 'admin_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax';
}
// 统一鉴权中间件：API 返回 401 JSON，页面跳转登录页
function requireAdmin(req, res, next) {
  if (isAuthed(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ ok: false, error: '未登录或登录已过期' });
  return res.redirect('/admin/login');
}

app.use(express.json({ limit: '4mb' }));
// 防止直接访问 /admin.html 绕过 /admin 守卫
app.use((req, res, next) => {
  if (req.path === '/admin.html' && !isAuthed(req)) return res.redirect('/admin/login');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    if (filePath.endsWith('.exe')) res.setHeader('Content-Disposition', 'attachment; filename="' + path.basename(filePath) + '"');
  },
}));

// ---------- 后台登录 / 登出 / 会话 / 修改密码 ----------
app.post('/api/admin/login', (req, res) => {
  const username = s(req.body.username, 50);
  const password = req.body.password === undefined || req.body.password === null ? '' : String(req.body.password).slice(0, 100);
  if (username !== ADMIN_USERNAME || !verifyPassword(password, getSetting('admin_password'))) {
    return res.status(401).json({ ok: false, error: '账号或密码错误' });
  }
  res.setHeader('Set-Cookie', authCookie(signToken()));
  res.json({ ok: true, username: ADMIN_USERNAME });
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', clearAuthCookie());
  res.json({ ok: true });
});

app.get('/api/admin/session', requireAdmin, (req, res) => {
  res.json({ ok: true, username: ADMIN_USERNAME });
});

app.post('/api/admin/change-password', requireAdmin, (req, res) => {
  const oldPwd = req.body.old_password === undefined || req.body.old_password === null ? '' : String(req.body.old_password).slice(0, 100);
  const newPwd = req.body.new_password === undefined || req.body.new_password === null ? '' : String(req.body.new_password).slice(0, 100);
  if (!verifyPassword(oldPwd, getSetting('admin_password'))) {
    return res.status(400).json({ ok: false, error: '原密码错误' });
  }
  if (newPwd.length < 6) {
    return res.status(400).json({ ok: false, error: '新密码至少 6 位' });
  }
  setSetting('admin_password', hashPassword(newPwd));
  res.json({ ok: true });
});

// ---------- 后台：获取自定义字段定义 ----------
app.get('/api/admin/extra-fields', requireAdmin, (req, res) => {
  res.json({ ok: true, fields: getExtraFields() });
});

// ---------- 后台：保存自定义字段定义（全量） ----------
app.post('/api/admin/extra-fields', requireAdmin, (req, res) => {
  const input = req.body && Array.isArray(req.body.fields) ? req.body.fields : [];
  const fields = [];
  const seenKeys = new Set();
  for (const f of input) {
    if (!f || typeof f !== 'object') continue;
    const key = s(f.key, 50).replace(/[^A-Za-z0-9_]/g, '').toLowerCase();
    const label = s(f.label, 50);
    if (!label) continue;
    const type = ['text', 'number', 'date', 'tel', 'email'].includes(f.type) ? f.type : 'text';
    const required = !!f.required;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    fields.push({ key, label, type, required });
  }
  if (fields.length > 50) return res.status(400).json({ ok: false, error: '字段数量不能超过 50 个' });
  setExtraFields(fields);
  res.json({ ok: true, fields });
});

// ---------- 后台：列表 / 导出列配置 ----------
app.get('/api/admin/columns', requireAdmin, (req, res) => {
  res.json({ ok: true, columns: COLUMN_DEFS.map(({ key, label }) => ({ key, label })), selected: getListColumns() });
});

app.post('/api/admin/columns', requireAdmin, (req, res) => {
  const input = req.body && Array.isArray(req.body.keys) ? req.body.keys : [];
  const keys = [];
  for (const k of input) {
    if (COLUMN_KEYS.has(k) && !keys.includes(k)) keys.push(k);
  }
  if (!keys.length) return res.status(400).json({ ok: false, error: '至少保留一列' });
  setSetting('list_columns', JSON.stringify(keys));
  res.json({ ok: true, selected: keys });
});

// ---------- 信息上报（collect.ps1 / collect.exe 调用） ----------
function normDeviceType(v) {
  const t = s(v).toLowerCase();
  if (['laptop', 'mobile', 'notebook', 'portable', '笔记本', '笔记本电脑'].includes(t)) return '笔记本';
  if (['desktop', 'pc', '台式机', '台式电脑'].includes(t)) return '台式机';
  return s(v);
}

app.post('/api/report', (req, res) => {
  const b = req.body || {};
  if (!s(b.hostname)) return res.status(400).json({ ok: false, error: 'hostname required' });

  const rawNetwork = Array.isArray(b.network) ? b.network : [];
  const deviceId = computeDeviceId(b.serial, rawNetwork);
  const now = fmtNow();
  const data = {
    brand: s(b.brand),
    model: s(b.model),
    device_type: normDeviceType(b.device_type),
    hostname: s(b.hostname),
    serial: s(b.serial),
    os_version: s(b.os_version),
    os_build: s(b.os_build),
    cpu: s(b.cpu),
    logged_user: s(b.logged_user),
    memory_total_gb: s(b.memory_total_gb),
    memory_json: JSON.stringify(Array.isArray(b.memory) ? b.memory : []),
    disk_json: JSON.stringify(Array.isArray(b.disks) ? b.disks : []),
    network_json: JSON.stringify(rawNetwork),
    software_json: JSON.stringify(Array.isArray(b.software) ? b.software : []),
    gpu_json: JSON.stringify(Array.isArray(b.gpus) ? b.gpus : []),
  };

  // 识别同一台设备：设备标识（序列号/MAC）优先，退回旧的 主机名+序列号
  let existing = findExistingRecord(deviceId, b.serial, rawNetwork);
  if (!existing) {
    existing = db.prepare('SELECT * FROM records WHERE guid = ?')
      .get(makeGuid('', b.hostname, b.serial));
  }

  if (existing) {
    // 硬件信息更新，已填写的使用人/部门保留；记录本次相比上次上报表述的变化
    const changes = diffRecord(existing, data);
    const setSql = Object.keys(data).map((k) => `${k} = @${k}`).join(', ');
    db.prepare(`UPDATE records SET reported_at = @reported_at, device_id = @device_id,
      changes_json = @changes_json, ${setSql} WHERE id = @id`)
      .run({
        ...data,
        reported_at: now,
        device_id: deviceId || existing.device_id || '',
        changes_json: JSON.stringify(changes),
        id: existing.id,
      });
    return res.json({ ok: true, id: existing.guid, changes: changes.length });
  }

  const guid = makeGuid(deviceId, b.hostname, b.serial);
  db.prepare(`INSERT INTO records (guid, status, reported_at, device_id, changes_json,
      ${Object.keys(data).join(', ')})
    VALUES (@guid, 'pending', @reported_at, @device_id, '[]', ${Object.keys(data).map((k) => `@${k}`).join(', ')})`)
    .run({ ...data, guid, reported_at: now, device_id: deviceId });
  res.json({ ok: true, id: guid, changes: 0 });
});

// ---------- 前台：按 guid 查询信息 ----------
app.get('/api/info', (req, res) => {
  const row = db.prepare('SELECT * FROM records WHERE guid = ?').get(s(req.query.id, 200));
  if (!row) return res.status(404).json({ ok: false, error: '未找到该记录，请先在目标电脑上运行 collect.ps1' });
  res.json({ ok: true, data: rowOut(row, true) });
});

// ---------- 前台：获取自定义字段定义（公开，登记页加载用） ----------
app.get('/api/extra-fields', (req, res) => {
  res.json({ ok: true, fields: getExtraFields() });
});

// ---------- 前台：提交使用人/部门 ----------
app.post('/api/submit', (req, res) => {
  const { id, user_name, department, extra } = req.body || {};
  const user = s(user_name, 100);
  const dept = s(department, 100);
  if (!id) return res.status(400).json({ ok: false, error: '缺少 id' });
  if (!user) return res.status(400).json({ ok: false, error: '请填写使用人' });
  if (!dept) return res.status(400).json({ ok: false, error: '请填写部门' });

  // 自定义字段：数组 [{label, value}]，过滤空 label，单字段长度上限
  let extraArr = [];
  if (Array.isArray(extra)) {
    extraArr = extra
      .map((it) => ({ label: s(it && it.label, 50), value: s(it && it.value, 200) }))
      .filter((it) => it.label)
      .slice(0, 20);
  }

  const row = db.prepare('SELECT id, status FROM records WHERE guid = ?').get(s(id, 200));
  if (!row) return res.status(404).json({ ok: false, error: '记录不存在' });
  if (row.status === 'submitted') return res.status(409).json({ ok: false, error: '该记录已提交，请勿重复提交' });

  db.prepare("UPDATE records SET user_name = ?, department = ?, extra_json = ?, status = 'submitted', submitted_at = ? WHERE id = ?")
    .run(user, dept, JSON.stringify(extraArr), fmtNow(), row.id);
  res.json({ ok: true });
});

// ---------- 后台：记录列表（需登录） ----------
app.get('/api/records', requireAdmin, (req, res) => {
  const q = s(req.query.q, 100);
  let rows;
  if (q) {
    const like = `%${q}%`;
    rows = db.prepare(`
      SELECT * FROM records
      WHERE hostname LIKE ? OR brand LIKE ? OR model LIKE ? OR user_name LIKE ?
         OR department LIKE ? OR serial LIKE ? OR logged_user LIKE ? OR device_type LIKE ?
      ORDER BY reported_at DESC
    `).all(like, like, like, like, like, like, like, like);
  } else {
    rows = db.prepare('SELECT * FROM records ORDER BY reported_at DESC').all();
  }
  res.json({ ok: true, data: rows.map((r) => rowOut(r)) });
});

// ---------- 后台：单条详情（需登录） ----------
app.get('/api/records/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM records WHERE id = ?').get(Number(req.params.id) || 0);
  if (!row) return res.status(404).json({ ok: false, error: '记录不存在' });
  res.json({ ok: true, data: rowOut(row, true) });
});

// ---------- 后台：删除单条记录（需登录） ----------
app.delete('/api/records/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: '无效的记录 ID' });
  }
  const info = db.prepare('DELETE FROM records WHERE id = ?').run(id);
  if (info.changes === 0) return res.status(404).json({ ok: false, error: '记录不存在或已被删除' });
  res.json({ ok: true });
});

// ---------- 后台：批量删除记录（需登录） ----------
app.post('/api/records/batch-delete', requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
  const nums = ids
    .map((v) => Number(v))
    .filter((v) => Number.isInteger(v) && v > 0)
    .slice(0, 1000); // 单次最多 1000 条，防止超长请求
  if (!nums.length) {
    return res.status(400).json({ ok: false, error: '请至少选择一条有效记录' });
  }
  const placeholders = nums.map(() => '?').join(',');
  const info = db.prepare(`DELETE FROM records WHERE id IN (${placeholders})`).run(...nums);
  res.json({ ok: true, deleted: info.changes });
});

// ---------- 后台登录页 ----------
app.get('/admin/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// ---------- 后台页面（需登录） ----------
app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ---------- 后台：导出 Excel（需登录，支持时间段筛选） ----------
app.get('/admin/export', requireAdmin, async (req, res) => {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const from = dateRe.test(s(req.query.from, 10)) ? s(req.query.from, 10) : '';
  const to = dateRe.test(s(req.query.to, 10)) ? s(req.query.to, 10) : '';
  let rows;
  if (from && to) {
    rows = db.prepare('SELECT * FROM records WHERE reported_at >= ? AND reported_at <= ? ORDER BY reported_at DESC')
      .all(from + ' 00:00:00', to + ' 23:59:59');
  } else if (from) {
    rows = db.prepare('SELECT * FROM records WHERE reported_at >= ? ORDER BY reported_at DESC').all(from + ' 00:00:00');
  } else if (to) {
    rows = db.prepare('SELECT * FROM records WHERE reported_at <= ? ORDER BY reported_at DESC').all(to + ' 23:59:59');
  } else {
    rows = db.prepare('SELECT * FROM records ORDER BY reported_at DESC').all();
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = '计算机信息收集系统';

  // Sheet1 资产信息
  const ws = wb.addWorksheet('资产信息');

  // 自定义字段列：优先用后台定义的字段列表，再追加旧数据中出现但未定义的 label
  const definedFields = getExtraFields();
  const extraKeys = definedFields.map((f) => f.label);
  const extraKeySet = new Set(extraKeys);
  for (const r of rows) {
    for (const x of parseJson(r.extra_json, [])) {
      const k = (x.label || '').trim();
      if (k && !extraKeySet.has(k)) {
        extraKeySet.add(k);
        extraKeys.push(k);
      }
    }
  }

  // 按后台选中的列生成表头；extra_all 展开为每个自定义字段各一列
  const selectedCols = getListColumns();
  const exportCols = [];
  for (const key of selectedCols) {
    if (key === 'extra_all') {
      extraKeys.forEach((k, i) => exportCols.push({ key: `extra_${i}`, header: k, width: 22, field: 'extra' }));
    } else {
      const def = COLUMN_DEFS.find((c) => c.key === key);
      if (def) exportCols.push({ key: def.key, header: def.label, width: def.width, field: def.key });
    }
  }

  ws.columns = exportCols.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
  ws.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  // Sheet2 软件清单
  const ws2 = wb.addWorksheet('软件清单');
  ws2.columns = [
    { header: '主机名', key: 'hostname', width: 16 },
    { header: '使用人', key: 'user_name', width: 12 },
    { header: '部门', key: 'department', width: 16 },
    { header: '软件名称', key: 'name', width: 44 },
    { header: '版本', key: 'version', width: 18 },
    { header: '发布者', key: 'publisher', width: 30 },
  ];
  ws2.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws2.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
  ws2.views = [{ state: 'frozen', ySplit: 1 }];

  for (const r of rows) {
    const memory = parseJson(r.memory_json, []);
    const disks = parseJson(r.disk_json, []);
    const network = parseJson(r.network_json, []);
    const software = parseJson(r.software_json, []);
    const extras = parseJson(r.extra_json, []);
    const gpus = parseJson(r.gpu_json, []);

    // 自定义字段：按字段名映射到对应列（列 key 用 extra_N 索引，避免中文 key）
    const extraCols = {};
    for (const x of extras) {
      const k = (x.label || '').trim();
      const idx = extraKeys.indexOf(k);
      if (idx >= 0) extraCols[`extra_${idx}`] = x.value || '';
    }

    // 只写入被选中的列
    const rowVals = {};
    for (const c of exportCols) {
      switch (c.field) {
        case 'status': rowVals[c.key] = r.status === 'submitted' ? '已提交' : '待提交'; break;
        case 'brand_model': rowVals[c.key] = `${r.brand || ''} ${r.model || ''}`.trim(); break;
        case 'ip': rowVals[c.key] = rowOut(r).ip; break;
        case 'gpu_integrated': rowVals[c.key] = gpus.filter((g) => g.type === 'integrated').map((g) => g.name).join(' / '); break;
        case 'gpu_discrete': rowVals[c.key] = gpus.filter((g) => g.type !== 'integrated').map((g) => g.name).join(' / '); break;
        case 'disk_count': rowVals[c.key] = disks.length; break;
        case 'software_count': rowVals[c.key] = software.length; break;
        case 'memory_detail':
          rowVals[c.key] = memory.map((m) => `${m.slot || ''} ${m.capacity_gb || '?'}GB ${m.speed || '?'}MHz ${m.manufacturer || ''} ${m.partno || ''}`.trim()).join('\n');
          break;
        case 'disk_detail':
          rowVals[c.key] = disks.map((d) => `${d.model || ''} ${d.size_gb || '?'}GB SN:${d.serial || ''}`).join('\n');
          break;
        case 'net_detail':
          rowVals[c.key] = network.map((n) => `${n.name || ''} IP:${n.ip || ''} MAC:${n.mac || ''}`).join('\n');
          break;
        case 'extra': rowVals[c.key] = extraCols[c.key] || ''; break;
        default: rowVals[c.key] = r[c.field] ?? '';
      }
    }

    ws.addRow(rowVals).eachCell((cell) => {
      // 清洗 XML 非法控制字符，防止 .xlsx 损坏
      if (typeof cell.value === 'string') cell.value = cleanXml(cell.value);
      cell.alignment = { vertical: 'top', wrapText: true };
    });

    for (const sw of software) {
      ws2.addRow({
        hostname: r.hostname,
        user_name: r.user_name,
        department: r.department,
        name: sw.name || '',
        version: sw.version || '',
        publisher: sw.publisher || '',
      }).eachCell((cell) => {
        if (typeof cell.value === 'string') cell.value = cleanXml(cell.value);
      });
    }
  }

  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const datePart = (from && to) ? `${from.replace(/-/g, '')}-${to.replace(/-/g, '')}` : `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  const filename = `计算机信息_${datePart}.xlsx`;

  const buffer = await wb.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.send(Buffer.from(buffer));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`计算机信息收集系统已启动: http://localhost:${PORT}`);
  console.log(`后台管理:            http://localhost:${PORT}/admin`);
});
