const express = require('express');
const path = require('path');
const bcrypt = require('bcryptjs');
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs'); // 有樣式支援（框線／粗體／填色），SheetJS 社區版冇
const multer = require('multer');
const worktimeCompare = require('./worktime_compare');
const mailer = require('./mailer'); // Brevo / SendGrid / SMTP 通知（未設定 env 會靜默略過）

// 最近一次寄信嘗試（診斷用，放 memory 唔落地；重部署會清空）
let _lastMailAttempt = null;
function recordMailAttempt(kind, to, result) {
  _lastMailAttempt = { kind, to, at: nowStr(), result: result || null };
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }); // 上載 Appointment PDF 用，暫存 memory 唔落地（20MB 上限）

const app = express();
const PORT = process.env.PORT || 3000;

// ====== CRASH SAFETY NET ======
// Express 4 唔會捉 async handler 嘅 rejection；任何漏 catch 嘅 async 錯誤會變
// unhandledRejection 直接撞死個 process（Railway 表現：deployment crashed / 全站 502）。
// 呢度 log 唔退出，等服務唔會因為單一請求錯誤成個死掉；錯誤詳情會出喺 Railway logs。
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED_REJECTION]', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT_EXCEPTION]', err && err.stack ? err.stack : err);
});

// Session lifetime: 24 hours for both the cookie and the server-side expiry.
// Long enough to survive a full exam (max 45 min) plus prep time, and rolling
// refresh via heartbeat keeps it alive while the exam page stays open.
const SESSION_TTL_MS = 24 * 3600000;
// Admin sessions last much longer (30 days) and are kept alive by a background
// heartbeat in admin.html, so an admin editing the warehouse won't be kicked out.
const ADMIN_SESSION_TTL_MS = 30 * 24 * 3600000;

// ====== UPSTASH REDIS (any platform) + DUAL-MODE DATA LAYER ======
const isVercel = !!process.env.VERCEL;
let redis = null;
let redisPing = 'unknown'; // unknown | ok | failed

// Admin RBAC permissions. Each key maps to a feature area. is_super admins automatically have all.
// When editing/adding admin features, just add a new key here and wrap endpoints with requirePermission().
const ADMIN_PERMISSIONS = {
  dashboard:         '看板 Dashboard',
  employees:         '員工管理 Employees',
  admin_mgmt:        '管理員權限 Admin Management',
  exam_config:       '考試配置 Exam Config',
  results:           '成績查看 Results',
  grading:           '問答評分 Essay Grading',
  questions:         '題庫管理 Question Bank',
  warehouse:         '倉存管理 Warehouse',
  commission:        '渠網銷售佣金 Channel Commission',
  leads:             '服務銷售 Technician Leads',
  fleet:             '車隊記錄 Fleet Records',
  worktime:          '工時記錄 Worktime Records',
  worktime_compare:   '工時對比報告 Worktime Compare',
  feedback:          '意見箱 Feedback Box',
  guaranteed_pay:    '保證薪酬 Guaranteed Pay',
  allowance:         '津貼 Allowance',
  monthly_ot_payroll:'月度OT出糧 OT Payroll',
  meetings:          '會議記錄 Meeting Records',
  quiz:              '邏輯測驗 Quiz'
};
const ALL_PERMISSION_KEYS = Object.keys(ADMIN_PERMISSIONS);

// Built-in defaults for job levels. Used as a fallback if data/job_levels.json is missing
// (e.g. on Vercel cold start). The file in data/ takes precedence once it exists.
// 一律 20 題選擇題 —— 問答題／作文題已於 2026-09-16 全面取消。
// 描述用字必須與 getExamCriteria() 一致：
//   初級（junior / P.junior）最多錯 4；高級（senior / P.senior / D.supervisor / PD.supervisor）最多錯 2；
//   管理職級（supervisor / P.supervisor / AAM / DGM / GM / OPM）免考。
const BUILTIN_JOB_LEVELS = [
  { key: 'junior',         label: '初級技術員',                    description: '考試：20題選擇題，最多錯4題（答對16題／80%合格）', is_builtin: true,  order: 1 },
  { key: 'senior',         label: '高級技術員',                    description: '考試：20題選擇題，最多錯2題（答對18題／90%合格）', is_builtin: true,  order: 2 },
  { key: 'supervisor',     label: '技術員主管',                    description: '不用考試（管理職級）',                            is_builtin: true,  order: 3 },
  { key: 'P.junior',       label: '見習技術員',                    description: '考試：20題選擇題，最多錯4題（答對16題／80%合格）', is_builtin: false, order: 4 },
  { key: 'P.senior',       label: '見習高級技術員',                description: '考試：20題選擇題，最多錯2題（答對18題／90%合格）', is_builtin: false, order: 5 },
  { key: 'D.supervisor',   label: '技術員副主管',                  description: '考試：20題選擇題，最多錯2題（答對18題／90%合格）', is_builtin: false, order: 6 },
  { key: 'PD.supervisor',  label: '見習技術員副主管',              description: '考試：20題選擇題，最多錯2題（答對18題／90%合格）', is_builtin: false, order: 7 },
  { key: 'P.supervisor',   label: '見習技術員主管',                description: '不用考試（管理職級）',                            is_builtin: false, order: 8 },
  { key: 'OPM',            label: '技術員經理',                    description: '不用考試（管理職級）',                            is_builtin: false, order: 9 },
  { key: 'AAM',            label: 'Assistant Accounting Manager',  description: '不用考試（管理職級）',                            is_builtin: false, order: 10 },
  { key: 'DGM',            label: 'DGM',                           description: '不用考試（管理職級）',                            is_builtin: false, order: 11 },
  { key: 'GM',             label: 'GM',                            description: '不用考試（管理職級）',                            is_builtin: false, order: 12 }
];
const JOB_LEVEL_FILE = 'job_levels.json';

// Returns the list of job levels. Always returns an array (never null).
async function getJobLevels() {
  let list = await loadJSON(JOB_LEVEL_FILE, null);
  if (!Array.isArray(list) || list.length === 0) {
    list = BUILTIN_JOB_LEVELS.slice();
    // Persist so subsequent reads are consistent.
    try { await saveJSON(JOB_LEVEL_FILE, list); } catch (_) {}
  }
  return list.sort((a, b) => (a.order || 0) - (b.order || 0));
}

// Resolve a level key to its label. Falls back to the key itself if unknown.
async function getLevelLabel(levelKey) {
  if (!levelKey) return '';
  const list = await getJobLevels();
  const found = list.find(l => l.key === levelKey);
  return found ? found.label : levelKey;
}

// Synchronous variant for endpoints that already have the list loaded.
function levelLabelFromList(list, key) {
  const f = list.find(l => l.key === key);
  return f ? f.label : (key || '');
}

// Migration: when an existing non-super admin has no `permissions` field, grant them all (so they aren't locked out).
// 'admin_mgmt' is intentionally NOT included — only super admin manages permissions by default.
async function migrateAdminPermissions() {
  const admins = await loadJSON('admins.json', []);
  let dirty = false;
  const fullSet = ALL_PERMISSION_KEYS.filter(k => k !== 'admin_mgmt');
  for (const a of admins) {
    if (a.is_super) continue;
    if (!Array.isArray(a.permissions)) {
      a.permissions = fullSet.slice();
      dirty = true;
    } else {
      // ⚠️ 唔再自動將新權限 key 加俾現有非超管（否則每次部署加新模組，所有管理員都會自動攞到）。
      // 新權限由超級管理員喺「管理員權限」後台手動授權。
      let changed = false;
      // Existing admins must never hold admin_mgmt — strip it if present.
      if (a.permissions.includes('admin_mgmt')) {
        a.permissions = a.permissions.filter(p => p !== 'admin_mgmt');
        changed = true;
      }
      // One-time migration (2026-09-11): allowance / monthly_ot_payroll / guaranteed_pay
      // allowance / monthly_ot_payroll 係由 fallback key 改為獨立 key，舊 key 持有人要補返。
      // guaranteed_pay 當初加 key 嗰陣冇 auto-grant，導致現有管理員全部未勾到；
      // 包薪係工時/出糧相關模組，跟 worktime 一齊授權。
      if (!a.permissions.includes('allowance') && a.permissions.includes('dashboard')) {
        a.permissions.push('allowance');
        changed = true;
      }
      if (!a.permissions.includes('monthly_ot_payroll') && a.permissions.includes('worktime')) {
        a.permissions.push('monthly_ot_payroll');
        changed = true;
      }
      if (!a.permissions.includes('guaranteed_pay') && a.permissions.includes('worktime')) {
        a.permissions.push('guaranteed_pay');
        changed = true;
      }
      if (changed) dirty = true;
    }
  }
  if (dirty) await saveJSON('admins.json', admins);
}

// Check if the logged-in admin has the given permission. Super admin always returns true.
async function adminHasPermission(adminId, permKey) {
  const admins = await loadJSON('admins.json', []);
  const me = admins.find(a => a.id === adminId);
  if (!me) return false;
  if (me.is_super) return true;
  return Array.isArray(me.permissions) && me.permissions.includes(permKey);
}

// Compute the effective permission list for an admin (super = all).
function effectivePermissions(admin) {
  if (!admin) return [];
  if (admin.is_super) return ALL_PERMISSION_KEYS.slice();
  return Array.isArray(admin.permissions) ? admin.permissions : [];
}

// Try to connect to Upstash Redis if env vars are set (works on Vercel, Railway, etc.)
if (process.env.UPSTASH_REDIS_REST_URL) {
  try {
    const { Redis } = require('@upstash/redis');
    redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
    console.log('[REDIS] Upstash configured. URL=' + process.env.UPSTASH_REDIS_REST_URL);
    // Real connectivity test (the line above only creates the client, not a connection)
    redis.ping().then(() => {
      redisPing = 'ok';
      console.log('[REDIS] PING OK - persisted session/score enabled');
    }).catch(e => {
      redisPing = 'failed';
      console.error('[REDIS] PING FAILED:', e.message);
    });
  } catch(e) {
    redisPing = 'failed';
    console.error('[REDIS] init failed:', e.message);
  }
  // 背景 re-ping 保持 redisPing 準確（每 5min，慳 Upstash command；badge 只係診斷用，慢啲更新冇問題）
  // 避免起動時個值永久過時（曾令 /api/health 報假 failed）
  setInterval(() => {
    redis.ping().then(() => { redisPing = 'ok'; })
      .catch(() => { redisPing = 'failed'; });
  }, 5 * 60 * 1000).unref?.();
} else {
  console.log('[REDIS] No UPSTASH_REDIS_REST_URL set - using local file mode');
}

const DATA_DIR = path.join(__dirname, 'data');
if (!isVercel && !fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// Sync versions for local dev
function loadJSONSync(file, defaultVal) {
  const fp = path.join(DATA_DIR, file);
  try {
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  } catch(e) {}
  return defaultVal ? JSON.parse(JSON.stringify(defaultVal)) : [];
}
function saveJSONSync(file, data) {
  fs.writeFileSync(path.join(DATA_DIR, file), JSON.stringify(data, null, 2), 'utf-8');
}

// ====== In-memory read cache (減少 Upstash command 用量) ======
// Free tier 每日只俾 10K commands；dashboard/自動刷新會重複讀同一 key，
// 加 15s TTL 快取 → 短時間內重複讀唔使打 Redis。寫入時同步更新快取，數據唔會舊。
const _jsonCache = new Map();
const JSON_CACHE_TTL = 15 * 1000;
function _cacheGet(file) {
  const c = _jsonCache.get(file);
  if (c && Date.now() - c.ts < JSON_CACHE_TTL) return c.data;
  if (c) _jsonCache.delete(file);
  return undefined;
}
function _cacheSet(file, data) { _jsonCache.set(file, { ts: Date.now(), data }); }

// Async dual-mode: Upstash Redis on cloud, JSON files locally
async function loadJSON(file, defaultVal) {
  if (redis) {
    const cached = _cacheGet(file);
    if (cached !== undefined) return cached;
    const data = await redis.get(file);
    let result;
    if (data !== null && data !== undefined) {
      result = typeof data === 'string' ? JSON.parse(data) : data;
    } else if (file === 'admins.json') {
      // ⚠️ admins.json 特別處理：絕對唔好用 bundled 舊檔成個 array 覆寫 Redis，
      // 否則一旦 Redis key 消失（eviction / DB reset / 新容器首次讀取），就會用舊嘅 5 個 admin
      // 連權限一齊拎走 user 嘅 custom 設定。key 唔喺先 seed 一個超管，其餘靠 Redis 累積。
      const seed = [{ id: 1, username: 'ST140', password_hash: bcrypt.hashSync('61583398', 10), display_name: 'Super Admin', is_super: 1, created_at: new Date().toISOString(), permissions: [] }];
      await redis.set(file, JSON.stringify(seed));
      result = seed;
    } else {
      const seedFile = path.join(__dirname, 'data', file);
      if (fs.existsSync(seedFile)) {
        const seedData = JSON.parse(fs.readFileSync(seedFile, 'utf-8'));
        await redis.set(file, JSON.stringify(seedData));
        result = seedData;
      } else if (defaultVal) {
        const seed = JSON.parse(JSON.stringify(defaultVal));
        await redis.set(file, JSON.stringify(seed));
        result = seed;
      } else {
        result = [];
      }
    }
    _cacheSet(file, result);
    return result;
  }
  // Local: use sync file operations
  const fp = path.join(DATA_DIR, file);
  try {
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  } catch(e) {}
  return defaultVal ? JSON.parse(JSON.stringify(defaultVal)) : [];
}

async function saveJSON(file, data) {
  if (redis) {
    await redis.set(file, JSON.stringify(data));
    _cacheSet(file, data);
    return;
  }
  saveJSONSync(file, data);
}

// Async question loading (dual-mode)
async function loadQuestions(type, topicId) {
  const key = `questions_topic_${topicId}_${type}`;
  if (redis) {
    const cached = _cacheGet(key);
    if (cached !== undefined) return cached;
    const data = await redis.get(key);
    let result;
    if (data !== null && data !== undefined) {
      result = typeof data === 'string' ? JSON.parse(data) : data;
    } else {
      const seedFile = path.join(__dirname, 'questions', `topic_${topicId}_${type}.json`);
      if (fs.existsSync(seedFile)) {
        const seedData = JSON.parse(fs.readFileSync(seedFile, 'utf-8'));
        await redis.set(key, JSON.stringify(seedData));
        result = seedData;
      } else {
        result = [];
      }
    }
    _cacheSet(key, result);
    return result;
  }
  const file = path.join(__dirname, 'questions', `topic_${topicId}_${type}.json`);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

async function saveQuestions(type, topicId, data) {
  const key = `questions_topic_${topicId}_${type}`;
  if (redis) {
    await redis.set(key, JSON.stringify(data));
    _cacheSet(key, data);
    return;
  }
  const file = path.join(__dirname, 'questions', `topic_${topicId}_${type}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

// Initialize data locally only (Vercel seeds on first request via loadJSON)
if (!isVercel) {
  if (!fs.existsSync(path.join(DATA_DIR, 'admins.json'))) {
    const hash = bcrypt.hashSync('61583398', 10);
    saveJSONSync('admins.json', [{ id: 1, username: 'ST140', password_hash: hash, display_name: 'Super Admin', is_super: 1, created_at: new Date().toISOString() }]);
  }
  if (!fs.existsSync(path.join(DATA_DIR, 'topics.json'))) {
    saveJSONSync('topics.json', [
      { id: 1, name: 'IPM 綜合害蟲管理', name_en: 'IPM Integrated Pest Management', order_num: 1 },
      { id: 2, name: 'BIOKILL', name_en: 'BioKill Products & Methods', order_num: 2 },
      { id: 3, name: '白蟻治理', name_en: 'Termite Treatment', order_num: 3 },
      { id: 4, name: '職業安全', name_en: 'Occupational Safety', order_num: 4 },
      { id: 5, name: '技術員手冊', name_en: 'Technician Manual', order_num: 5 },
      { id: 6, name: '害蟲、蒼蠅及鼠患', name_en: 'Insect Pests, Flies & Rodent Control', order_num: 6 }
    ]);
  }
  for (const f of ['employees.json', 'sessions.json', 'exam_results.json', 'essay_answers.json', 'exam_config.json']) {
    if (!fs.existsSync(path.join(DATA_DIR, f))) saveJSONSync(f, []);
  }
  if (!fs.existsSync(path.join(DATA_DIR, 'job_levels.json'))) saveJSONSync('job_levels.json', BUILTIN_JOB_LEVELS.slice());
  console.log('JSON database initialized in: ' + DATA_DIR);
}

// Middleware
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// 所有 /api 響應禁止快取，否則前端（員工/管理員）會睇到舊資料，要 logout/login 先更新
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});

// Helper: get current LOCAL time string (GMT+8 Hong Kong)
function nowStr() {
  const d = new Date(Date.now() + 8 * 3600000);
  return d.toISOString().replace('T', ' ').substring(0, 19);
}

// Helper: get expiry time (current local + ttl). Defaults to employee TTL.
// ⚠️ 必須同 nowStr() 一樣用 HKT 字串：authRequired 係用「expires_at > nowStr()」字典序比較。
// 舊版呢度用 UTC 字串，令 24h TTL 實際得 16h（管理員 30 日得 29 日 16h）→ 長時間開頁／考試被無故踢走。
function expiresAtStr(ttl = SESSION_TTL_MS) {
  const d = new Date(Date.now() + 8 * 3600000 + ttl);
  return d.toISOString().replace('T', ' ').substring(0, 19);
}

// Helper: normalize a stored timestamp to HK time string for display.
// 舊記錄可能係 UTC ISO（含 T），新記錄已係 nowStr() 嘅 HKT 字串——兩種都處理到。
function toHKTStr(s) {
  if (!s) return '';
  const str = String(s);
  if (str.includes('T')) {
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      return new Date(d.getTime() + 8 * 3600000).toISOString().replace('T', ' ').substring(0, 19);
    }
  }
  return str.replace('T', ' ').substring(0, 19);
}

// Auth middleware
// 注意：員工用 cookie `session_id`、管理員用 `admin_session_id`（分開，避免同一 browser 開兩個 app 互揜 session）
function authRequired(userType) {
  return async (req, res, next) => {
    const cookieName = userType === 'admin' ? 'admin_session_id' : 'session_id';
    const sessionId = req.cookies[cookieName];
    if (!sessionId) return res.status(401).json({ error: 'Not authenticated' });

    let sessions;
    try {
      sessions = await loadJSON('sessions.json', []);
    } catch (e) {
      // 會話儲存層（Upstash）暫時讀取失敗：返 503 請重試，唔好當過期亂踢人
      return res.status(503).json({ error: '伺服器暫時無法讀取會話，請稍後重試' });
    }
    const session = sessions.find(s => s.id === sessionId && s.user_type === userType && s.expires_at > nowStr());
    if (!session) return res.status(401).json({ error: 'Session expired or invalid' });

    req.session = session;
    next();
  };
}

// Permission gate: use after authRequired('admin'). 403 if missing.
function requirePermission(permKey) {
  return async (req, res, next) => {
    try {
      const admins = await loadJSON('admins.json', []);
      const me = admins.find(a => a.id === req.session.user_id);
      if (!me) return res.status(401).json({ success: false, error: 'Session invalid' });
      if (me.is_super) return next();
      const perms = Array.isArray(me.permissions) ? me.permissions : [];
      if (!perms.includes(permKey)) return res.status(403).json({ success: false, error: '權限不足: ' + (ADMIN_PERMISSIONS[permKey] || permKey) });
      next();
    } catch (e) {
      res.status(500).json({ success: false, error: '權限檢查失敗' });
    }
  };
}

// ===== AUTH ROUTES =====

app.post('/api/auth/employee-login', async (req, res) => {
  const { empNumber, password } = req.body;
  if (!empNumber || !password) return res.json({ success: false, error: '請輸入員工編號及密碼' });

  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.emp_number === empNumber);
  if (!emp) return res.json({ success: false, error: '員工編號不存在' });
  if (emp.active === 0) return res.json({ success: false, error: '帳號已停用，請聯絡管理員' });
  if (!bcrypt.compareSync(password, emp.password_hash))
    return res.json({ success: false, error: '密碼不正確' });

  const sessionId = uuidv4();
  const sessions = await loadJSON('sessions.json', []);
  sessions.push({
    id: sessionId, user_type: 'employee', user_id: emp.id,
    username: emp.emp_number, created_at: nowStr(),
    expires_at: expiresAtStr()
  });
  await saveJSON('sessions.json', sessions);

  res.cookie('session_id', sessionId, { maxAge: SESSION_TTL_MS, httpOnly: true });
  res.json({
    success: true,
    employee: { id: emp.id, empNumber: emp.emp_number, name: emp.name, level: emp.level, group: emp.group_name }
  });
});

app.post('/api/auth/admin-login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.json({ success: false, error: '請輸入用戶名及密碼' });

  const admins = await loadJSON('admins.json', []);
  const admin = admins.find(a => a.username === username);
  if (!admin) return res.json({ success: false, error: '用戶名不存在' });
  if (!bcrypt.compareSync(password, admin.password_hash))
    return res.json({ success: false, error: '密碼不正確' });

  const sessionId = uuidv4();
  const sessions = await loadJSON('sessions.json', []);
  sessions.push({
    id: sessionId, user_type: 'admin', user_id: admin.id,
    username: admin.username, created_at: nowStr(),
    expires_at: expiresAtStr(ADMIN_SESSION_TTL_MS)
  });
  await saveJSON('sessions.json', sessions);

  res.cookie('admin_session_id', sessionId, { maxAge: ADMIN_SESSION_TTL_MS, httpOnly: true });
  res.json({
    success: true,
    admin: {
      id: admin.id,
      username: admin.username,
      displayName: admin.display_name,
      isSuper: admin.is_super,
      email: admin.email || '',
      permissions: effectivePermissions(admin)
    }
  });
});

app.post('/api/auth/change-password', authRequired('employee'), async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const employees = await loadJSON('employees.json', []);
  const idx = employees.findIndex(e => e.id === req.session.user_id);
  const emp = employees[idx];
  if (!emp || !bcrypt.compareSync(currentPassword, emp.password_hash))
    return res.json({ success: false, error: '當前密碼不正確' });
  if (newPassword.length < 4)
    return res.json({ success: false, error: '新密碼至少4位' });

  emp.password_hash = bcrypt.hashSync(newPassword, 10);
  await saveJSON('employees.json', employees);
  res.json({ success: true });
});

app.post('/api/auth/admin-change-password', authRequired('admin'), async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const admins = await loadJSON('admins.json', []);
  const idx = admins.findIndex(a => a.id === req.session.user_id);
  const admin = admins[idx];
  if (!admin || !bcrypt.compareSync(currentPassword, admin.password_hash))
    return res.json({ success: false, error: '當前密碼不正確' });

  admin.password_hash = bcrypt.hashSync(newPassword, 10);
  await saveJSON('admins.json', admins);
  res.json({ success: true });
});

app.post('/api/auth/logout', async (req, res) => {
  // ⚠️ 以前一律清兩個 cookie + 只刪「session_id 優先」嗰個 session，
  // 同一 browser 開住員工考試頁再喺後台登出 → 員工 cookie 被清、考試交卷 401。
  // 而家按前端傳嘅 scope 只登出嗰邊；無 scope（舊版快取頁面）先維持清兩個。
  const scope = req.body && req.body.scope;
  const pairs = [];
  if (scope !== 'admin') pairs.push(['session_id', req.cookies.session_id]);
  if (scope !== 'employee') pairs.push(['admin_session_id', req.cookies.admin_session_id]);
  const ids = pairs.map(p => p[1]).filter(Boolean);
  if (ids.length) {
    try {
      let sessions = await loadJSON('sessions.json', []);
      sessions = sessions.filter(s => !ids.includes(s.id));
      await saveJSON('sessions.json', sessions);
    } catch (e) {}
  }
  pairs.forEach(([name]) => res.clearCookie(name));
  res.json({ success: true });
});

app.get('/api/auth/check', async (req, res) => {
  const sessionId = req.cookies.session_id || req.cookies.admin_session_id;
  if (!sessionId) return res.json({ authenticated: false });

  let session;
  try {
    const sessions = await loadJSON('sessions.json', []);
    session = sessions.find(s => s.id === sessionId && s.expires_at > nowStr());
    if (!session) return res.json({ authenticated: false });
  } catch (e) {
    return res.json({ authenticated: false });
  }

  let userInfo = {};
  if (session.user_type === 'employee') {
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === session.user_id);
    if (emp) userInfo = { id: emp.id, empNumber: emp.emp_number, name: emp.name, level: emp.level, group: emp.group_name };
  } else {
    const admins = await loadJSON('admins.json', []);
    const adm = admins.find(a => a.id === session.user_id);
    if (adm) userInfo = { id: adm.id, username: adm.username, displayName: adm.display_name, isSuper: adm.is_super, permissions: effectivePermissions(adm) };
  }

  res.json({ authenticated: true, userType: session.user_type, user: userInfo });
});

// Health check: shows whether Upstash Redis is actually connected (ping verified)
app.get('/api/health', (req, res) => {
  res.json({
    redis: redisPing,
    mode: redis ? 'upstash' : 'file',
    url: redis ? process.env.UPSTASH_REDIS_REST_URL : null
  });
});

// Heartbeat: keep the session alive while the exam/tab is open.
// Works for both employee and admin sessions, extends expiry and cookie.
app.post('/api/auth/heartbeat', async (req, res) => {
  // 同一 browser 可能同時有員工 + 管理員 cookie；兩個都續命，唔好只揀第一個。
  const ids = [req.cookies.session_id, req.cookies.admin_session_id].filter(Boolean);
  if (!ids.length) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const sessions = await loadJSON('sessions.json', []);
    let newExpiry = null, refreshed = 0;
    for (const id of ids) {
      const s = sessions.find(x => x.id === id && x.expires_at > nowStr());
      if (!s) continue;
      const ttl = s.user_type === 'admin' ? ADMIN_SESSION_TTL_MS : SESSION_TTL_MS;
      newExpiry = expiresAtStr(ttl);
      s.expires_at = newExpiry;
      const cookieName = s.user_type === 'admin' ? 'admin_session_id' : 'session_id';
      res.cookie(cookieName, id, { maxAge: ttl, httpOnly: true });
      refreshed++;
    }
    if (!refreshed) return res.status(401).json({ error: 'Session expired or invalid' });
    await saveJSON('sessions.json', sessions);
    res.json({ success: true, expiresAt: newExpiry });
  } catch (e) {
    res.status(503).json({ success: false, error: '伺服器暫時無法讀取會話，請稍後重試' });
  }
});

// ===== LOGIN ANNOUNCEMENT =====
// 員工/管理員登入時彈出的特別訊息；admin 可隨時更新，version 用 timestamp 決定前端是否重彈
const ANN_KEY = 'login_announcement';
async function loadAnnouncement() {
  const a = await loadJSON(ANN_KEY, null);
  if (!a || !a.text) return { text: '', version: 0 };
  return { text: String(a.text || ''), version: a.version || 0 };
}
app.get('/api/announcement', async (req, res) => {
  try { res.json(await loadAnnouncement()); }
  catch (e) { res.status(500).json({ error: 'load announcement failed' }); }
});
app.post('/api/admin/announcement', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  try {
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    const data = { text, version: text ? Date.now() : 0 };
    await saveJSON(ANN_KEY, data);
    res.json({ success: true, announcement: data });
  } catch (e) {
    res.status(500).json({ success: false, error: 'save announcement failed' });
  }
});

// ===== EMPLOYEE EXAM ROUTES =====

// Deterministically select the MC and essay questions for an employee's exam.
// CRITICAL: this is used by BOTH /api/exam/questions (what the user sees) and
// /api/exam/submit (how answers are graded), so the question order MUST be
// identical. Any difference here causes the user to be graded on a different
// question than the one they answered.
function selectExamQuestions(mcQuestions, essayQs, emp, tid, monthVal, mcCount, essayCount) {
  // MC: deduplicate by first line of question text, then a deterministic
  // Fisher-Yates shuffle, then take the first mcCount questions.
  const seen = new Set();
  const uniqueMC = [];
  for (const q of mcQuestions) {
    if (!q || !q.question) continue;
    const key = q.question.split('\n')[0].trim();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueMC.push(q);
  }

  const seedNum = tid * 10000 + emp.id * 100 + monthVal;
  for (let i = uniqueMC.length - 1; i > 0; i--) {
    const j = (seedNum + i * 7 + 13) % (i + 1);
    [uniqueMC[i], uniqueMC[j]] = [uniqueMC[j], uniqueMC[i]];
  }
  const selectedMC = uniqueMC.slice(0, mcCount);

  let selectedEssay = [];
  if (essayCount > 0 && essayQs && essayQs.length > 0) {
    const shuffledEssay = [...essayQs];
    for (let i = shuffledEssay.length - 1; i > 0; i--) {
      const j = (seedNum + i * 3 + 7) % (i + 1);
      [shuffledEssay[i], shuffledEssay[j]] = [shuffledEssay[j], shuffledEssay[i]];
    }
    selectedEssay = shuffledEssay.slice(0, essayCount);
  }

  return { selectedMC, selectedEssay };
}

// 考試合格邏輯：按職級 key 對應考試準則（或不用考試）
// 對應表（2026-09-16 改名後）：
//   初級標準：見習技術員(P.junior)、初級技術員(junior) → 20 MC，最多錯 4
//   高級標準：見習高級技術員(P.senior)、高級技術員(senior)、見習技術員副主管(PD.supervisor)、技術員副主管(D.supervisor) → 20 MC，最多錯 2
//   不用考試：見習技術員主管(P.supervisor)、技術員主管(supervisor)、管理層(AAM/DGM/GM/OPM)
function getExamCriteria(level) {
  // 初級標準：16 題合格
  if (level === 'junior' || level === 'P.junior')
    return { mcCount: 20, maxWrong: 4, hasEssay: false, essayCount: 0, exempt: false, criteriaLabel: '初級技術員' };
  // 高級標準：18 題合格
  if (level === 'senior' || level === 'D.supervisor' || level === 'P.senior' || level === 'PD.supervisor')
    return { mcCount: 20, maxWrong: 2, hasEssay: false, essayCount: 0, exempt: false, criteriaLabel: '高級技術員' };
  // 見習技術員主管 + 技術員主管 + 管理層：免考
  if (level === 'P.supervisor' || level === 'supervisor' ||
      level === 'AAM' || level === 'DGM' || level === 'GM' || level === 'OPM')
    return { mcCount: 0, maxWrong: 0, hasEssay: false, essayCount: 0, exempt: true, criteriaLabel: '不用考試' };
  // —— 過渡 alias：deploy ↔ 搬數據 空窗內，舊 key 仍生效，行為不變（搬完 + 刪舊 key 後無害）——
  if (level === 'e' || level === 'f' || level === 'h' || level === 'd')
    return { mcCount: 20, maxWrong: 2, hasEssay: false, essayCount: 0, exempt: false, criteriaLabel: '高級技術員' };
  if (level === 'a' || level === 'b' || level === 'c' || level === 'g' || level === 'i')
    return { mcCount: 0, maxWrong: 0, hasEssay: false, essayCount: 0, exempt: true, criteriaLabel: '不用考試' };
  // default：未知職級當初級處理（與舊 default 一致）
  return { mcCount: 20, maxWrong: 4, hasEssay: false, essayCount: 0, exempt: false, criteriaLabel: '初級技術員' };
}

app.get('/api/exam/current', authRequired('employee'), async (req, res) => {
  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.id === req.session.user_id);
  if (!emp) return res.json({ available: false, error: 'Employee not found' });

  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();

  const configs = await loadJSON('exam_config.json', []);
  const config = configs.find(c =>
    c.month === currentMonth && c.year === currentYear &&
    c.is_active === 1 &&
    c.start_date <= nowStr() && c.end_date >= nowStr()
  );

  if (!config) return res.json({ available: false, reason: '當月沒有開放的考試' });

  // Check if employee's group is allowed for this exam config
  // Backward compatible: if config has no 'groups' field, all groups are allowed
  if (config.groups) {
    const allowedGroups = config.groups.split(',').map(g => g.trim());
    const empGroup = emp.group_name || 'A';
    if (!allowedGroups.includes(empGroup)) {
      return res.json({ available: false, reason: `此考試批次為 ${config.groups} 組，您所在的是 ${empGroup} 組` });
    }
  }

  const results = await loadJSON('exam_results.json', []);
  const existingResult = results.find(r =>
    r.employee_id === emp.id && r.topic_id === config.topic_id && r.month === currentMonth && r.year === currentYear
  );

  const criteria = getExamCriteria(emp.level);
  if (criteria.exempt) {
    return res.json({ available: false, reason: '此職級不用考試', exempt: true });
  }
  const { mcCount, maxWrong, hasEssay, essayCount } = criteria;

  const topics = await loadJSON('topics.json', []);
  const topic = topics.find(t => t.id === config.topic_id);

  res.json({
    available: !existingResult,
    alreadyTaken: !!existingResult,
    existingResult: existingResult || null,
    config: {
      topicId: config.topic_id,
      topicName: topic?.name || `Topic ${config.topic_id}`,
      topicNameEn: topic?.name_en || '',
      startDate: config.start_date,
      endDate: config.end_date,
      month: config.month,
      year: config.year
    },
    employeeLevel: emp.level,
    mcCount, maxWrong, hasEssay, essayCount,
    passingScore: Math.round(((mcCount - maxWrong) / mcCount) * 100)
  });
});

app.get('/api/exam/questions/:topicId', authRequired('employee'), async (req, res) => {
  const { topicId } = req.params;
  const tid = parseInt(topicId);
  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.id === req.session.user_id);
  if (!emp) return res.json({ error: 'Employee not found' });

  const mcQuestions = await loadQuestions('mc', tid);
  if (!mcQuestions || mcQuestions.length === 0) return res.json({ error: '題庫尚未準備好' });

  const criteria = getExamCriteria(emp.level);
  if (criteria.exempt) return res.json({ error: '此職級不用考試', exempt: true });
  const mcCount = criteria.mcCount, essayCount = criteria.essayCount;

  const group = emp.group_name || 'A';
  const now = new Date();
  const monthVal = now.getMonth() + 1;
  const essayQs = essayCount > 0 ? await loadQuestions('essay', tid) : [];
  const { selectedMC, selectedEssay } = selectExamQuestions(mcQuestions, essayQs, emp, tid, monthVal, mcCount, essayCount);

  if (selectedMC.length < mcCount) {
    console.warn(`[exam] Only ${selectedMC.length} unique MC questions for topic ${tid} (need ${mcCount})`);
  }

  res.json({
    mc: selectedMC.map((q, i) => ({ id: `mc_${i}`, question: q.question, options: q.options, type: 'mc' })),
    essay: selectedEssay.map((q, i) => ({ id: `essay_${i}`, question: q.question, maxScore: q.maxScore || 5, type: 'essay' })),
    totalMC: mcCount, totalEssay: essayCount,
    timeLimit: essayCount > 0 ? 45 : 30,
    level: emp.level, group: group
  });
});

app.post('/api/exam/submit', authRequired('employee'), async (req, res) => {
  const { topicId, mcAnswers, essayAnswers, timeUsed } = req.body;
  const tid = parseInt(topicId);
  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.id === req.session.user_id);
  if (!emp) return res.json({ success: false, error: 'Employee not found' });

  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();

  const results = await loadJSON('exam_results.json', []);
  const existing = results.find(r =>
    r.employee_id === emp.id && r.topic_id === tid && r.month === currentMonth && r.year === currentYear
  );
  if (existing) return res.json({ success: false, error: '已提交過此考試' });

  const mcQuestions = await loadQuestions('mc', tid);
  if (!mcQuestions || mcQuestions.length === 0) return res.json({ success: false, error: '題庫不存在' });

  const criteria = getExamCriteria(emp.level);
  if (criteria.exempt) return res.json({ success: false, error: '此職級不用考試' });
  const { mcCount, maxWrong, hasEssay } = criteria;

  const group = emp.group_name || 'A';

  const essayQs = hasEssay ? await loadQuestions('essay', tid) : [];
  // Use the SAME selection as /api/exam/questions so the question the user
  // answered (mc_i / essay_i) is graded against the identical question.
  const { selectedMC, selectedEssay } = selectExamQuestions(mcQuestions, essayQs, emp, tid, currentMonth, mcCount, hasEssay ? 3 : 0);

  let mcCorrect = 0;
  const questionDetails = [];
  for (let i = 0; i < mcCount; i++) {
    const userAns = mcAnswers ? mcAnswers[`mc_${i}`] : null;
    const isCorrect = userAns === selectedMC[i].correct;
    if (isCorrect) mcCorrect++;
    
    questionDetails.push({
      questionNumber: i + 1,
      questionText: selectedMC[i].question,
      options: selectedMC[i].options,
      userAnswer: userAns,
      correctAnswer: selectedMC[i].correct,
      isCorrect: isCorrect
    });
  }
  const mcWrong = mcCount - mcCorrect;
  const mcPassed = mcWrong <= maxWrong;
  const mcScorePercent = Math.round((mcCorrect / mcCount) * 100);

  const resultId = results.length > 0 ? Math.max(...results.map(r => r.id)) + 1 : 1;
  const newResult = {
    id: resultId,
    employee_id: emp.id,
    topic_id: tid,
    group_name: group,
    mc_score: mcScorePercent,
    mc_total: mcCount,
    mc_correct: mcCorrect,
    essay_score: 0,
    essay_total: hasEssay ? 15 : 0,
    total_score: mcScorePercent,
    passed: hasEssay ? 0 : (mcPassed ? 1 : 0),
    time_used: timeUsed || 0,
    submitted_at: nowStr(),
    essay_graded: hasEssay ? 0 : 1,
    graded_by: null,
    graded_at: null,
    month: currentMonth,
    year: currentYear
  };
  results.push(newResult);
  await saveJSON('exam_results.json', results);

  // 逐題作答詳情存獨立 key（exam_detail_<resultId>.json），唔塞入 exam_results
  // 免得每條記錄多 1.5KB、拖慢 dashboard / 成績列表同 CSV。
  // 失敗只 log，絕不影響交卷（成績已經寫入）。
  try {
    await saveJSON(`exam_detail_${resultId}.json`, {
      result_id: resultId,
      employee_id: emp.id,
      topic_id: tid,
      month: currentMonth,
      year: currentYear,
      saved_at: nowStr(),
      details: questionDetails
    });
  } catch (e) {
    console.error('[exam-detail] 儲存逐題詳情失敗 result', resultId, e.message);
  }

  if (hasEssay && essayAnswers) {
    const allEssays = await loadJSON('essay_answers.json', []);

    // selectedEssay comes from the shared selectExamQuestions() helper, so it
    // matches exactly what the employee saw during the exam.
    for (let i = 0; i < selectedEssay.length; i++) {
      allEssays.push({
        id: allEssays.length > 0 ? Math.max(...allEssays.map(e => e.id)) + 1 : 1,
        result_id: resultId,
        question_id: `essay_${i}`,
        question_text: selectedEssay[i].question,
        answer_text: essayAnswers[`essay_${i}`] || '',
        score: 0,
        max_score: selectedEssay[i].maxScore || 5,
        graded_by: null,
        graded_at: null
      });
    }
    await saveJSON('essay_answers.json', allEssays);
  }

  // 自動 mark 津貼（非作文級別，交卷即知合格）：load 現有 store → apply 事件 → save
  if (!hasEssay) {
    const examYM = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;
    await applyAllowanceEvent(emp.emp_number, tid, examYM, mcPassed, 'exam-submit', emp.emp_number);
  }

  res.json({
    success: true,
    result: { mcCorrect, mcTotal: mcCount, mcWrong, mcScore: mcScorePercent, mcPassed, hasEssay, totalPassed: hasEssay ? false : mcPassed, maxWrong, questionDetails }
  });
});

app.get('/api/exam/my-results', authRequired('employee'), async (req, res) => {
  const results = await loadJSON('exam_results.json', []);
  const employees = await loadJSON('employees.json', []);
  const topics = await loadJSON('topics.json', []);

  const myResults = results.filter(r => r.employee_id === req.session.user_id)
    .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at))
    .map(r => {
      const t = topics.find(tp => tp.id === r.topic_id);
      const e = employees.find(em => em.id === r.employee_id);
      return { ...r, topic_name: t?.name || '', topic_name_en: t?.name_en || '', emp_name: e?.name || '', emp_number: e?.emp_number || '' };
    });

  res.json({ success: true, results: myResults });
});

// ===== ADMIN ROUTES =====

app.get('/api/admin/dashboard', authRequired('admin'), requirePermission('dashboard'), async (req, res) => {
  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();

  const employees = await loadJSON('employees.json', []);
  const configs = await loadJSON('exam_config.json', []);
  const results = await loadJSON('exam_results.json', []);
  const topics = await loadJSON('topics.json', []);

  const currentConfig = configs.find(c => c.month === currentMonth && c.year === currentYear);
  if (currentConfig) {
    const t = topics.find(tp => tp.id === currentConfig.topic_id);
    currentConfig.topic_name = t?.name || '';
    currentConfig.topic_name_en = t?.name_en || '';
  }

  const monthResults = results
    .filter(r => r.month === currentMonth && r.year === currentYear)
    .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at));

  const passedCount = monthResults.filter(r => r.passed === 1).length;
  const totalTaken = monthResults.length;
  const passRate = totalTaken > 0 ? Math.round(passedCount / totalTaken * 100) : 0;
  const pendingEssays = monthResults.filter(r => r.essay_graded === 0).length;

  const levelStats = {};
  for (const level of ['junior', 'senior']) {
    const label = level === 'junior' ? '初級技術員' : '高級技術員';
    const lr = monthResults.filter(r => {
      const e = employees.find(em => em.id === r.employee_id);
      return e && getExamCriteria(e.level).criteriaLabel === label;
    });
    const lp = lr.filter(r => r.passed === 1).length;
    levelStats[level] = {
      total: lr.length, passed: lp,
      rate: lr.length > 0 ? Math.round(lp / lr.length * 100) : 0,
      avgScore: lr.length > 0 ? Math.round(lr.reduce((s, r) => s + r.mc_score, 0) / lr.length) : 0
    };
  }

  const recentResults = monthResults.slice(0, 20).map(r => {
    const e = employees.find(em => em.id === r.employee_id);
    const t = topics.find(tp => tp.id === r.topic_id);
    return { ...r, emp_name: e?.name || '', emp_number: e?.emp_number || '', level: e?.level || '', group_name: e?.group_name || '', topic_name: t?.name || '' };
  });

  res.json({
    totalEmployees: employees.length,
    currentConfig,
    totalTaken, passedCount, passRate, pendingEssays,
    levelStats, recentResults
  });
});

// ===== JOB LEVELS (職級管理) ROUTES =====
app.get('/api/admin/job-levels', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const list = await getJobLevels();
  res.json({ success: true, jobLevels: list });
});

// Add a new job level. Only super admin can create new levels — this affects
// the employee dropdown and the exam logic, so it must be tightly controlled.
app.post('/api/admin/job-levels', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const admins = await loadJSON('admins.json', []);
  const me = admins.find(a => a.id === req.session.user_id);
  if (!me || !me.is_super) return res.status(403).json({ success: false, error: '只有超級管理員可新增職級' });

  const { key, label, description, order } = req.body || {};
  if (!key || !label) return res.json({ success: false, error: 'key 及 label 必填' });
  // Restrict key to letters / digits / underscore / dot so it is safe in URLs and storage.
  // 容許大寫開頭（2026-09-16：職級 short code 用 AAM/DGM/GM/OPM/D.supervisor 等大寫 + 句點）。
  if (!/^[A-Za-z][A-Za-z0-9_.]{0,29}$/.test(key)) return res.json({ success: false, error: 'key 必須係英文字母開頭，只可包含字母、數字、底線、句點' });

  const list = await getJobLevels();
  if (list.find(l => l.key === key)) return res.json({ success: false, error: '此 key 已存在' });
  list.push({
    key, label, description: description || '',
    is_builtin: false,
    order: Number.isFinite(Number(order)) ? Number(order) : (list.length + 1)
  });
  await saveJSON(JOB_LEVEL_FILE, list);
  res.json({ success: true });
});

// Update an existing job level's label / description / order. The key is immutable
// because changing it would break employees that already reference it.
app.put('/api/admin/job-levels/:key', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const admins = await loadJSON('admins.json', []);
  const me = admins.find(a => a.id === req.session.user_id);
  if (!me || !me.is_super) return res.status(403).json({ success: false, error: '只有超級管理員可修改職級' });

  const targetKey = req.params.key;
  const { label, description, order } = req.body || {};
  const list = await getJobLevels();
  const idx = list.findIndex(l => l.key === targetKey);
  if (idx < 0) return res.json({ success: false, error: '職級不存在' });
  if (label !== undefined) list[idx].label = String(label).trim();
  if (description !== undefined) list[idx].description = String(description);
  if (order !== undefined && Number.isFinite(Number(order))) list[idx].order = Number(order);
  await saveJSON(JOB_LEVEL_FILE, list);
  res.json({ success: true });
});

// Delete a job level. Blocked if any employee still references it — that prevents
// orphaned levels and silently broken exam logic.
app.delete('/api/admin/job-levels/:key', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const admins = await loadJSON('admins.json', []);
  const me = admins.find(a => a.id === req.session.user_id);
  if (!me || !me.is_super) return res.status(403).json({ success: false, error: '只有超級管理員可刪除職級' });

  const targetKey = req.params.key;
  const list = await getJobLevels();
  const idx = list.findIndex(l => l.key === targetKey);
  if (idx < 0) return res.json({ success: false, error: '職級不存在' });

  const employees = await loadJSON('employees.json', []);
  const inUse = employees.filter(e => e.level === targetKey).length;
  if (inUse > 0) {
    return res.json({ success: false, error: `仍有 ${inUse} 名員工使用此職級，請先改員工職級先刪除` });
  }
  list.splice(idx, 1);
  await saveJSON(JOB_LEVEL_FILE, list);
  res.json({ success: true });
});

app.get('/api/admin/employees', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const employees = await loadJSON('employees.json', []);
  const jobLevels = await getJobLevels();
  employees.sort((a, b) => a.emp_number.localeCompare(b.emp_number));
  const enriched = employees.map(e => ({ ...e, level_label: levelLabelFromList(jobLevels, e.level) }));
  res.json({ success: true, employees: enriched, jobLevels });
});

app.post('/api/admin/employees', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const { empNumber, name, level, group, password } = req.body;
  if (!empNumber || !name) return res.json({ success: false, error: '員工編號及姓名必填' });

  const employees = await loadJSON('employees.json', []);
  if (employees.find(e => e.emp_number === empNumber)) return res.json({ success: false, error: '員工編號已存在' });

  // Validate that the requested level exists in the configured list (defaults to 'junior').
  const finalLevel = level || 'junior';
  const jobLevels = await getJobLevels();
  if (!jobLevels.find(l => l.key === finalLevel)) return res.json({ success: false, error: '職級無效: ' + finalLevel });

  const nextId = employees.length > 0 ? Math.max(...employees.map(e => e.id)) + 1 : 1;
  employees.push({
    id: nextId,
    emp_number: empNumber,
    name: name,
    password_hash: bcrypt.hashSync(password || '0000', 10),
    level: finalLevel,
    group_name: group || null,
    active: 1, // 1=啟用(預設) / 0=停用(soft delete，保留記錄)
    created_at: nowStr()
  });
  await saveJSON('employees.json', employees);
  res.json({ success: true });
});

app.put('/api/admin/employees/:id', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const { empNumber, name, level, group, password } = req.body;
  const eid = parseInt(req.params.id);
  const employees = await loadJSON('employees.json', []);
  const idx = employees.findIndex(e => e.id === eid);
  if (idx < 0) return res.json({ success: false, error: '員工不存在' });

  const emp = employees[idx];
  if (password) emp.password_hash = bcrypt.hashSync(password, 10);
  if (empNumber !== undefined) emp.emp_number = empNumber;
  if (name !== undefined) emp.name = name;
  if (level !== undefined) {
    const jobLevels = await getJobLevels();
    if (!jobLevels.find(l => l.key === level)) return res.json({ success: false, error: '職級無效: ' + level });
    emp.level = level;
  }
  if (group !== undefined) emp.group_name = group;

  await saveJSON('employees.json', employees);
  res.json({ success: true });
});

// Soft delete / re-activate an employee. Keeps the record (so worktime & other
// history that reference employee_id stay resolvable) but flips `active`:
//   0 = 停用（封鎖登入 + 喺員工開單/工時下拉隱藏）
//   1 = 啟用
// 呢個係解僱/離職嘅正確做法 —— 千祈唔好用 DELETE（會拎走記錄，令工時變無名）。
app.post('/api/admin/employees/:id/terminate', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const eid = parseInt(req.params.id);
  const employees = await loadJSON('employees.json', []);
  const idx = employees.findIndex(e => e.id === eid);
  if (idx < 0) return res.json({ success: false, error: '員工不存在' });
  const active = req.body && req.body.active === 1 ? 1 : 0;
  employees[idx].active = active;
  await saveJSON('employees.json', employees);
  res.json({ success: true, active, employee: { id: employees[idx].id, emp_number: employees[idx].emp_number, name: employees[idx].name } });
});

// 員工唔可以硬刪除 —— 改為直接拒絕，強制用「停用」(terminate)，避免工時/佣金/考試記錄斷 link 產生 orphan（2026-10-29）
app.delete('/api/admin/employees/:id', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  return res.status(400).json({ success: false, error: '員工唔可以硬刪除，請用「停用」(terminate) 取代。' });
});

app.post('/api/admin/reset-password/:id', authRequired('admin'), requirePermission('employees'), async (req, res) => {
  const { newPassword } = req.body;
  const eid = parseInt(req.params.id);
  const employees = await loadJSON('employees.json', []);
  const idx = employees.findIndex(e => e.id === eid);
  if (idx >= 0) {
    employees[idx].password_hash = bcrypt.hashSync(newPassword || '0000', 10);
    await saveJSON('employees.json', employees);
  }
  res.json({ success: true });
});

app.get('/api/admin/admins', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  const admins = await loadJSON('admins.json', []);
  const list = admins.map(a => ({
    id: a.id, username: a.username, display_name: a.display_name,
    is_super: a.is_super, created_at: a.created_at,
    email: a.email || '',
    permissions: effectivePermissions(a)
  }));
  res.json({ success: true, admins: list, allPermissions: ADMIN_PERMISSIONS });
});

app.post('/api/admin/admins', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  const { username, password, displayName, permissions } = req.body;
  if (!username || !password) return res.json({ success: false, error: '用戶名及密碼必填' });

  const admins = await loadJSON('admins.json', []);
  if (admins.find(a => a.username === username)) return res.json({ success: false, error: '用戶名已存在' });

  const nextId = admins.length > 0 ? Math.max(...admins.map(a => a.id)) + 1 : 1;
  // Filter out admin_mgmt — only super admin manages permissions by default.
  const grantedPerms = Array.isArray(permissions)
    ? permissions.filter(p => ALL_PERMISSION_KEYS.includes(p) && p !== 'admin_mgmt')
    : [];
  admins.push({
    id: nextId, username, password_hash: bcrypt.hashSync(password, 10),
    display_name: displayName || username, is_super: 0,
    permissions: grantedPerms,
    created_at: nowStr()
  });
  await saveJSON('admins.json', admins);
  res.json({ success: true, id: nextId, admin: { id: nextId, username, displayName: displayName || username, is_super: 0, permissions: grantedPerms } });
});

app.delete('/api/admin/admins/:id', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  const aid = parseInt(req.params.id);
  const admins = await loadJSON('admins.json', []);
  const admin = admins.find(a => a.id === aid);
  if (admin && admin.is_super) return res.json({ success: false, error: '不能刪除超級管理員' });

  await saveJSON('admins.json', admins.filter(a => a.id !== aid));
  res.json({ success: true });
});

app.put('/api/admin/admins/:id/permissions', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  try {
    const aid = parseInt(req.params.id);
    const { permissions } = req.body || {};
    if (!Array.isArray(permissions)) return res.json({ success: false, error: 'permissions 必須為陣列' });
    const admins = await loadJSON('admins.json', []);
    const idx = admins.findIndex(a => a.id === aid);
    if (idx < 0) return res.json({ success: false, error: '管理員不存在' });
    if (admins[idx].is_super) return res.json({ success: false, error: '超級管理員權限不可修改' });
    admins[idx].permissions = permissions.filter(p => ALL_PERMISSION_KEYS.includes(p) && p !== 'admin_mgmt');
    await saveJSON('admins.json', admins);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '修改失敗' });
  }
});

app.put('/api/admin/admins/:id/password', authRequired('admin'), async (req, res) => {
  try {
    const aid = parseInt(req.params.id);
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 4) return res.json({ success: false, error: '新密碼至少 4 位' });
    const current = req.session.user_id;
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === current);
    if (!me) return res.status(401).json({ success: false, error: 'Session invalid' });
    if (aid !== current) {
      // Need admin_mgmt permission to change others' passwords (super bypasses via is_super)
      if (!me.is_super) {
        const perms = Array.isArray(me.permissions) ? me.permissions : [];
        if (!perms.includes('admin_mgmt')) return res.json({ success: false, error: '權限不足: 管理員權限' });
      }
    }
    const idx = admins.findIndex(a => a.id === aid);
    if (idx < 0) return res.json({ success: false, error: '管理員不存在' });
    admins[idx].password_hash = bcrypt.hashSync(newPassword, 10);
    await saveJSON('admins.json', admins);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '修改失敗' });
  }
});

// Admin: 設定管理員電郵（佣金提交等通知用）。自己可以改自己；改其他人要有 admin_mgmt 或係超管。
app.put('/api/admin/admins/:id/email', authRequired('admin'), async (req, res) => {
  try {
    const aid = parseInt(req.params.id);
    const email = String((req.body && req.body.email) || '').trim();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.json({ success: false, error: '電郵格式唔正確' });
    }
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: 'Session invalid' });
    if (aid !== req.session.user_id) {
      if (!me.is_super) {
        const perms = Array.isArray(me.permissions) ? me.permissions : [];
        if (!perms.includes('admin_mgmt')) return res.json({ success: false, error: '權限不足: 管理員權限' });
      }
    }
    const idx = admins.findIndex(a => a.id === aid);
    if (idx < 0) return res.json({ success: false, error: '管理員不存在' });
    admins[idx].email = email;
    await saveJSON('admins.json', admins);
    res.json({ success: true, email });
  } catch (e) {
    res.status(500).json({ success: false, error: '修改失敗' });
  }
});

// Admin: 改顯示名。自己可以改自己；改其他人要有 admin_mgmt 或係超管。
// ⚠️ 只改 display_name（純顯示，零影響）；username 唔准改（登入名 + 批示/違規記錄 attribution 用）。
app.put('/api/admin/admins/:id/name', authRequired('admin'), async (req, res) => {
  try {
    const aid = parseInt(req.params.id);
    const name = String((req.body && req.body.displayName) || '').trim().slice(0, 50);
    if (!name) return res.json({ success: false, error: '顯示名不可空白' });
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: 'Session invalid' });
    if (aid !== req.session.user_id) {
      if (!me.is_super) {
        const perms = Array.isArray(me.permissions) ? me.permissions : [];
        if (!perms.includes('admin_mgmt')) return res.json({ success: false, error: '權限不足: 管理員權限' });
      }
    }
    const idx = admins.findIndex(a => a.id === aid);
    if (idx < 0) return res.json({ success: false, error: '管理員不存在' });
    const old = admins[idx].display_name;
    admins[idx].display_name = name;
    await saveJSON('admins.json', admins);
    console.log('[Admin] display_name changed: id=' + aid + ' username=' + admins[idx].username + ' "' + old + '" -> "' + name + '" by ' + (me.username || '?'));
    res.json({ success: true, display_name: name });
  } catch (e) {
    res.status(500).json({ success: false, error: '修改失敗' });
  }
});

// Admin: 電郵通知診斷（查 SMTP 設定、寄件人、收件人名單）— 超管或 admin_mgmt
app.get('/api/admin/mail/status', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  try {
    let hasNodemailer = false;
    try { require('nodemailer'); hasNodemailer = true; } catch (e) { hasNodemailer = false; }
    const rawFrom = String(process.env.SMTP_FROM || process.env.SMTP_USER || '').trim();
    const angle = /<([^>]+)>/.exec(rawFrom);
    const fromAddr = angle ? angle[1].trim() : rawFrom;
    const admins = await loadJSON('admins.json', []);
    const pick = key => admins
      .filter(a => effectivePermissions(a).includes(key))
      .map(a => ({ username: a.username, name: a.display_name || '', email: String(a.email || '').trim() }));
    res.json({
      success: true,
      nodemailer: hasNodemailer,
      provider: mailer.activeProvider(),
      mailProviderEnv: String(process.env.MAIL_PROVIDER || 'auto'),
      brevoApi: !!process.env.BREVO_API_KEY,
      sendgridApi: !!process.env.SENDGRID_API_KEY,
      host: process.env.SMTP_HOST || '',
      port: process.env.SMTP_PORT || '',
      user: process.env.SMTP_USER || '',
      passSet: !!process.env.SMTP_PASS,
      from: rawFrom,
      fromValid: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fromAddr),
      configured: mailer.isConfigured(),
      commissionRecipients: pick('commission'),
      leadsRecipients: pick('leads'),
      lastAttempt: _lastMailAttempt
    });
  } catch (e) {
    res.status(500).json({ success: false, error: '讀取失敗' });
  }
});

// Admin: 發送測試電郵（寄去自己嘅電郵，用嚟確認 SMTP 設定啱唔啱）
app.post('/api/admin/mail/test', authRequired('admin'), requirePermission('admin_mgmt'), async (req, res) => {
  try {
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: 'Session invalid' });
    // 只可以寄去自己已登記嘅電郵；唔接受 body.to，避免借用公司 SMTP 寄去任意地址
    const target = String(me.email || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(target)) {
      return res.json({ success: false, error: '你未設定電郵，請先喺管理員頁填電郵' });
    }
    const result = await mailer.sendMail({
      to: [target],
      subject: '【BIOCYCLE 系統】測試電郵',
      html: '<div style="font-family:Arial,sans-serif;font-size:14px">' +
        '<h2 style="color:#1a5490;margin:0 0 10px">BIOCYCLE 系統測試電郵</h2>' +
        '<p>呢封係測試電郵。收到即代表寄信設定正確，佣金提交通知會正常運作。</p>' +
        '<p style="color:#999;font-size:12px">此電郵由 BIOCYCLE 系統自動發出，請勿直接回覆。</p></div>'
    });
    recordMailAttempt('測試電郵', target, result);
    res.json(Object.assign({ success: true, to: target }, result));
  } catch (e) {
    res.status(500).json({ success: false, error: '發送失敗' });
  }
});

app.get('/api/admin/exam-config', authRequired('admin'), requirePermission('exam_config'), async (req, res) => {
  const configs = await loadJSON('exam_config.json', []);
  const topics = await loadJSON('topics.json', []);

  const enriched = configs.map(c => {
    const t = topics.find(tp => tp.id === c.topic_id);
    return { ...c, topic_name: t?.name || '', topic_name_en: t?.name_en || '' };
  }).sort((a, b) => b.year - a.year || b.month - a.month);

  res.json({ success: true, configs: enriched });
});

app.post('/api/admin/exam-config', authRequired('admin'), requirePermission('exam_config'), async (req, res) => {
  const topicId = parseInt(req.body.topicId);
  const month = parseInt(req.body.month);
  const year = parseInt(req.body.year);
  const { startDate, endDate, groups } = req.body;

  let configs = await loadJSON('exam_config.json', []);
  configs = configs.map(c => (c.month === month && c.year === year ? { ...c, is_active: 0 } : c));

  const nextId = configs.length > 0 ? Math.max(...configs.map(c => c.id)) + 1 : 1;
  configs.push({
    id: nextId, topic_id: topicId, month, year,
    start_date: startDate, end_date: endDate, is_active: 1,
    groups: groups || null, created_at: nowStr()
  });
  await saveJSON('exam_config.json', configs);
  res.json({ success: true });
});

app.put('/api/admin/exam-config/:id', authRequired('admin'), requirePermission('exam_config'), async (req, res) => {
  const { isActive, startDate, endDate, groups } = req.body;
  const cid = parseInt(req.params.id);
  const configs = await loadJSON('exam_config.json', []);
  const idx = configs.findIndex(c => c.id === cid);
  if (idx >= 0) {
    if (isActive !== undefined) configs[idx].is_active = isActive ? 1 : 0;
    if (startDate) configs[idx].start_date = startDate;
    if (endDate) configs[idx].end_date = endDate;
    if (groups !== undefined) configs[idx].groups = groups || null;
    await saveJSON('exam_config.json', configs);
  }
  res.json({ success: true });
});

app.delete('/api/admin/exam-config/:id', authRequired('admin'), requirePermission('exam_config'), async (req, res) => {
  const cid = parseInt(req.params.id);
  if (isNaN(cid)) return res.status(400).json({ success: false, error: '無效的配置ID' });

  const configs = await loadJSON('exam_config.json', []);
  const idx = configs.findIndex(c => c.id === cid);
  if (idx === -1) return res.status(404).json({ success: false, error: '找不到該配置' });

  const target = configs[idx];

  // Check if any exam results reference this (topic_id, month, year) combination
  const results = await loadJSON('exam_results.json', []);
  const relatedResults = results.filter(r =>
    r.topic_id === target.topic_id && r.month === target.month && r.year === target.year
  );

  configs.splice(idx, 1);
  await saveJSON('exam_config.json', configs);

  res.json({
    success: true,
    message: `配置已刪除${relatedResults.length > 0 ? `（提示：尚有 ${relatedResults.length} 條相關成績記錄）` : ''}`,
    relatedResultCount: relatedResults.length
  });
});

app.get('/api/admin/results', authRequired('admin'), requirePermission('results'), async (req, res) => {
  const { month, year, level, topicId } = req.query;

  let results = await loadJSON('exam_results.json', []);
  const employees = await loadJSON('employees.json', []);
  const topics = await loadJSON('topics.json', []);
  const jobLevels = await getJobLevels();

  if (month) results = results.filter(r => r.month === parseInt(month));
  if (year) results = results.filter(r => r.year === parseInt(year));
  if (topicId) results = results.filter(r => r.topic_id === parseInt(topicId));

  results = results
    .map(r => {
      const e = employees.find(em => em.id === r.employee_id);
      const t = topics.find(tp => tp.id === r.topic_id);
      const empLevel = e?.level || '';
      return { ...r, emp_name: e?.name || '', emp_number: e?.emp_number || '', level: empLevel, level_label: levelLabelFromList(jobLevels, empLevel), group_name: e?.group_name || '', topic_name: t?.name || '', topic_name_en: t?.name_en || '' };
    })
    .filter(r => !level || r.level === level)
    .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at));

  res.json({ success: true, results });
});

// 逐題作答詳情（管理員睇「份卷錯邊題」）
// 舊記錄（2026-11 或之前交卷）冇存過詳情 → details: null，前端會提示。
app.get('/api/admin/results/:resultId/details', authRequired('admin'), requirePermission('results'), async (req, res) => {
  const rid = parseInt(req.params.resultId);
  if (!rid) return res.json({ success: false, error: '無效的成績編號' });

  const results = await loadJSON('exam_results.json', []);
  const result = results.find(r => r.id === rid);
  if (!result) return res.json({ success: false, error: '找不到成績記錄' });

  const employees = await loadJSON('employees.json', []);
  const topics = await loadJSON('topics.json', []);
  const jobLevels = await getJobLevels();
  const emp = employees.find(e => e.id === result.employee_id);
  const topic = topics.find(t => t.id === result.topic_id);
  const criteria = getExamCriteria(emp?.level || '');
  const saved = await loadJSON(`exam_detail_${rid}.json`, null);

  res.json({
    success: true,
    meta: {
      id: rid,
      emp_name: emp?.name || '',
      emp_number: emp?.emp_number || '',
      level_label: levelLabelFromList(jobLevels, emp?.level || ''),
      topic_name: topic?.name || '',
      topic_name_en: topic?.name_en || '',
      mc_correct: result.mc_correct,
      mc_total: result.mc_total,
      mc_score: result.mc_score,
      passed: result.passed,
      submitted_at: result.submitted_at,
      time_used: result.time_used || 0,
      month: result.month,
      year: result.year,
      max_wrong: criteria.maxWrong || 0
    },
    details: (saved && Array.isArray(saved.details) && saved.details.length) ? saved.details : null
  });
});

app.get('/api/admin/essay-answers/:resultId', authRequired('admin'), requirePermission('grading'), async (req, res) => {
  const rid = parseInt(req.params.resultId);
  const answers = (await loadJSON('essay_answers.json', [])).filter(a => a.result_id === rid);
  const results = await loadJSON('exam_results.json', []);
  const result = results.find(r => r.id === rid);
  const employees = await loadJSON('employees.json', []);

  if (result) {
    const emp = employees.find(e => e.id === result.employee_id);
    Object.assign(result, { emp_name: emp?.name || '', emp_number: emp?.emp_number || '', level: emp?.level || '' });
  }

  res.json({ success: true, result, answers });
});

app.post('/api/admin/grade-essay/:resultId', authRequired('admin'), requirePermission('grading'), async (req, res) => {
  const { scores } = req.body;
  const rid = parseInt(req.params.resultId);

  const admins = await loadJSON('admins.json', []);
  const admin = admins.find(a => a.id === req.session.user_id);

  const results = await loadJSON('exam_results.json', []);
  const ridx = results.findIndex(r => r.id === rid);
  if (ridx < 0) return res.json({ success: false, error: 'Result not found' });

  const result = results[ridx];

  let essayTotal = 0, essayMaxTotal = 0;
  let allEssays = await loadJSON('essay_answers.json', []);

  for (const [questionId, score] of Object.entries(scores)) {
    const aidx = allEssays.findIndex(a => a.result_id === rid && a.question_id === questionId);
    if (aidx >= 0) {
      allEssays[aidx].score = score;
      allEssays[aidx].graded_by = admin?.username || '';
      allEssays[aidx].graded_at = nowStr();
      essayTotal += score;
      essayMaxTotal += allEssays[aidx].max_score;
    }
  }
  await saveJSON('essay_answers.json', allEssays);

  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.id === result.employee_id);
  // maxWrong 對齊新職級表：高級標準(f/senior/h/d) 錯 2；初級標準(e/junior) 錯 4；不用考試職級按 0 計
  const criteria = getExamCriteria(emp?.level);
  const maxWrong = criteria.exempt ? 0 : criteria.maxWrong;
  const mcPassed = result.mc_correct >= (result.mc_total - maxWrong);

  const essayPassPercent = essayMaxTotal > 0 ? (essayTotal / essayMaxTotal * 100) : 100;
  const totalPassed = mcPassed && essayPassPercent >= 60;
  const totalScore = Math.round(result.mc_score * 0.7 + essayPassPercent * 0.3);

  results[ridx] = {
    ...results[ridx],
    essay_score: Math.round(essayPassPercent),
    essay_total: essayMaxTotal,
    essay_graded: 1,
    total_score: totalScore,
    passed: totalPassed ? 1 : 0,
    graded_by: admin?.username || '',
    graded_at: nowStr()
  };
  await saveJSON('exam_results.json', results);

  // 自動 mark 津貼（作文級別，批改後先知合格）：apply 對應考試月事件
  const examYM = `${result.year}-${String(result.month).padStart(2, '0')}`;
  await applyAllowanceEvent(emp.emp_number, result.topic_id, examYM, totalPassed, 'grade-essay', admin?.username || 'admin');

  res.json({ success: true, totalPassed, totalScore, essayScore: Math.round(essayPassPercent), mcPassed });
});

app.delete('/api/admin/results/:id', authRequired('admin'), requirePermission('results'), async (req, res) => {
  const rid = parseInt(req.params.id);
  if (isNaN(rid)) return res.status(400).json({ success:false, error:'無效的記錄ID' });

  const results = await loadJSON('exam_results.json', []);
  const idx = results.findIndex(r => r.id === rid);
  if (idx === -1) return res.status(404).json({ success:false, error:'找不到該記錄' });

  const target = results[idx];
  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.id === target.employee_id);
  const empLabel = emp ? `${emp.emp_number} ${emp.name}` : `ID ${target.employee_id}`;

  // 同步刪除相關問答答案
  let answers = await loadJSON('essay_answers.json', []);
  const beforeAns = answers.length;
  answers = answers.filter(a => a.result_id !== rid);
  if (answers.length !== beforeAns) {
    await saveJSON('essay_answers.json', answers);
  }

  results.splice(idx, 1);
  await saveJSON('exam_results.json', results);

  // 同步刪除逐題作答詳情，避免殘留 orphan key
  try {
    const detailKey = `exam_detail_${rid}.json`;
    if (redis && typeof redis.del === 'function') {
      await redis.del(detailKey);
    } else {
      const fp = path.join(DATA_DIR, detailKey);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
  } catch (e) {
    console.error('[exam-detail] 刪除逐題詳情失敗 result', rid, e && e.message);
  }

  // 人手 DELETE 成績記錄時，**同步撤銷津貼 store 入面對應嘅考試事件**。
  // allowance.json 係獨立於 exam_results.json 嘅 store；淨係 delete 成績會殘留 orphan suspension，
  // 令津貼頁繼續顯示「不合格」。所以要按 (員工編號, 卷, 考試月) 精確回退。
  let allowanceReverted = null;
  try {
    if (emp) {
      const examYM = `${target.year}-${String(target.month).padStart(2, '0')}`;
      const allowStore = await loadJSON('allowance.json', {});
      const rev = AAL.revertExamEvent(allowStore, emp.emp_number, target.topic_id, examYM);
      if (rev.changed) {
        const rr = allowStore[emp.emp_number][target.topic_id];
        rr.last_auto_update = new Date().toISOString();
        rr.audit = rr.audit || [];
        rr.audit.push({
          at: new Date().toISOString(),
          source: 'result-delete',
          actor: req.session.username || 'admin',
          exam_month: examYM,
          result: 'reverted'
        });
        await saveJSON('allowance.json', allowStore);
        allowanceReverted = rev;
        console.log(`[allowance] 撤銷 ${empLabel} Topic=${target.topic_id} ${examYM}（${rev.window}，status=${rev.status}）`);
      }
    }
  } catch (e) {
    console.error('[allowance] revert on result-delete failed', empLabel, target.topic_id, e && e.message);
  }

  console.log(`[Admin ${req.session.username}] 刪除成績記錄 ID=${rid}, 員工=${empLabel}, Topic=${target.topic_id}, 時間=${target.submitted_at}`);

  res.json({ success:true, message:`已刪除 ${empLabel} 嘅成績記錄`, deletedAnswers: beforeAns - answers.length, allowanceReverted });
});

app.get('/api/admin/export-csv', authRequired('admin'), requirePermission('results'), async (req, res) => {
  const { month, year } = req.query;
  const m = month ? parseInt(month) : new Date().getMonth() + 1;
  const y = year ? parseInt(year) : new Date().getFullYear();
  let results = (await loadJSON('exam_results.json', [])).filter(r => r.month === m && r.year === y);
  const employees = await loadJSON('employees.json', []);
  const topics = await loadJSON('topics.json', []);

  const levelNames = {
    e: '見習技術員',
    junior: '初級技術員',
    f: '見習高級技術員',
    senior: '高級技術員',
    h: '見習技術員副主管',
    d: '技術員副主管',
    i: '見習技術員主管',
    supervisor: '技術員主管',
    a: 'Assistant Accounting Manager',
    b: '技術員經理',
    c: 'DGM',
    g: 'GM'
  };

  results = results.map(r => {
    const e = employees.find(em => em.id === r.employee_id);
    const t = topics.find(tp => tp.id === r.topic_id);
    return { ...r, emp_name: e?.name || '', emp_number: e?.emp_number || '', level: e?.level || '', group_name: e?.group_name || '', topic_name: t?.name || '' };
  }).sort((a, b) => a.emp_number.localeCompare(b.emp_number));

  let csv = '\uFEFF';
  csv += '員工編號,姓名,職級,組別,主題,MC分數,MC正確,MC總題,問答分數,總分,合格,提交時間\n';
  for (const r of results) {
    csv += `${r.emp_number},${r.emp_name},${levelNames[r.level]||r.level},${r.group_name||''},${r.topic_name},${r.mc_score}%,${r.mc_correct},${r.mc_total},${r.essay_score}%,${r.total_score}%,${r.passed?'合格':'不合格'},${r.submitted_at}\n`;
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=exam_results_${y}_${m}.csv`);
  res.send(csv);
});

// ====== QUESTION BANK MANAGEMENT ======

app.get('/api/admin/questions/:topicId', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  if (isNaN(tid) || tid < 1) return res.status(400).json({ success: false, error: '無效主題 ID' });

  try {
    const mc = await loadQuestions('mc', tid);
    const essay = await loadQuestions('essay', tid);

    res.json({ success: true, mc: mc || [], essay: essay || [], mcCount: (mc || []).length, essayCount: (essay || []).length });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '讀取題庫失敗' });
  }
});

// Re-seed question bank from local files into Redis (or overwrite file storage)
app.post('/api/admin/questions/reseed', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  try {
    const results = [];
    for (const tid of [1, 2, 3, 4, 7, 8]) {
      for (const type of ['mc', 'essay']) {
        const file = path.join(__dirname, 'questions', `topic_${tid}_${type}.json`);
        if (!fs.existsSync(file)) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
        await saveQuestions(type, tid, data);
        results.push({ topicId: tid, type, count: data.length });
      }
    }
    // 2026-11-23：記錄邊個 admin、幾時撳過「從檔案重新載入」，方便日後追查題庫被還原
    // 獨立 key，唔塞入題庫／成績；失敗只 log，唔影響 reseed 本身。
    try {
      const actor = (req.session && req.session.username) || 'unknown';
      const at = new Date().toISOString();
      const log = await loadJSON('reseed_audit_log.json', []);
      log.push({ at, actor, results });
      if (log.length > 200) log.splice(0, log.length - 200);
      await saveJSON('reseed_audit_log.json', log);
      console.log(`[reseed] actor=${actor} at=${at} files=${results.length}`);
    } catch (e) {
      console.error('[reseed] audit log failed:', e && e.message);
    }
    res.json({ success: true, message: 'Re-seeded from local files', results });
  } catch (e) {
    console.error('Reseed failed:', e);
    res.status(500).json({ success: false, error: 'Re-seed failed: ' + e.message });
  }
});

app.post('/api/admin/questions/mc/:topicId', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  const { question, options, answer } = req.body;
  
  if (!question || !options || options.length < 2 || answer === undefined) {
    return res.status(400).json({ success: false, error: '請填寫完整題目信息' });
  }
  if (answer < 0 || answer >= options.length) {
    return res.status(400).json({ success: false, error: '正確答案索引無效' });
  }
  
  try {
    const mc = await loadQuestions('mc', tid) || [];
    mc.push({ question, options, correct: answer });
    await saveQuestions('mc', tid, mc);
    res.json({ success: true, message: '選擇題添加成功', total: mc.length });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '添加題目失敗' });
  }
});

app.put('/api/admin/questions/mc/:topicId/:qIndex', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  const qIdx = parseInt(req.params.qIndex);
  const { question, options, answer } = req.body;
  
  try {
    const mc = await loadQuestions('mc', tid) || [];
    if (qIdx < 0 || qIdx >= mc.length) {
      return res.status(404).json({ success: false, error: '題目不存在' });
    }
    mc[qIdx] = { question, options, correct: answer };
    await saveQuestions('mc', tid, mc);
    res.json({ success: true, message: '題目更新成功' });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '更新題目失敗' });
  }
});

app.delete('/api/admin/questions/mc/:topicId/:qIndex', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  const qIdx = parseInt(req.params.qIndex);
  
  try {
    const mc = await loadQuestions('mc', tid) || [];
    if (qIdx < 0 || qIdx >= mc.length) {
      return res.status(404).json({ success: false, error: '題目不存在' });
    }
    mc.splice(qIdx, 1);
    await saveQuestions('mc', tid, mc);
    res.json({ success: true, message: '題目刪除成功', total: mc.length });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '刪除題目失敗' });
  }
});

app.post('/api/admin/questions/essay/:topicId', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  const { question, maxScore } = req.body;
  
  if (!question) {
    return res.status(400).json({ success: false, error: '請填寫題目內容' });
  }
  
  try {
    const essay = await loadQuestions('essay', tid) || [];
    essay.push({ question, maxScore: maxScore || 10 });
    await saveQuestions('essay', tid, essay);
    res.json({ success: true, message: '問答題添加成功', total: essay.length });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '添加題目失敗' });
  }
});

app.put('/api/admin/questions/essay/:topicId/:qIndex', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  const qIdx = parseInt(req.params.qIndex);
  const { question, maxScore } = req.body;
  
  try {
    const essay = await loadQuestions('essay', tid) || [];
    if (qIdx < 0 || qIdx >= essay.length) {
      return res.status(404).json({ success: false, error: '題目不存在' });
    }
    essay[qIdx] = { question, maxScore: maxScore || 10 };
    await saveQuestions('essay', tid, essay);
    res.json({ success: true, message: '題目更新成功' });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '更新題目失敗' });
  }
});

app.delete('/api/admin/questions/essay/:topicId/:qIndex', authRequired('admin'), requirePermission('questions'), async (req, res) => {
  const tid = parseInt(req.params.topicId);
  const qIdx = parseInt(req.params.qIndex);
  
  try {
    const essay = await loadQuestions('essay', tid) || [];
    if (qIdx < 0 || qIdx >= essay.length) {
      return res.status(404).json({ success: false, error: '題目不存在' });
    }
    essay.splice(qIdx, 1);
    await saveQuestions('essay', tid, essay);
    res.json({ success: true, message: '題目刪除成功', total: essay.length });
  } catch(e) {
    console.error(e);
    res.status(500).json({ success: false, error: '刪除題目失敗' });
  }
});

app.get('/api/topics', async (req, res) => {
  const topics = await loadJSON('topics.json', []);
  topics.sort((a, b) => a.order_num - b.order_num);
  res.json({ success: true, topics });
});

// ===== WAREHOUSE ROUTES (employee + admin) =====
const WH_ITEMS = 'warehouse_items.json';
const WH_TX = 'warehouse_transactions.json';
const WH_VEHICLES = 'warehouse_vehicles.json';

// Seed default vehicle list (CAR 1-12) on first run if file missing/empty
async function ensureDefaultVehicles() {
  let vehicles = await loadJSON(WH_VEHICLES, null);
  if (!Array.isArray(vehicles) || !vehicles.length) {
    vehicles = [];
    for (let i = 1; i <= 12; i++) vehicles.push({ id: i, code: `CAR ${i}` });
    await saveJSON(WH_VEHICLES, vehicles);
  }
  return vehicles;
}

// Compute current stock balance per item (in - out)
async function computeStock() {
  const items = await loadJSON(WH_ITEMS, []);
  const tx = await loadJSON(WH_TX, []);
  return items.map(it => {
    let bal = 0;
    for (const t of tx) {
      if (t.item_id !== it.id) continue;
      bal += (t.type === 'in' ? 1 : -1) * t.qty;
    }
    return { ...it, balance: bal };
  });
}

// Employee: list catalog
app.get('/api/warehouse/items', authRequired('employee'), async (req, res) => {
  res.json(await loadJSON(WH_ITEMS, []));
});

// Employee: add new item (fixed catalog + can add new)
app.post('/api/warehouse/items', authRequired('employee'), async (req, res) => {
  try {
    const { name, unit, category } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: '請填寫物資名稱' });
    const cleanName = name.trim();
    const items = await loadJSON(WH_ITEMS, []);
    const dup = items.find(i => i.name === cleanName);
    if (dup) return res.status(400).json({ error: '物資已存在', item: dup });
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    const nextId = items.length ? Math.max(...items.map(i => i.id)) + 1 : 1;
    const item = {
      id: nextId,
      name: cleanName,
      unit: (unit || '').trim() || '個',
      category: (category || '').trim() || '其他',
      created_by: emp ? emp.name : 'unknown',
      created_at: nowStr()
    };
    items.push(item);
    await saveJSON(WH_ITEMS, items);
    res.json({ success: true, item });
  } catch (e) {
    res.status(500).json({ success: false, error: '新增物資失敗' });
  }
});

// Employee: list own transactions
app.get('/api/warehouse/transactions', authRequired('employee'), async (req, res) => {
  const tx = await loadJSON(WH_TX, []);
  const employees = await loadJSON('employees.json', []);
  const emp = employees.find(e => e.id === req.session.user_id);
  const mine = tx.filter(t => t.emp_id === emp.id).sort((a, b) => b.id - a.id);
  res.json(mine);
});

// Employee: current stock
app.get('/api/warehouse/stock', authRequired('employee'), async (req, res) => {
  res.json(await computeStock());
});

// Employee: record in/out transaction
app.post('/api/warehouse/transactions', authRequired('employee'), async (req, res) => {
  try {
    const { item_id, type, qty, remark, car_no } = req.body || {};
    if (!['in', 'out'].includes(type)) return res.status(400).json({ error: 'type 必須為 in 或 out' });
    const q = Number(qty);
    if (!q || q <= 0) return res.status(400).json({ error: '數量必須大於 0' });
    const items = await loadJSON(WH_ITEMS, []);
    const item = items.find(i => i.id === Number(item_id));
    if (!item) return res.status(400).json({ error: '物資不存在，請先新增或選擇正確物資' });
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(401).json({ error: '員工資料不存在' });
    if (type === 'out') {
      const stock = await computeStock();
      const cur = stock.find(s => s.id === item.id);
      if (cur && cur.balance < q) {
        return res.status(400).json({ error: `庫存不足：現有 ${cur.balance} ${item.unit}，不足 ${q}` });
      }
    }
    const tx = await loadJSON(WH_TX, []);
    const nextId = tx.length ? Math.max(...tx.map(t => t.id)) + 1 : 1;
    const record = {
      id: nextId,
      item_id: item.id,
      item_name: item.name,
      category: item.category,
      type,
      qty: q,
      emp_id: emp.id,
      emp_name: emp.name,
      car_no: type === 'out' ? (car_no || '').trim() : '',
      remark: (remark || '').trim(),
      created_at: nowStr()
    };
    tx.push(record);
    await saveJSON(WH_TX, tx);
    res.json({ success: true, record });
  } catch (e) {
    res.status(500).json({ success: false, error: '記錄失敗' });
  }
});

// Employee: delete own transaction (e.g. typo on out record)
app.delete('/api/warehouse/transactions/:id', authRequired('employee'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(401).json({ error: '員工資料不存在' });

    const tx = await loadJSON(WH_TX, []);
    const idx = tx.findIndex(t => t.id === id);
    if (idx < 0) return res.status(404).json({ success: false, error: '交易不存在' });
    if (tx[idx].emp_id !== emp.id) return res.status(403).json({ success: false, error: '只可以刪除自己的記錄' });

    tx.splice(idx, 1);
    await saveJSON(WH_TX, tx);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// ===== ADMIN WAREHOUSE ROUTES =====
app.get('/api/admin/warehouse/items', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  res.json(await loadJSON(WH_ITEMS, []));
});

// Admin: add item with optional initial stock (auto in-transaction)
app.post('/api/admin/warehouse/items', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const { name, unit, category, initial_qty } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: '請填寫物資名稱' });
    const cleanName = name.trim();
    const items = await loadJSON(WH_ITEMS, []);
    const dup = items.find(i => i.name === cleanName);
    if (dup) return res.status(400).json({ error: '物資已存在', item: dup });
    const admins = await loadJSON('admins.json', []);
    const admin = admins.find(a => a.id === req.session.user_id);
    const nextId = items.length ? Math.max(...items.map(i => i.id)) + 1 : 1;
    const item = {
      id: nextId,
      name: cleanName,
      unit: (unit || '').trim() || '個',
      category: (category || '').trim() || '其他',
      created_by: admin ? admin.username : 'admin',
      created_at: nowStr()
    };
    items.push(item);
    await saveJSON(WH_ITEMS, items);

    // optional initial stock
    const init = Number(initial_qty);
    if (init && init > 0) {
      const tx = await loadJSON(WH_TX, []);
      const nextTxId = tx.length ? Math.max(...tx.map(t => t.id)) + 1 : 1;
      const record = {
        id: nextTxId,
        item_id: item.id,
        item_name: item.name,
        category: item.category,
        type: 'in',
        qty: init,
        emp_id: req.session.user_id,
        emp_name: admin ? admin.username : 'admin',
        car_no: '',
        remark: '初始庫存',
        created_at: nowStr()
      };
      tx.push(record);
      await saveJSON(WH_TX, tx);
    }
    res.json({ success: true, item });
  } catch (e) {
    res.status(500).json({ success: false, error: '新增物資失敗' });
  }
});

// Admin: edit item (name/unit/category), sync existing transactions
app.put('/api/admin/warehouse/items/:id', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, unit, category } = req.body || {};
    const items = await loadJSON(WH_ITEMS, []);
    const item = items.find(i => i.id === id);
    if (!item) return res.status(404).json({ error: '物資不存在' });
    if (name && name.trim()) item.name = name.trim();
    if (unit !== undefined) item.unit = (unit || '').trim() || '個';
    if (category !== undefined) item.category = (category || '').trim() || '其他';
    await saveJSON(WH_ITEMS, items);

    // sync item_name & category in transactions
    const tx = await loadJSON(WH_TX, []);
    let changed = false;
    for (const t of tx) {
      if (t.item_id === id) {
        t.item_name = item.name;
        t.category = item.category;
        changed = true;
      }
    }
    if (changed) await saveJSON(WH_TX, tx);
    res.json({ success: true, item });
  } catch (e) {
    res.status(500).json({ success: false, error: '修改失敗' });
  }
});

app.delete('/api/admin/warehouse/items/:id', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const items = await loadJSON(WH_ITEMS, []);
    await saveJSON(WH_ITEMS, items.filter(i => i.id !== id));
    // also drop related transactions
    const tx = await loadJSON(WH_TX, []);
    await saveJSON(WH_TX, tx.filter(t => t.item_id !== id));
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// Admin: reindex item IDs to be continuous (1,2,3...) and remap related transactions
app.post('/api/admin/warehouse/reindex', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const items = await loadJSON(WH_ITEMS, []);
    const sorted = items.slice().sort((a, b) => a.id - b.id);
    const idMap = {};
    const remapped = sorted.map((it, idx) => {
      const newId = idx + 1;
      idMap[it.id] = newId;
      return { ...it, id: newId };
    });
    await saveJSON(WH_ITEMS, remapped);

    const tx = await loadJSON(WH_TX, []);
    let txChanged = false;
    for (const t of tx) {
      if (idMap[t.item_id] != null && idMap[t.item_id] !== t.item_id) {
        t.item_id = idMap[t.item_id];
        txChanged = true;
      }
    }
    if (txChanged) await saveJSON(WH_TX, tx);
    res.json({ success: true, remapped: remapped.length, tx_remapped: txChanged });
  } catch (e) {
    res.status(500).json({ success: false, error: '重整編號失敗' });
  }
});

// Admin: directly set stock -> auto in/out adjust transaction
app.post('/api/admin/warehouse/adjust', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const { item_id, new_balance } = req.body || {};
    const item = (await loadJSON(WH_ITEMS, [])).find(i => i.id === Number(item_id));
    if (!item) return res.status(404).json({ error: '物資不存在' });
    const nb = Number(new_balance);
    if (!Number.isFinite(nb) || nb < 0) return res.status(400).json({ error: '目標庫存必須為非負數' });
    const stock = await computeStock();
    const cur = stock.find(s => s.id === item.id);
    const current = cur ? cur.balance : 0;
    const diff = nb - current;
    if (diff === 0) return res.json({ success: true, adjusted: false, record: null });

    const admins = await loadJSON('admins.json', []);
    const admin = admins.find(a => a.id === req.session.user_id);
    const tx = await loadJSON(WH_TX, []);
    const nextTxId = tx.length ? Math.max(...tx.map(t => t.id)) + 1 : 1;
    const type = diff > 0 ? 'in' : 'out';
    const record = {
      id: nextTxId,
      item_id: item.id,
      item_name: item.name,
      category: item.category,
      type,
      qty: Math.abs(diff),
      emp_id: req.session.user_id,
      emp_name: admin ? admin.username : 'admin',
      car_no: '',
      remark: `庫存調整：由 ${current} → ${nb}`,
      created_at: nowStr()
    };
    tx.push(record);
    await saveJSON(WH_TX, tx);
    res.json({ success: true, adjusted: true, record });
  } catch (e) {
    res.status(500).json({ success: false, error: '調整失敗' });
  }
});

// Admin: delete a single transaction (stock recomputes automatically)
app.delete('/api/admin/warehouse/transactions/:id', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const tx = await loadJSON(WH_TX, []);
    const filtered = tx.filter(t => t.id !== id);
    if (filtered.length === tx.length) return res.status(404).json({ error: '交易不存在' });
    await saveJSON(WH_TX, filtered);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

app.get('/api/admin/warehouse/transactions', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  res.json((await loadJSON(WH_TX, [])).sort((a, b) => b.id - a.id));
});

app.get('/api/admin/warehouse/stock', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  res.json(await computeStock());
});

app.get('/api/admin/warehouse/export', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const monthFilter = (req.query.month || '').toString().trim();
    let txAll = await loadJSON(WH_TX, []);
    if (/^\d{4}-\d{2}$/.test(monthFilter)) txAll = txAll.filter(t => (t.created_at || '').slice(0, 7) === monthFilter);
    const tx = txAll;
    const items = await loadJSON(WH_ITEMS, []);
    const itemMap = {}; items.forEach(i => itemMap[i.id] = i);
    const stock = await computeStock();
    const balMap = {}; stock.forEach(s => balMap[s.id] = s.balance);
    const header = ['交易編號','物資名稱','分類','類型','數量','單位','技術員','車號','備註','現有存量','日期'];
    const buildRows = (data) => data.slice().sort((a, b) => b.id - a.id).map(t => {
      const it = itemMap[t.item_id] || {};
      const type = t.type === 'in' ? '入倉' : '出倉';
      const bal = balMap[t.item_id] != null ? balMap[t.item_id] + ' ' + (it.unit || '') : '';
      return [t.id, t.item_name, t.category || '', type, t.qty, it.unit || '', t.emp_name, t.car_no || '', t.remark, bal, t.created_at];
    });

    const wb = XLSX.utils.book_new();

    // All transactions
    const allRows = buildRows(tx);
    const allWs = XLSX.utils.aoa_to_sheet([header, ...allRows]);
    XLSX.utils.book_append_sheet(wb, allWs, '全部');

    // One sheet per category
    const cats = [...new Set(tx.map(t => t.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    for (const cat of cats) {
      const catRows = buildRows(tx.filter(t => t.category === cat));
      const ws = XLSX.utils.aoa_to_sheet([header, ...catRows]);
      const safeName = cat.replace(/[\\/*?:[\]]/g, '_').substring(0, 31);
      XLSX.utils.book_append_sheet(wb, ws, safeName);
    }

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const fname = /^\d{4}-\d{2}$/.test(monthFilter) ? `warehouse_transactions_${monthFilter}.xlsx` : 'warehouse_transactions.xlsx';
    res.setHeader('Content-Disposition', 'attachment; filename="' + fname + '"');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ success: false, error: '匯出失敗' });
  }
});

// ===== COMMISSION (銷售佣金) ROUTES =====
const COMM_FILE = 'commission_records.json';
const COMM_SALE_RATE = 25;      // 銷售一件 $25
const COMM_INSTALL_RATE = 20;   // 安裝一件額外 $20
const COMM_PCT = 0.30;          // 佣金 = 全隊總額 30%

// ===== TECH LEAD (服務銷售佣金) ROUTES =====
const LEAD_FILE = 'tech_leads.json';
// Fixed service types the technician can pick. `蚊燈` and `Others` are special:
// 蚊燈 carries an embedded quantity (`蚊燈×3`), Others allows free text (`Others: text`).
const LEAD_SERVICE_KEYS = ['Aircon Cleaning', 'Bedbug', 'Disinfection', 'In2care', 'Pest control', 'Rodent', 'Sentricon', 'Termite control', '蚊燈', 'Others'];

// Accepts:
//   1) exact service key (e.g. 'Pest control', 'Termite control')
//   2) '蚊燈×<positive int>' (quantity is required when 蚊燈 is chosen)
//   3) 'Others: <text>' (free text after the colon)
// Anything else is rejected by the validator.
function isValidLeadService(s) {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (!t) return false;
  if (LEAD_SERVICE_KEYS.includes(t)) return true;
  if (/^蚊燈×[1-9]\d*$/.test(t)) return true;
  if (/^Others:\s*\S+/.test(t)) return true;
  return false;
}

// Employee: create a tech-lead record (sales referral by technician)
// 服務銷售佣金提交後通知有「服務銷售」權限嘅管理員（非同步；SMTP 未設定或失敗都唔影響提交）
async function notifyLeadSubmitted(record) {
  try {
    const admins = await loadJSON('admins.json', []);
    const recipients = admins
      .filter(a => effectivePermissions(a).includes('leads'))
      .map(a => String(a.email || '').trim())
      .filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (recipients.length === 0) {
      recordMailAttempt('服務銷售提交通知', [], { skipped: true, reason: 'no-recipient' });
      return { skipped: true, reason: 'no-recipient' };
    }

    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const memberRows = (record.members || []).map(m =>
      `<tr><td style="padding:4px 10px">${esc(m.emp_name || '')}</td></tr>`
    ).join('');
    const svcRows = (record.services || []).map(s =>
      `<tr><td style="padding:4px 10px">${esc(s)}</td></tr>`
    ).join('');

    const html = `
      <div style="font-family:-apple-system,'Segoe UI',Arial,sans-serif;max-width:560px">
        <h2 style="margin:0 0 12px;color:#1a5490">BIOCYCLE 服務銷售佣金申請通知</h2>
        <p style="margin:0 0 14px;color:#333">
          <b>${esc(record.created_by_emp_name || '(未知)')}</b> 提交咗一筆服務銷售佣金申請，請到後台跟進。
        </p>
        <table style="border-collapse:collapse;margin-bottom:14px;font-size:14px">
          <tr><td style="padding:4px 10px;color:#666">單號</td><td style="padding:4px 10px"><b>#${record.id}</b></td></tr>
          <tr><td style="padding:4px 10px;color:#666">日期</td><td style="padding:4px 10px">${esc(record.record_date)}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">客戶編號</td><td style="padding:4px 10px">${record.customer_code ? '#' + esc(record.customer_code) : '—'}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">客戶姓名</td><td style="padding:4px 10px">${esc(record.customer_name)}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">客戶電話</td><td style="padding:4px 10px">${esc(record.customer_phone)}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">地址</td><td style="padding:4px 10px">${esc(record.customer_address)}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">提交時間</td><td style="padding:4px 10px">${esc(record.created_at || '')}</td></tr>
        </table>
        <table style="border-collapse:collapse;font-size:14px;border:1px solid #e0e0e0;margin-bottom:14px">
          <thead><tr style="background:#f5f7fa">
            <th style="padding:6px 10px;text-align:left">服務項目</th>
          </tr></thead>
          <tbody>${svcRows}</tbody>
        </table>
        <table style="border-collapse:collapse;font-size:14px;border:1px solid #e0e0e0">
          <thead><tr style="background:#f5f7fa">
            <th style="padding:6px 10px;text-align:left">隊員</th>
          </tr></thead>
          <tbody>${memberRows}</tbody>
        </table>
        ${record.notes ? `<p style="margin:14px 0 0;font-size:14px;color:#333"><b>備註：</b>${esc(record.notes)}</p>` : ''}
        <p style="margin:18px 0 0;font-size:12px;color:#999">此電郵由 BIOCYCLE 系統自動發出，請勿直接回覆。</p>
      </div>`;

    const r = await mailer.sendMail({
      to: recipients,
      subject: `【服務銷售佣金】${record.created_by_emp_name || '技術員'} 提交 #${record.id}（${record.record_date}）`,
      html
    });
    recordMailAttempt('服務銷售提交通知', recipients, r);
    return r;
  } catch (e) {
    console.error('[tech-leads] 通知準備失敗：' + (e && e.message ? e.message : e));
    return { success: false, error: e && e.message ? e.message : String(e) };
  }
}

app.post('/api/tech-leads/records', authRequired('employee'), async (req, res) => {
  try {
    const { record_date, customer_name, customer_phone, customer_address, services, notes, members, customer_code } = req.body || {};
    if (!record_date || !/^\d{4}-\d{2}-\d{2}$/.test(record_date)) return res.status(400).json({ error: '請選擇有效日期' });
    const custName = (customer_name == null ? '' : String(customer_name)).trim();
    if (!custName) return res.status(400).json({ error: '請填寫客戶姓名' });
    // 客戶編號 optional：trim + strip leading '#'
    const custCode = (customer_code == null ? '' : String(customer_code)).trim().replace(/^#+/, '').slice(0, 20);
    // 服務 chip 至少 1 個，必須係 10 個固定選項 + 蚊燈×N + Others: text
    const svcArr = Array.isArray(services) ? services.filter(isValidLeadService) : [];
    if (svcArr.length === 0) return res.status(400).json({ error: '請選擇至少一項服務' });
    // 隊員 1-3 名，去重複，必須有效 emp_id
    const employees = await loadJSON('employees.json', []);
    const empIdSet = new Set(employees.map(e => e.id));
    let memArr = Array.isArray(members) ? members : [];
    if (memArr.length < 1 || memArr.length > 3) return res.status(400).json({ error: '隊員數量需為 1-3 名' });
    const cleanedMembers = [];
    const seen = new Set();
    for (const m of memArr) {
      const id = parseInt(m && m.emp_id);
      if (!id || !empIdSet.has(id)) return res.status(400).json({ error: '隊員必須為有效員工' });
      if (seen.has(id)) return res.status(400).json({ error: '隊員不可重複' });
      seen.add(id);
      const emp = employees.find(e => e.id === id);
      cleanedMembers.push({ emp_id: id, emp_name: emp ? emp.name : '' });
    }
    const me = employees.find(e => e.id === req.session.user_id);
    const records = await loadJSON(LEAD_FILE, []);
    const nextId = records.length ? Math.max(...records.map(r => r.id)) + 1 : 1;
    const record = {
      id: nextId,
      record_date,
      customer_code: custCode,
      customer_name: custName,
      customer_phone: (customer_phone == null ? '' : String(customer_phone)).trim(),
      customer_address: (customer_address == null ? '' : String(customer_address)).trim(),
      services: svcArr,
      members: cleanedMembers,
      notes: (notes == null ? '' : String(notes)).trim(),
      created_by_emp_id: me ? me.id : null,
      created_by_emp_name: me ? me.name : 'unknown',
      created_at: nowStr()
    };
    records.push(record);
    await saveJSON(LEAD_FILE, records);
    // 通知有「服務銷售」權限嘅管理員（非同步，失敗只 log，唔會影響提交結果）
    notifyLeadSubmitted(record).catch(e => console.error('[tech-leads] 通知失敗：', e && e.message ? e.message : e));
    res.json({ success: true, record });
  } catch (e) {
    res.status(500).json({ success: false, error: '記錄失敗' });
  }
});

// Employee: list own lead records
app.get('/api/tech-leads/records', authRequired('employee'), async (req, res) => {
  const records = await loadJSON(LEAD_FILE, []);
  const myId = req.session.user_id;
  const mine = records.filter(r => r.created_by_emp_id === myId || (r.members || []).some(m => m.emp_id === myId)).sort((a, b) => b.id - a.id);
  res.json(mine);
});

// Employee: delete own lead within 24h
app.delete('/api/tech-leads/records/:id', authRequired('employee'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(401).json({ error: '員工資料不存在' });
    const records = await loadJSON(LEAD_FILE, []);
    const idx = records.findIndex(r => r.id === id);
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    if (records[idx].created_by_emp_id !== emp.id) return res.status(403).json({ success: false, error: '只可以刪除自己記錄的單' });
    const created = new Date((records[idx].created_at || '').replace(' ', 'T') + '+08:00');
    if (isNaN(created.getTime()) || Date.now() - created.getTime() > 24 * 3600 * 1000) {
      return res.status(403).json({ success: false, error: '超過 24 小時，不可刪除，請聯絡管理員' });
    }
    records.splice(idx, 1);
    await saveJSON(LEAD_FILE, records);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// Admin: list all lead records (with year/month filter)
app.get('/api/admin/tech-leads/records', authRequired('admin'), requirePermission('leads'), async (req, res) => {
  const { month, year } = req.query;
  let records = await loadJSON(LEAD_FILE, []);
  if (month) records = records.filter(r => (r.record_date || '').startsWith(`${year || new Date().getFullYear()}-${String(month).padStart(2, '0')}`));
  else if (year) records = records.filter(r => (r.record_date || '').startsWith(String(year)));
  res.json(records.sort((a, b) => b.id - a.id));
});

// Admin: delete any lead record
app.delete('/api/admin/tech-leads/records/:id', authRequired('admin'), requirePermission('leads'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const records = await loadJSON(LEAD_FILE, []);
    const idx = records.findIndex(r => r.id === id);
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    records.splice(idx, 1);
    await saveJSON(LEAD_FILE, records);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// Admin: set sales status on a lead record (服務銷售進度：已查閱/已簽約/不簽約)
const LEAD_SALES_STATUSES = ['已查閱', '已簽約', '不簽約'];
app.put('/api/admin/tech-leads/records/:id/status', authRequired('admin'), requirePermission('leads'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const status = req.body && req.body.status != null ? String(req.body.status).trim() : '';
    if (status && !LEAD_SALES_STATUSES.includes(status)) return res.status(400).json({ success: false, error: '無效狀態' });
    const records = await loadJSON(LEAD_FILE, []);
    const r = records.find(x => x.id === id);
    if (!r) return res.status(404).json({ success: false, error: '記錄不存在' });
    const admins = await loadJSON('admins.json', []);
    const admin = admins.find(a => a.id === req.session.user_id);
    r.sales_status = status || null;
    r.sales_status_at = status ? nowStr() : null;
    r.sales_status_by = status ? ((admin && (admin.display_name || admin.username)) || 'admin') : null;
    await saveJSON(LEAD_FILE, records);
    res.json({ success: true, record: r });
  } catch (e) {
    res.status(500).json({ success: false, error: '更新失敗' });
  }
});

// Admin: export leads to Excel (single sheet)
app.get('/api/admin/tech-leads/export', authRequired('admin'), requirePermission('leads'), async (req, res) => {
  try {
    const { month, year } = req.query;
    const y = year ? parseInt(year) : new Date().getFullYear();
    const m = month ? String(month).padStart(2, '0') : null;
    let records = await loadJSON(LEAD_FILE, []);
    if (m) records = records.filter(r => (r.record_date || '').startsWith(`${y}-${m}`));
    else records = records.filter(r => (r.record_date || '').startsWith(String(y)));
    records.sort((a, b) => b.id - a.id);
    const wb = XLSX.utils.book_new();
    const header = ['記錄編號', '日期', '客戶編號', '隊員', '客戶姓名', '客戶電話', '客戶地址', '服務類型', '備註', '狀態'];
    const rows = records.map(r => {
      const svc = (r.services || []).join('、');
      const svcAll = r.custom_service ? (svc ? svc + '、' + r.custom_service : r.custom_service) : (svc || '—');
      const mem = (r.members || []).map(m => m.emp_name).join('、') || '—';
      const custCode = r.customer_code ? '#' + r.customer_code : '';
      return [r.id, r.record_date, custCode, mem, r.customer_name, r.customer_phone, r.customer_address, svcAll, r.notes, r.sales_status || '未處理'];
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([header, ...rows]), '服務銷售記錄');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="tech_leads_${y}${m ? ('_' + m) : ''}.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).json({ success: false, error: '匯出失敗' });
  }
});

// ===== FLEET (車隊里數記錄) ROUTES =====
// Ported from the standalone Firebase app (biocycle-car-recode) into the platform.
// Data lives in the platform's own storage (Redis / file), so there is ONE login and
// the admin panel can manage vehicles + export everything to Excel.
const FLEET_VEHICLES_FILE = 'fleet_vehicles.json';
const FLEET_TRIPS_FILE    = 'fleet_trips.json';
const FLEET_FUELS_FILE    = 'fleet_fuels.json';
const FLEET_MAINT_FILE    = 'fleet_maintenance.json';
const FLEET_MAINT_TYPES   = ['換機油', '波箱油', '車呔', '冷氣隔', '電池', '剎車皮/碟', '其他保養'];
const FLEET_REPAIRS_FILE  = 'fleet_repairs.json';
const FLEET_REPAIR_TYPES  = ['引擎', '跟車', '底盤', '電氣', '冷氣', '車身/外觀', '保養', '其他'];
const FLEET_FILES = { trip: FLEET_TRIPS_FILE, fuel: FLEET_FUELS_FILE, maintenance: FLEET_MAINT_FILE, repair: FLEET_REPAIRS_FILE };

// ===== WORKTIME (技術員每日工時記錄) ROUTES =====
// Digitised version of the paper "Technician Work Time Report".
// One record per employee per date, with nested job rows. OT is computed server-side.
const WORKTIME_FILE = 'worktime.json';
const FEEDBACK_FILE = 'feedback.json';
const WORKTIME_TYPES = ['PC', 'TC', 'RC', 'BKS', 'BKOD', 'ZOONO', 'GK', 'Bedbug', 'Snake', '送貨', '其他', 'IN2CARE', 'TC INJECTION', '蜂巢移除', 'Cancel', 'Hot Fog'];
const WORKTIME_STATUSES = ['正常上班', '留守公司', '公眾假期', '大假', '病假', '生日假', '其他'];
// 公眾假期／大假／病假／生日假／其他 = 假日狀態（唔使填時間，OT 計 0）
const WORKTIME_LEAVE_STATUSES = ['大假', '病假', '生日假', '其他'];

// ===== 香港公眾假期（政府憲報刊憲日期）=====
// 2026：https://www.info.gov.hk/gia/general/202505/16/P2025051300354.htm
// 2027：https://www.info.gov.hk/gia/general/202605/15/P2026051400304.htm
// ⚠️ 每年年中政府刊憲下一年假期後，要人手加返新一年入嚟
const HK_PUBLIC_HOLIDAYS = {
  '2026': {
    '01-01': '元旦', '02-17': '農曆年初一', '02-18': '農曆年初二', '02-19': '農曆年初三',
    '04-03': '耶穌受難節', '04-04': '耶穌受難節翌日', '04-06': '清明節翌日', '04-07': '復活節星期一翌日',
    '05-01': '勞動節', '05-25': '佛誕翌日', '06-19': '端午節', '07-01': '香港特別行政區成立紀念日',
    '09-26': '中秋節翌日', '10-01': '國慶日', '10-19': '重陽節翌日', '12-25': '聖誕節', '12-26': '聖誕節後第一個周日'
  },
  '2027': {
    '01-01': '元旦', '02-06': '農曆年初一', '02-08': '農曆年初三', '02-09': '農曆年初四（補假）',
    '03-26': '耶穌受難節', '03-27': '耶穌受難節翌日', '03-29': '復活節星期一',
    '04-05': '清明節', '05-01': '勞動節', '05-13': '佛誕', '06-09': '端午節',
    '07-01': '香港特別行政區成立紀念日', '09-16': '中秋節翌日', '10-01': '國慶日', '10-08': '重陽節',
    '12-25': '聖誕節', '12-27': '聖誕節後第一個周日'
  }
};
function hkPublicHolidayName(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return null;
  const y = HK_PUBLIC_HOLIDAYS[dateStr.slice(0, 4)];
  if (!y) return null;
  return y[dateStr.slice(5)] || null;
}
const WORKTIME_EDIT_DAYS = 30; // technicians may edit/delete own record within 30 days (past or future)
const WORKTIME_NIGHT_CUT = 20 * 60; // 20:00 後嘅 OT 係另一價錢，OT 由此分界拆做日間 OT / 深夜 OT
const WORKTIME_TECH_LEVELS = ['junior', 'senior', 'supervisor', 'OPM', 'D.supervisor']; // 隊員名單顯示技術員體系職級（初級/高級技術員、技術員主管/經理/副主管）；行政/高層(AAM/DGM/GM)唔顯示

// Parse "HH:MM" -> minutes since midnight, or null if invalid.
function parseHM(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10), min = parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

// Parse "YYYY-MM-DD" as a UTC midnight Date (timezone-independent). Returns null if invalid.
function parseDateUTC(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return isNaN(d.getTime()) ? null : d;
}

// Standard working hours for a date. Mon-Fri = 10h, Sat = 5h, Sunday = null (rest day, no entry).
// Uses UTC parsing so the weekday is correct regardless of the server's timezone (Railway runs UTC).
function worktimeStandardHours(dateStr) {
  const d = parseDateUTC(dateStr);
  if (!d) return 10;
  const dow = d.getUTCDay(); // 0=Sun
  if (dow === 0) return null;
  if (dow === 6) return 5;
  return 10;
}

// Compute OT. Base = schedule_in + standard (late arrival does NOT reduce OT).
// Public holiday: all worked hours count as OT (standard = 0). Leave days: 0.
// night_recovery（開夜番晏）：琴晚夜急單遲收，今日提早收工 — OT 提早由 18:00 起計；
// 用 min() 只會縮短標準窗口（平日 20:00 → 18:00），星期六 5h 等短日子唔會被拉長。
// 深夜加成分界（WORKTIME_NIGHT_CUT 20:00）照舊不變。
function computeWorktimeOt({ day_status, date, schedule_in, actual_in, off_time, night_recovery }) {
  const zero = { total_duty_hours: 0, standard_hours: 0, ot_hours: 0, ot_evening_hours: 0, ot_night_hours: 0 };
  if (WORKTIME_LEAVE_STATUSES.includes(day_status)) return zero;
  // 公眾假期自動判斷：當日係香港公眾假期，就算記錄仲係正常上班/留守公司（舊記錄），都照公眾假期邏輯計
  if ((day_status === '正常上班' || day_status === '留守公司') && hkPublicHolidayName(date)) day_status = '公眾假期';
  const std = worktimeStandardHours(date);
  if (std === null) return zero; // Sunday
  // OT 以 15 分鐘為一單位（員工入時間必為 15 分鐘位：18:00/18:15/18:30/18:45）
  const snap15 = m => Math.round(m / 15) * 15;
  const qh = m => snap15(m) / 60; // 精確 0.25h 單位
  // OT 由 20:00 分界拆做日間 OT(20:00 前) 與深夜 OT(20:00 後，另一價錢)
  const split = (otMin, effStart, off) => {
    const nightStart = Math.max(effStart, WORKTIME_NIGHT_CUT);
    const nightMin = Math.max(0, off - nightStart);
    const eveningMin = otMin - nightMin;
    return { ot_evening_hours: qh(eveningMin), ot_night_hours: qh(nightMin) };
  };
  if (day_status === '公眾假期') {
    const a = parseHM(actual_in), o = parseHM(off_time);
    if (a == null || o == null) return zero;
    let off = o; if (off < a) off += 1440;
    const totalMin = off - a;
    const total = qh(totalMin);
    const splitOt = split(totalMin, a, off);
    return { total_duty_hours: total, standard_hours: 0, ot_hours: total, ...splitOt };
  }
  // normal
  const s = parseHM(schedule_in), o = parseHM(off_time);
  if (s == null || o == null) return { total_duty_hours: 0, standard_hours: std, ot_hours: 0, ot_evening_hours: 0, ot_night_hours: 0 };
  let off = o; if (off < s) off += 1440; // crossed midnight
  const a = parseHM(actual_in);
  const actualStart = (a == null) ? s : a;
  let standardEnd = s + std * 60;
  if (night_recovery) standardEnd = Math.min(standardEnd, 18 * 60); // 開夜番晏：OT 由 18:00 起計
  // OT = worked hours outside the standard window. If they start after the standard end
  // (e.g. a 22:00 night shift), count from their actual start, not the 19:00 standard end.
  const effStart = Math.max(standardEnd, actualStart);
  const otMin = snap15(Math.max(0, off - effStart)); // OT 跟 15 分鐘單位
  let totalMin = off - actualStart;
  if (totalMin < 0) totalMin = 0;
  const splitOt = split(otMin, effStart, off);
  // 總當值(total_duty_hours)按實際時間計（唔跟 15 分鐘）；OT 才跟 15 分鐘單位
  const totalDuty = Math.round((totalMin / 60) * 10) / 10;
  return { total_duty_hours: totalDuty, standard_hours: std, ot_hours: qh(otMin), ...splitOt };
}

// True if the work date is within the editable window (today or up to WORKTIME_EDIT_DAYS days ago).
function withinWorktimeWindow(dateStr) {
  const d = parseDateUTC(dateStr);
  const t = parseDateUTC(todayHK());
  if (!d || !t) return false;
  const diffDays = Math.floor((t - d) / 86400000);
  return Math.abs(diffDays) <= WORKTIME_EDIT_DAYS;
}

// 舊記錄（未有夜 OT 分界前）補算 ot_evening_hours / ot_night_hours，避免升級後顯示錯誤。
function ensureWorktimeOtSplit(rec) {
  if (rec == null) return rec;
  if (typeof rec.ot_night_hours === 'number' && typeof rec.ot_evening_hours === 'number') return rec;
  const ot = computeWorktimeOt({ day_status: rec.day_status, date: rec.date, schedule_in: rec.schedule_in, actual_in: rec.actual_in, off_time: rec.off_time, night_recovery: rec.night_recovery === true });
  return { ...rec, ot_hours: ot.ot_hours, ot_evening_hours: ot.ot_evening_hours, ot_night_hours: ot.ot_night_hours, total_duty_hours: ot.total_duty_hours, standard_hours: ot.standard_hours };
}

// ===== OT 出糧設定 =====
// 各職級 OT 時薪：normal = 20:00 前 (Normal Hours)；special = 20:00 後 (Special Hours)
const OT_RATES = {
  'P.junior':     { normal: 60, special: 66 }, // 見習技術員 (舊 e)
  junior:       { normal: 70, special: 81 }, // 初級技術員
  'P.senior':     { normal: 70, special: 81 }, // 見習高級技術員 (舊 f)
  senior:       { normal: 80, special: 88 }, // 高級技術員
  'PD.supervisor': { normal: 80, special: 88 }, // 見習技術員副主管 (舊 h)
  'D.supervisor': { normal: 85, special: 94 }, // 技術員副主管 (舊 d)
  'P.supervisor': { normal: 85, special: 94 }, // 見習技術員主管 (舊 i)
  supervisor:   { normal: 88, special: 97 }, // 技術員主管
  // 舊 key 過渡 alias（deploy↔搬數據空窗；搬完員工後員工唔再喺呢啲 key，無害）
  d: { normal: 85, special: 94 },
  e: { normal: 60, special: 66 },
  f: { normal: 70, special: 81 },
  h: { normal: 80, special: 88 },
  i: { normal: 85, special: 94 },
};
// 管理層職級：不計算 OT 出糧（AAM / OPM / DGM / GM）
const OT_EXCLUDE_LEVELS = new Set(['AAM', 'OPM', 'DGM', 'GM']);
// Extra % 加成：按當月 Total OT 小時分層（參考 OT 津貼表）
function otExtraPct(totalHours) {
  if (totalHours >= 75) return 0.20;
  if (totalHours >= 65) return 0.14;
  if (totalHours >= 55) return 0.10;
  if (totalHours >= 45) return 0.07;
  if (totalHours >= 35) return 0.05;
  return 0;
}

// 計算指定月份 (YYYY-MM) 嘅全員 OT 出糧報表。
// Normal Hours = ot_evening_hours (20:00 前)；Special Hours = ot_night_hours (20:00 後)。
// ===== 夜急單津貼（2026-09-18）=====
// 晚上 8 時後急單：每張單 $300，由當日做嗰張單嘅隊員平分（1 人=$300、2 人=$150/人…）。
// 純加項：唔影響 OT 計算（OT 照計）。聚合 key = 日期+單號（防止唔同月份重複單號撞埋）。
// ===== 夜急單批准（2026-09-22）=====
// 夜急單津貼要 admin 批准先計入月度 OT 出糧表。決定集中存 night_job_approvals.json，
// key = 'date|client_no'；冇決定 = 待批准（pending）。舊記錄（功能上線前）一次性自動批准。
const NIGHT_JOB_ALLOWANCE = 300;
const NIGHT_APPROVALS_FILE = 'night_job_approvals.json';
// 功能上線日：呢日之前建立嘅記錄先會喺遷移時自動批准；上線後（含當日）新提交一律 pending
const NIGHT_MIGRATE_CUTOFF = '2026-09-22';
async function loadNightDecisions() {
  let d = await loadJSON(NIGHT_APPROVALS_FILE, {});
  if (!d || typeof d !== 'object' || Array.isArray(d)) d = {};
  if (d.__migrated !== true) {
    // 一次性遷移：功能上線前已存在嘅夜急單自動批准，免得舊津貼喺出糧表突然消失。
    // ⚠️ 只批「上線日前建立」嘅記錄——上線後（含當日）新提交嘅一律 pending 等 admin 批。
    const recs = await loadJSON(WORKTIME_FILE, []);
    let n = 0;
    for (const r of recs) {
      if (!r || !Array.isArray(r.jobs)) continue;
      const created = String(r.created_at || r.updated_at || '').slice(0, 10).replace('T', ' ');
      if (created >= NIGHT_MIGRATE_CUTOFF) continue;
      for (const j of r.jobs) {
        if (!j || !j.night_allowance) continue;
        const key = (r.date || '') + '|' + String(j.client_no || '');
        if (!d[key]) {
          d[key] = { status: 'approved', auto: true, by: 'system', by_name: '系統（功能上線前舊記錄自動批准）', at: nowStr() };
          n++;
        }
      }
    }
    d.__migrated = true;
    await saveJSON(NIGHT_APPROVALS_FILE, d);
    console.log('[night-jobs] 遷移完成：自動批准 ' + n + ' 張上線前舊夜急單');
  }
  return d;
}
function nightJobKey(date, clientNo) { return (date || '') + '|' + String(clientNo == null ? '' : clientNo); }

function calcNightAllowance(records, decisions) {
  const byKey = new Map();
  for (const r of records) {
    for (const j of (r.jobs || [])) {
      if (!j.night_allowance) continue;
      const key = nightJobKey(r.date, j.client_no);
      const dec = decisions && decisions[key];
      if (!dec || dec.status !== 'approved') continue; // ⭐ 未批准（或被拒絕）唔計入出糧表
      if (!byKey.has(key)) byKey.set(key, { date: r.date, client_no: j.client_no, emps: new Map() });
      byKey.get(key).emps.set(r.emp_id, { emp_id: r.emp_id, emp_number: r.emp_number, emp_name: r.emp_name });
    }
  }
  const perEmp = new Map();
  for (const g of byKey.values()) {
    const heads = g.emps.size;
    const share = Math.round((NIGHT_JOB_ALLOWANCE / heads) * 100) / 100;
    const dec = (decisions && decisions[nightJobKey(g.date, g.client_no)]) || {};
    for (const [empId] of g.emps) {
      if (!perEmp.has(empId)) perEmp.set(empId, { items: [], total: 0 });
      const p = perEmp.get(empId);
      p.items.push({ date: g.date, client_no: g.client_no, heads, share, approved_by: (dec.by_name || '—'), approved_at: String(dec.at || '').slice(0, 10) });
      p.total = Math.round((p.total + share) * 100) / 100;
    }
  }
  for (const p of perEmp.values()) p.items.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  return perEmp;
}

// 夜急單批准總覽（admin 頁頂用）：所有出現過嘅夜急單 key + 現時狀態
function buildNightJobOverview(records, decisions) {
  const byKey = new Map();
  for (const r of records) {
    for (const j of (r.jobs || [])) {
      if (!j || !j.night_allowance) continue;
      const key = nightJobKey(r.date, j.client_no);
      if (!byKey.has(key)) byKey.set(key, { date: r.date, client_no: j.client_no, members: new Map() });
      byKey.get(key).members.set(r.emp_id, ((r.emp_number || '') + ' ' + (r.emp_name || '')).trim());
    }
  }
  const items = [];
  for (const [key, g] of byKey) {
    const dec = (decisions && decisions[key]) || null;
    const heads = g.members.size;
    const share = Math.round((NIGHT_JOB_ALLOWANCE / heads) * 100) / 100;
    items.push({
      key, date: g.date, client_no: g.client_no, heads, share, total: NIGHT_JOB_ALLOWANCE,
      members: [...g.members.values()],
      status: dec && (dec.status === 'approved' || dec.status === 'rejected') ? dec.status : 'pending',
      auto: !!(dec && dec.auto),
      decided_by: dec ? (dec.by_name || dec.by || '') : '',
      decided_at: dec ? (dec.at || '') : ''
    });
  }
  const rank = { pending: 0, approved: 1, rejected: 2 };
  items.sort((a, b) => (rank[a.status] - rank[b.status]) || (b.date || '').localeCompare(a.date || ''));
  return items;
}

async function buildMonthlyOt(month) {
  const prefix = month + '-';
  const all = (await loadJSON(WORKTIME_FILE, [])).map(ensureWorktimeOtSplit).filter(r => (r.date || '').startsWith(prefix));
  const employees = await loadJSON('employees.json', []);
  const jobLevels = await getJobLevels();
  const labelOf = k => (jobLevels.find(l => l.key === k) || {}).label || k;
  const dowName = ['日', '一', '二', '三', '四', '五', '六'];
  const decisions = await loadNightDecisions();
  const naMap = calcNightAllowance(all, decisions); // 夜急單津貼（純加項，OT 照計；只計已批准）
  const reports = [];
  for (const e of employees) {
    if (OT_EXCLUDE_LEVELS.has(e.level)) continue;       // 管理層跳過
    const rate = OT_RATES[e.level];
    if (!rate) continue;                                // 無 rate 職級跳過
    const recs = all.filter(r => r.emp_id === e.id).sort((x, y) => (x.date < y.date ? -1 : 1));
    const days = [];
    let tNormal = 0, tSpecial = 0, gross = 0;
    for (const r of recs) {
      const d = parseDateUTC(r.date);
      if (!d || d.getUTCDay() === 0) continue;          // 週日休息日，無 OT
      const normal = r.ot_evening_hours || 0;
      const special = r.ot_night_hours || 0;
      const dayTotal = normal * rate.normal + special * rate.special;
      tNormal += normal; tSpecial += special; gross += dayTotal;
      days.push({
        date: r.date,
        dow: dowName[d.getUTCDay()],
        from: r.schedule_in || (r.actual_in || '—'),
        to: r.off_time || '—',
        status: (r.day_status || '') + (r.day_status === '公眾假期' && r.holiday_work ? '（開工）' : ''),
        normal_hours: Math.round(normal * 100) / 100,
        normal_rate: rate.normal,
        special_hours: Math.round(special * 100) / 100,
        special_rate: rate.special,
        day_total: Math.round(dayTotal * 100) / 100
      });
    }
    const totalHours = Math.round((tNormal + tSpecial) * 100) / 100;
    const pct = otExtraPct(totalHours);
    const extra = Math.round(gross * pct * 100) / 100;
    const totalHkd = Math.round((gross + extra) * 100) / 100;
    reports.push({
      emp_id: e.id, emp_number: e.emp_number, emp_name: e.name,
      level: e.level, level_label: labelOf(e.level),
      days,
      total_normal_hours: Math.round(tNormal * 100) / 100,
      total_special_hours: Math.round(tSpecial * 100) / 100,
      total_hours: totalHours,
      gross_ot_hkd: Math.round(gross * 100) / 100,
      extra_pct: pct, extra_ot_hkd: extra, total_ot_hkd: totalHkd,
      night_allowance_hkd: (naMap.get(e.id) || { total: 0 }).total,
      night_allowance_items: (naMap.get(e.id) || { items: [] }).items
    });
  }
  reports.sort((a, b) => (a.emp_number || '').localeCompare(b.emp_number || ''));
  return reports;
}

function fleetNextId(rows) { return rows.length ? Math.max(...rows.map(r => r.id || 0)) + 1 : 1; }
function fleetIsOut(trips, plate) { return trips.some(t => t.plate === plate && t.end_mileage == null); }
function fleetActiveTrip(trips, plate) { return trips.find(t => t.plate === plate && t.end_mileage == null) || null; }
function fleetLastMileage(trips, fuels, plate) {
  // 用「最近一條有里程嘅記錄」而唔係全歷史 MAX，
  // 避免舊嘅高值記錄（如誤輸入）或換錶後嘅新低值污染「上次里程」顯示。
  const recs = [];
  for (const t of trips) {
    if (t.plate !== plate) continue;
    const m = t.end_mileage != null ? t.end_mileage : (t.start_mileage != null ? t.start_mileage : null);
    if (m != null) recs.push({ date: t.date || '', id: t.id || 0, mileage: m });
  }
  for (const f of fuels) {
    if (f.plate === plate && f.mileage != null) recs.push({ date: f.date || '', id: f.id || 0, mileage: f.mileage });
  }
  if (recs.length === 0) return 0;
  recs.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.id - a.id));
  return recs[0].mileage;
}
function todayHK() { return new Date(Date.now() + 8 * 3600000).toISOString().substring(0, 10); }
function validMileage(v) { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 1000000; }
function validMoney(v) { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 10000000; }

// Employee: vehicle list with live status (出車中 / 停泊中), today's km, last known mileage
app.get('/api/fleet/vehicles', authRequired('employee'), async (req, res) => {
  const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
  const trips = await loadJSON(FLEET_TRIPS_FILE, []);
  const fuels = await loadJSON(FLEET_FUELS_FILE, []);
  const today = todayHK();
  const list = vehicles.map(v => {
    const active = fleetActiveTrip(trips, v.plate);
    const todayKm = trips
      .filter(t => t.plate === v.plate && t.date === today && t.daily_mileage != null)
      .reduce((s, t) => s + (t.daily_mileage || 0), 0);
    return {
      id: v.id, plate: v.plate, alias: v.alias || '',
      is_out: !!active,
      active_trip_id: active ? active.id : null,
      active_employee: active ? (active.emp_name || '') : '',
      today_km: todayKm,
      last_mileage: fleetLastMileage(trips, fuels, v.plate)
    };
  });
  res.json({ success: true, vehicles: list, today, maintenanceTypes: FLEET_MAINT_TYPES, repairTypes: FLEET_REPAIR_TYPES });
});

// Employee: single vehicle detail (+ per-vehicle fuel-cost-per-km card)
app.get('/api/fleet/vehicles/:plate', authRequired('employee'), async (req, res) => {
  const plate = req.params.plate;
  const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
  const v = vehicles.find(x => x.plate === plate);
  if (!v) return res.status(404).json({ success: false, error: '車輛不存在' });
  const trips = await loadJSON(FLEET_TRIPS_FILE, []);
  const fuels = await loadJSON(FLEET_FUELS_FILE, []);
  const maint = await loadJSON(FLEET_MAINT_FILE, []);
  const repairs = await loadJSON(FLEET_REPAIRS_FILE, []);
  const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '') || (b.id - a.id);
  const vTrips = trips.filter(t => t.plate === plate).sort(byDateDesc);
  const vFuels = fuels.filter(f => f.plate === plate).sort(byDateDesc);
  const vMaint = maint.filter(m => m.plate === plate).sort(byDateDesc);
  const vRepairs = repairs.filter(r => r.plate === plate).sort(byDateDesc);
  const totalFuelCost = vFuels.reduce((s, f) => s + (f.total_cost || 0), 0);
  const totalKm = vTrips.filter(t => t.daily_mileage != null).reduce((s, t) => s + (t.daily_mileage || 0), 0);
  const active = fleetActiveTrip(trips, plate);
  res.json({
    success: true,
    vehicle: {
      id: v.id, plate: v.plate, alias: v.alias || '',
      is_out: !!active,
      active_trip: active,
      last_mileage: fleetLastMileage(trips, fuels, plate)
    },
    trips: vTrips.slice(0, 80),
    fuels: vFuels.slice(0, 80),
    maintenance: vMaint.slice(0, 80),
    repairs: vRepairs.slice(0, 80),
    stats: {
      total_km: totalKm,
      trip_count: vTrips.length,
      fuel_cost: totalFuelCost,
      cost_per_km: totalKm > 0 ? Math.round((totalFuelCost / totalKm) * 100) / 100 : 0
    },
    maintenanceTypes: FLEET_MAINT_TYPES,
    repairTypes: FLEET_REPAIR_TYPES
  });
});

// Employee: 出車
app.post('/api/fleet/trips', authRequired('employee'), async (req, res) => {
  try {
    const { plate, start_mileage, note } = req.body || {};
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: '員工資料不存在' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    if (!vehicles.find(v => v.plate === plate)) return res.status(400).json({ success: false, error: '車輛不存在' });
    if (!validMileage(start_mileage)) return res.status(400).json({ success: false, error: '請輸入有效起始里數' });
    const trips = await loadJSON(FLEET_TRIPS_FILE, []);
    if (fleetActiveTrip(trips, plate)) return res.status(400).json({ success: false, error: '呢架車仲未返回，唔可以再出車' });
    const record = {
      id: fleetNextId(trips),
      plate,
      employee_id: me.id,
      emp_number: me.emp_number || '',
      emp_name: me.name || '',
      date: todayHK(),
      start_mileage: Number(start_mileage),
      end_mileage: null,
      daily_mileage: null,
      note: (note == null ? '' : String(note)).trim().slice(0, 200),
      created_by_emp_id: me.id,
      created_at: nowStr()
    };
    trips.push(record);
    await saveJSON(FLEET_TRIPS_FILE, trips);
    res.json({ success: true, record });
  } catch (e) { res.status(500).json({ success: false, error: '記錄失敗' }); }
});

// Employee: 返回 (anyone may close an open trip, matching the old app's behaviour)
app.put('/api/fleet/trips/:id/return', authRequired('employee'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const em = Number((req.body || {}).end_mileage);
    if (!validMileage(em)) return res.status(400).json({ success: false, error: '請輸入有效返回里數' });
    const trips = await loadJSON(FLEET_TRIPS_FILE, []);
    const idx = trips.findIndex(t => t.id === id);
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    if (trips[idx].end_mileage != null) return res.status(400).json({ success: false, error: '呢趟車已經返回咗' });
    if (em < trips[idx].start_mileage) return res.status(400).json({ success: false, error: '返回里數唔可以細過出車里數' });
    trips[idx].end_mileage = em;
    trips[idx].daily_mileage = em - trips[idx].start_mileage;
    await saveJSON(FLEET_TRIPS_FILE, trips);
    res.json({ success: true, record: trips[idx] });
  } catch (e) { res.status(500).json({ success: false, error: '更新失敗' }); }
});

// Employee: 入油
app.post('/api/fleet/fuels', authRequired('employee'), async (req, res) => {
  try {
    const { plate, mileage, liters, price_per_liter, total_cost } = req.body || {};
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: '員工資料不存在' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    if (!vehicles.find(v => v.plate === plate)) return res.status(400).json({ success: false, error: '車輛不存在' });
    if (mileage != null && mileage !== '' && !validMileage(mileage)) return res.status(400).json({ success: false, error: '里數格式唔正確' });
    if (!validMoney(total_cost) || Number(total_cost) <= 0) return res.status(400).json({ success: false, error: '請輸入有效油費' });
    if (liters != null && liters !== '' && !validMoney(liters)) return res.status(400).json({ success: false, error: '入油量格式唔正確' });
    if (price_per_liter != null && price_per_liter !== '' && !validMoney(price_per_liter)) return res.status(400).json({ success: false, error: '單價格式唔正確' });
    const fuels = await loadJSON(FLEET_FUELS_FILE, []);
    const record = {
      id: fleetNextId(fuels),
      plate,
      employee_id: me.id,
      emp_number: me.emp_number || '',
      emp_name: me.name || '',
      date: todayHK(),
      mileage: (mileage == null || mileage === '') ? null : Number(mileage),
      liters: (liters == null || liters === '') ? null : Number(liters),
      price_per_liter: (price_per_liter == null || price_per_liter === '') ? null : Number(price_per_liter),
      total_cost: Number(total_cost),
      created_by_emp_id: me.id,
      created_at: nowStr()
    };
    fuels.push(record);
    await saveJSON(FLEET_FUELS_FILE, fuels);
    res.json({ success: true, record });
  } catch (e) { res.status(500).json({ success: false, error: '記錄失敗' }); }
});

// Employee: 保養
app.post('/api/fleet/maintenance', authRequired('employee'), async (req, res) => {
  try {
    const { plate, type, mileage, note } = req.body || {};
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: '員工資料不存在' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    if (!vehicles.find(v => v.plate === plate)) return res.status(400).json({ success: false, error: '車輛不存在' });
    if (!FLEET_MAINT_TYPES.includes(type)) return res.status(400).json({ success: false, error: '請選擇保養類型' });
    if (mileage != null && mileage !== '' && !validMileage(mileage)) return res.status(400).json({ success: false, error: '里數格式唔正確' });
    const maint = await loadJSON(FLEET_MAINT_FILE, []);
    const record = {
      id: fleetNextId(maint),
      plate,
      employee_id: me.id,
      emp_number: me.emp_number || '',
      emp_name: me.name || '',
      date: todayHK(),
      type,
      mileage: (mileage == null || mileage === '') ? null : Number(mileage),
      note: (note == null ? '' : String(note)).trim().slice(0, 200),
      created_by_emp_id: me.id,
      created_at: nowStr()
    };
    maint.push(record);
    await saveJSON(FLEET_MAINT_FILE, maint);
    res.json({ success: true, record });
  } catch (e) { res.status(500).json({ success: false, error: '記錄失敗' }); }
});

// Employee: 維修 (car sent out for repair, no in/out mileage logic needed)
app.post('/api/fleet/repairs', authRequired('employee'), async (req, res) => {
  try {
    const { plate, type, mileage, location, note } = req.body || {};
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: '員工資料不存在' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    if (!vehicles.find(v => v.plate === plate)) return res.status(400).json({ success: false, error: '車輛不存在' });
    if (!FLEET_REPAIR_TYPES.includes(type)) return res.status(400).json({ success: false, error: '請選擇維修類型' });
    if (mileage != null && mileage !== '' && !validMileage(mileage)) return res.status(400).json({ success: false, error: '里數格式唔正確' });
    const repairs = await loadJSON(FLEET_REPAIRS_FILE, []);
    const record = {
      id: fleetNextId(repairs),
      plate,
      employee_id: me.id,
      emp_number: me.emp_number || '',
      emp_name: me.name || '',
      date: todayHK(),
      type,
      mileage: (mileage == null || mileage === '') ? null : Number(mileage),
      location: (location == null ? '' : String(location)).trim().slice(0, 120),
      note: (note == null ? '' : String(note)).trim().slice(0, 200),
      created_by_emp_id: me.id,
      created_at: nowStr()
    };
    repairs.push(record);
    await saveJSON(FLEET_REPAIRS_FILE, repairs);
    res.json({ success: true, record });
  } catch (e) { res.status(500).json({ success: false, error: '記錄失敗' }); }
});

// Employee: combined record feed (fleet data is shared company data, so everyone can browse it)
app.get('/api/fleet/records', authRequired('employee'), async (req, res) => {
  const { plate, month, type } = req.query;
  const trips = await loadJSON(FLEET_TRIPS_FILE, []);
  const fuels = await loadJSON(FLEET_FUELS_FILE, []);
  const maint = await loadJSON(FLEET_MAINT_FILE, []);
  const repairs = await loadJSON(FLEET_REPAIRS_FILE, []);
  let rows = [
    ...trips.map(r => ({ ...r, rec_type: 'trip' })),
    ...fuels.map(r => ({ ...r, rec_type: 'fuel' })),
    ...maint.map(r => ({ ...r, rec_type: 'maintenance' })),
    ...repairs.map(r => ({ ...r, rec_type: 'repair' }))
  ];
  if (plate) rows = rows.filter(r => r.plate === plate);
  if (month) rows = rows.filter(r => (r.date || '').startsWith(String(month)));
  if (type && FLEET_FILES[type]) rows = rows.filter(r => r.rec_type === type);
  rows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.id - a.id));
  res.json({ success: true, records: rows.slice(0, 400), total: rows.length });
});

// Employee: delete own record within 24h
app.delete('/api/fleet/records/:type/:id', authRequired('employee'), async (req, res) => {
  try {
    const file = FLEET_FILES[req.params.type];
    if (!file) return res.status(400).json({ success: false, error: '記錄類型唔正確' });
    const rows = await loadJSON(file, []);
    const idx = rows.findIndex(r => r.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    if (rows[idx].created_by_emp_id !== req.session.user_id) return res.status(403).json({ success: false, error: '只可以刪除自己嘅記錄' });
    const created = new Date((rows[idx].created_at || '').replace(' ', 'T') + '+08:00');
    if (isNaN(created.getTime()) || Date.now() - created.getTime() > 24 * 3600 * 1000) {
      return res.status(403).json({ success: false, error: '超過 24 小時，唔可以刪除，請聯絡管理員' });
    }
    rows.splice(idx, 1);
    await saveJSON(file, rows);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: '刪除失敗' }); }
});

// Admin: vehicle list
app.get('/api/admin/fleet/vehicles', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
  const trips = await loadJSON(FLEET_TRIPS_FILE, []);
  const fuels = await loadJSON(FLEET_FUELS_FILE, []);
  const maint = await loadJSON(FLEET_MAINT_FILE, []);
  const repairs = await loadJSON(FLEET_REPAIRS_FILE, []);
  const list = vehicles.map(v => ({
    ...v,
    is_out: fleetIsOut(trips, v.plate),
    last_mileage: fleetLastMileage(trips, fuels, v.plate),
    trip_count: trips.filter(t => t.plate === v.plate).length,
    fuel_count: fuels.filter(f => f.plate === v.plate).length,
    maint_count: maint.filter(m => m.plate === v.plate).length,
    repair_count: repairs.filter(r => r.plate === v.plate).length
  }));
  res.json({ success: true, vehicles: list });
});

// Admin: add vehicle
app.post('/api/admin/fleet/vehicles', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const plate = ((req.body || {}).plate || '').trim().toUpperCase();
    const alias = ((req.body || {}).alias || '').trim();
    if (!plate) return res.status(400).json({ success: false, error: '請輸入車牌' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    if (vehicles.some(v => v.plate.toUpperCase() === plate)) return res.status(400).json({ success: false, error: '呢個車牌已經存在' });
    const v = { id: vehicles.length ? Math.max(...vehicles.map(x => x.id)) + 1 : 1, plate, alias };
    vehicles.push(v);
    await saveJSON(FLEET_VEHICLES_FILE, vehicles);
    res.json({ success: true, vehicle: v });
  } catch (e) { res.status(500).json({ success: false, error: '新增失敗' }); }
});

// Admin: edit vehicle (alias only; plate rename is intentionally not supported to protect history)
app.put('/api/admin/fleet/vehicles/:id', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    const idx = vehicles.findIndex(v => v.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '車輛不存在' });
    vehicles[idx].alias = ((req.body || {}).alias || '').trim();
    await saveJSON(FLEET_VEHICLES_FILE, vehicles);
    res.json({ success: true, vehicle: vehicles[idx] });
  } catch (e) { res.status(500).json({ success: false, error: '更新失敗' }); }
});

// Admin: delete vehicle (blocked while it still has records)
app.delete('/api/admin/fleet/vehicles/:id', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    const idx = vehicles.findIndex(v => v.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '車輛不存在' });
    const plate = vehicles[idx].plate;
    const trips = await loadJSON(FLEET_TRIPS_FILE, []);
    const fuels = await loadJSON(FLEET_FUELS_FILE, []);
    const maint = await loadJSON(FLEET_MAINT_FILE, []);
    const used = trips.filter(t => t.plate === plate).length + fuels.filter(f => f.plate === plate).length + maint.filter(m => m.plate === plate).length;
    if (used > 0) return res.status(400).json({ success: false, error: `呢架車有 ${used} 條記錄，唔可以刪除` });
    vehicles.splice(idx, 1);
    await saveJSON(FLEET_VEHICLES_FILE, vehicles);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: '刪除失敗' }); }
});

// Admin: all records with filters
app.get('/api/admin/fleet/records', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  const { plate, month, type, emp } = req.query;
  const trips = await loadJSON(FLEET_TRIPS_FILE, []);
  const fuels = await loadJSON(FLEET_FUELS_FILE, []);
  const maint = await loadJSON(FLEET_MAINT_FILE, []);
  const repairs = await loadJSON(FLEET_REPAIRS_FILE, []);
  let rows = [
    ...trips.map(r => ({ ...r, rec_type: 'trip' })),
    ...fuels.map(r => ({ ...r, rec_type: 'fuel' })),
    ...maint.map(r => ({ ...r, rec_type: 'maintenance' })),
    ...repairs.map(r => ({ ...r, rec_type: 'repair' }))
  ];
  if (plate) rows = rows.filter(r => r.plate === plate);
  if (month) rows = rows.filter(r => (r.date || '').startsWith(String(month)));
  if (type && FLEET_FILES[type]) rows = rows.filter(r => r.rec_type === type);
  if (emp) {
    const q = String(emp).trim().toLowerCase();
    rows = rows.filter(r => (r.emp_name || '').toLowerCase().includes(q) || (r.emp_number || '').toLowerCase().includes(q));
  }
  rows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.id - a.id));
  res.json({ success: true, records: rows, total: rows.length });
});

// Admin: 車輛月報（每架車每月 總里數/出車次/入油次/油費/升數/每km油費/保養維修次）
app.get('/api/admin/fleet/monthly-report', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const month = (req.query.month || '').toString().trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '請提供月份 (YYYY-MM)' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    const trips = (await loadJSON(FLEET_TRIPS_FILE, [])).filter(r => (r.date || '').startsWith(month) && r.end_mileage != null);
    const fuels = (await loadJSON(FLEET_FUELS_FILE, [])).filter(r => (r.date || '').startsWith(month));
    const maint = (await loadJSON(FLEET_MAINT_FILE, [])).filter(r => (r.date || '').startsWith(month));
    const repairs = (await loadJSON(FLEET_REPAIRS_FILE, [])).filter(r => (r.date || '').startsWith(month));
    const map = {};
    for (const v of vehicles) map[v.plate] = { plate: v.plate, alias: v.alias || '', km: 0, trips: 0, fuels: 0, liters: 0, fuelCost: 0, maint: 0, repairs: 0 };
    for (const t of trips) { const m = map[t.plate]; if (m) { m.km += (t.daily_mileage || 0); m.trips++; } }
    for (const f of fuels) { const m = map[f.plate]; if (m) { m.fuels++; m.liters += (f.liters || 0); m.fuelCost += (f.total_cost || 0); } }
    for (const x of maint) { const m = map[x.plate]; if (m) m.maint++; }
    for (const x of repairs) { const m = map[x.plate]; if (m) m.repairs++; }
    const rows = vehicles.map(v => {
      const m = map[v.plate];
      return { plate: v.plate, alias: v.alias || '', km: Math.round(m.km * 10) / 10, trips: m.trips, fuels: m.fuels, liters: Math.round(m.liters * 10) / 10, fuelCost: Math.round(m.fuelCost * 100) / 100, maint: m.maint, repairs: m.repairs, costPerKm: m.km > 0 ? Math.round((m.fuelCost / m.km) * 100) / 100 : 0 };
    });
    res.json({ success: true, month, rows });
  } catch (e) { res.status(500).json({ success: false, error: '月報失敗' }); }
});

// Admin: 車輛月報匯出 Excel（同一計法，出 xlsx 檔）
app.get('/api/admin/fleet/monthly-report/export', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const month = (req.query.month || '').toString().trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '請提供月份 (YYYY-MM)' });
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    const trips = (await loadJSON(FLEET_TRIPS_FILE, [])).filter(r => (r.date || '').startsWith(month) && r.end_mileage != null);
    const fuels = (await loadJSON(FLEET_FUELS_FILE, [])).filter(r => (r.date || '').startsWith(month));
    const maint = (await loadJSON(FLEET_MAINT_FILE, [])).filter(r => (r.date || '').startsWith(month));
    const repairs = (await loadJSON(FLEET_REPAIRS_FILE, [])).filter(r => (r.date || '').startsWith(month));
    const map = {};
    for (const v of vehicles) map[v.plate] = { plate: v.plate, alias: v.alias || '', km: 0, trips: 0, fuels: 0, liters: 0, fuelCost: 0, maint: 0, repairs: 0 };
    for (const t of trips) { const m = map[t.plate]; if (m) { m.km += (t.daily_mileage || 0); m.trips++; } }
    for (const f of fuels) { const m = map[f.plate]; if (m) { m.fuels++; m.liters += (f.liters || 0); m.fuelCost += (f.total_cost || 0); } }
    for (const x of maint) { const m = map[x.plate]; if (m) m.maint++; }
    for (const x of repairs) { const m = map[x.plate]; if (m) m.repairs++; }
    const aoa = [['車輛月報 — ' + month], [], ['車牌', '別名', '總里數 (km)', '出車次', '入油次', '入油量 (L)', '油費 ($)', '保養次', '維修次', '每 km 油費 ($)']];
    for (const v of vehicles) {
      const m = map[v.plate];
      aoa.push([m.plate, m.alias, Math.round(m.km * 10) / 10, m.trips, m.fuels, Math.round(m.liters * 10) / 10, Math.round(m.fuelCost * 100) / 100, m.maint, m.repairs, m.km > 0 ? Math.round((m.fuelCost / m.km) * 100) / 100 : '']);
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '車輛月報');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="fleet_monthly_' + month.replace('-', '') + '.xlsx"');
    res.send(buf);
  } catch (e) { res.status(500).json({ success: false, error: '匯出失敗' }); }
});

// Admin: delete any record
app.delete('/api/admin/fleet/records/:type/:id', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const file = FLEET_FILES[req.params.type];
    if (!file) return res.status(400).json({ success: false, error: '記錄類型唔正確' });
    const rows = await loadJSON(file, []);
    const idx = rows.findIndex(r => r.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    rows.splice(idx, 1);
    await saveJSON(file, rows);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: '刪除失敗' }); }
});

// Admin: export to Excel (overview sheet + one sheet per vehicle, matching the old app)
app.get('/api/admin/fleet/export', authRequired('admin'), requirePermission('fleet'), async (req, res) => {
  try {
    const { month } = req.query;
    const mk = month ? String(month) : todayHK().substring(0, 7);
    const vehicles = await loadJSON(FLEET_VEHICLES_FILE, []);
    const allTrips = await loadJSON(FLEET_TRIPS_FILE, []);
    const allFuels = await loadJSON(FLEET_FUELS_FILE, []);
    const allMaint = await loadJSON(FLEET_MAINT_FILE, []);
    const allRepairs = await loadJSON(FLEET_REPAIRS_FILE, []);
    const inMonth = r => (r.date || '').startsWith(mk);
    const trips = allTrips.filter(inMonth);
    const fuels = allFuels.filter(inMonth);
    const maint = allMaint.filter(inMonth);

    const wb = XLSX.utils.book_new();

    const ovRows = vehicles.map(v => {
      const vt = trips.filter(t => t.plate === v.plate);
      const vf = fuels.filter(f => f.plate === v.plate);
      const vm = maint.filter(m => m.plate === v.plate);
      const vr = allRepairs.filter(r => r.plate === v.plate);
      const km = vt.filter(t => t.daily_mileage != null).reduce((s, t) => s + (t.daily_mileage || 0), 0);
      const cost = vf.reduce((s, f) => s + (f.total_cost || 0), 0);
      return [v.plate, v.alias || '', vt.length, Math.round(km * 10) / 10, vf.length, Math.round(cost * 100) / 100, vm.length, vr.length];
    });
    const ov = [
      ['車牌', '別名', '出車次數', '總行車里數', '入油次數', '總油費', '保養次數', '維修次數'],
      ...ovRows,
      ['合計', '', trips.length, Math.round(trips.filter(t => t.daily_mileage != null).reduce((s, t) => s + (t.daily_mileage || 0), 0) * 10) / 10,
       fuels.length, Math.round(fuels.reduce((s, f) => s + (f.total_cost || 0), 0) * 100) / 100, maint.length, allRepairs.length]
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(ov), '總覽');

    for (const v of vehicles) {
      const vt = trips.filter(t => t.plate === v.plate);
      const vf = fuels.filter(f => f.plate === v.plate);
      const vm = maint.filter(m => m.plate === v.plate);
      const vr = allRepairs.filter(r => r.plate === v.plate);
      if (!vt.length && !vf.length && !vm.length && !vr.length) continue;
      const rows = [];
      rows.push(['【出車記錄】']);
      rows.push(['日期', '員工', '起始里數', '返回里數', '行車里數', '備註']);
      vt.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      for (const t of vt) rows.push([t.date, t.emp_name, t.start_mileage, t.end_mileage == null ? '未返回' : t.end_mileage, t.daily_mileage == null ? '' : t.daily_mileage, t.note || '']);
      rows.push(['合計行車里數', '', '', '', Math.round(vt.filter(t => t.daily_mileage != null).reduce((s, t) => s + (t.daily_mileage || 0), 0) * 10) / 10]);
      rows.push([]);
      rows.push(['【入油記錄】']);
      rows.push(['日期', '員工', '里數', '入油量(L)', '單價', '總油費']);
      vf.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      for (const f of vf) rows.push([f.date, f.emp_name, f.mileage, f.liters == null ? '' : f.liters, f.price_per_liter == null ? '' : f.price_per_liter, f.total_cost]);
      rows.push(['合計油費', '', '', '', '', Math.round(vf.reduce((s, f) => s + (f.total_cost || 0), 0) * 100) / 100]);
      if (vm.length) {
        rows.push([]);
        rows.push(['【保養記錄】']);
        rows.push(['日期', '員工', '保養類型', '當時里數', '備註']);
        vm.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        for (const m of vm) rows.push([m.date, m.emp_name, m.type, m.mileage == null ? '' : m.mileage, m.note || '']);
      }
      if (vr.length) {
        rows.push([]);
        rows.push(['【維修記錄】']);
        rows.push(['日期', '員工', '維修類型', '當時里數', '維修廠/地點', '備註']);
        vr.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        for (const r of vr) rows.push([r.date, r.emp_name, r.type, r.mileage == null ? '' : r.mileage, r.location || '', r.note || '']);
      }
      const sheetName = (v.alias || v.plate).replace(/[\\\/\?\*\[\]:]/g, '-').substring(0, 28);
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheetName);
    }

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="fleet_${mk.replace('-', '')}.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).json({ success: false, error: '匯出失敗' });
  }
});

// Admin (super only): merge Firebase fleet records for a target date into the platform.
// Idempotent: records already present (matched by a stable signature) are skipped, so
// the nightly sync can be re-run safely without creating duplicates.
app.post('/api/admin/fleet/sync', authRequired('admin'), async (req, res) => {
  try {
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    if (!me || !me.is_super) return res.status(403).json({ success: false, error: '只有超級管理員可執行同步' });

    const { target_date, records } = req.body || {};
    if (!target_date || !/^\d{4}-\d{2}-\d{2}$/.test(target_date))
      return res.status(400).json({ success: false, error: '請提供 target_date (YYYY-MM-DD)' });
    if (!records || typeof records !== 'object')
      return res.status(400).json({ success: false, error: 'records 格式唔正確' });

    const employees = await loadJSON('employees.json', []);
    const empByNum = {};
    for (const e of employees) {
      const m = String(e.emp_number || '').toUpperCase().replace(/^ST/, '').match(/(\d+)/);
      if (m) empByNum[parseInt(m[1], 10)] = e;
    }
    function splitFleetStaff(raw) {
      const s = String(raw || '').trim();
      const mm = s.match(/^(\d+)\s+(.*)$/);
      if (mm) return { num: parseInt(mm[1], 10), name: mm[2].trim() };
      return { num: null, name: s };
    }
    function mapStaff(raw) {
      const { num, name } = splitFleetStaff(raw);
      const emp = num != null ? empByNum[num] : null;
      if (emp) return { employee_id: emp.id, emp_number: emp.emp_number, emp_name: emp.name };
      return { employee_id: null, emp_number: num != null ? 'ST' + String(num).padStart(3, '0') : '', emp_name: name };
    }
    function hkStamp(iso) {
      if (!iso) return null;
      const d = new Date(iso);
      if (isNaN(d.getTime())) return null;
      return new Date(d.getTime() + 8 * 3600000).toISOString().replace('T', ' ').substring(0, 19);
    }
    function sig(kind, r) {
      if (kind === 'trips') return [r.plate, r.emp_number, r.date, r.start_mileage, r.created_at].join('|');
      if (kind === 'fuels') return [r.plate, r.emp_number, r.date, r.total_cost, r.created_at].join('|');
      return [r.plate, r.emp_number, r.date, r.type, r.note, r.created_at].join('|');
    }
    function convert(kind, raw, arr) {
      const st = mapStaff(raw.employee);
      const createdAt = hkStamp(raw.createdAt) || ((raw.date || target_date) + ' 00:00:00');
      if (kind === 'trips') {
        const endM = (raw.endMileage === null || raw.endMileage === undefined) ? null : Number(raw.endMileage);
        return {
          id: fleetNextId(arr),
          plate: String(raw.plate || '').trim().toUpperCase(),
          employee_id: st.employee_id, emp_number: st.emp_number, emp_name: st.emp_name,
          date: raw.date || createdAt.substring(0, 10),
          start_mileage: Number(raw.startMileage) || 0,
          end_mileage: endM,
          daily_mileage: (raw.dailyMileage === null || raw.dailyMileage === undefined) ? null : Number(raw.dailyMileage),
          note: String(raw.note || '').slice(0, 200),
          created_by_emp_id: st.employee_id, created_at: createdAt
        };
      }
      if (kind === 'fuels') {
        return {
          id: fleetNextId(arr),
          plate: String(raw.plate || '').trim().toUpperCase(),
          employee_id: st.employee_id, emp_number: st.emp_number, emp_name: st.emp_name,
          date: raw.date || createdAt.substring(0, 10),
          mileage: Number(raw.mileage) || 0,
          liters: (raw.liters === null || raw.liters === undefined) ? null : Number(raw.liters),
          price_per_liter: (raw.pricePerLiter === null || raw.pricePerLiter === undefined) ? null : Number(raw.pricePerLiter),
          total_cost: Number(raw.totalCost) || 0,
          created_by_emp_id: st.employee_id, created_at: createdAt
        };
      }
      return {
        id: fleetNextId(arr),
        plate: String(raw.plate || '').trim().toUpperCase(),
        employee_id: st.employee_id, emp_number: st.emp_number, emp_name: st.emp_name,
        date: raw.date || createdAt.substring(0, 10),
        type: String(raw.type || '其他保養').trim() || '其他保養',
        mileage: (raw.mileage === null || raw.mileage === undefined) ? null : Number(raw.mileage),
        note: String(raw.note || '').slice(0, 200),
        created_by_emp_id: st.employee_id, created_at: createdAt
      };
    }

    const targets = { trips: FLEET_TRIPS_FILE, fuels: FLEET_FUELS_FILE, maintenance: FLEET_MAINT_FILE, repair: FLEET_REPAIRS_FILE };
    const result = { added: {}, skipped: {}, out_of_range: {} };

    for (const kind of ['trips', 'fuels', 'maintenance', 'repair']) {
      const file = targets[kind];
      const incoming = Array.isArray(records[kind]) ? records[kind] : [];
      const arr = await loadJSON(file, []);
      const seen = new Set(arr.map(r => sig(kind, r)));
      let added = 0, skipped = 0, outOfRange = 0;
      for (const raw of incoming) {
        if (!raw || typeof raw !== 'object') continue;
        const date = raw.date || (hkStamp(raw.createdAt) || '').substring(0, 10);
        if (date !== target_date) { outOfRange++; continue; }
        const rec = convert(kind, raw, arr);
        const s = sig(kind, rec);
        if (seen.has(s)) { skipped++; continue; }
        seen.add(s);
        arr.push(rec);
        added++;
      }
      if (added) await saveJSON(file, arr);
      result.added[kind] = added;
      result.skipped[kind] = skipped;
      result.out_of_range[kind] = outOfRange;
    }
    res.json({ success: true, target_date, result });
  } catch (e) {
    res.status(500).json({ success: false, error: '同步失敗: ' + (e && e.message ? e.message : e) });
  }
});

// ===== WORKTIME employee routes =====
// Returns the configurable lists (work types + day statuses) for the form.
app.get('/api/worktime/meta', authRequired('employee'), async (req, res) => {
  res.json({ success: true, types: WORKTIME_TYPES, statuses: WORKTIME_STATUSES, holidays: HK_PUBLIC_HOLIDAYS });
});

// Employee picker for the worktime team-member selector.
app.get('/api/worktime/employees', authRequired('employee'), async (req, res) => {
  const employees = await loadJSON('employees.json', []);
  const list = employees
    .filter(e => WORKTIME_TECH_LEVELS.includes(e.level) && (e.active === undefined || e.active === 1))
    .map(e => ({ id: e.id, name: e.name, emp_number: e.emp_number || '' }))
    .sort((a, b) => String(a.emp_number).localeCompare(String(b.emp_number)));
  res.json({ success: true, employees: list });
});

// 防叠單去重（2026-11-07）：只作用喺「今次提交嘅 payload」，唔會掃／改／刪任何已存在嘅舊記錄。
// 只drop兩類：完全相同嘅單、同單號但「得單號、完全無時間／類型／備註」嘅空殼。
// 兩張內容唔同嘅同號單（例如同一客戶早晚兩次）全部保留，避免誤刪資料。
function dedupeWorktimeJobs(jobs) {
  const key = j => [j.client_no || '', j.start || '', j.end || '',
    (j.types || []).slice().sort().join(','), j.remarks || '',
    j.no_sync ? 1 : 0, j.night_allowance ? 1 : 0].join('|');
  const hasBody = j => !!(j.start || j.end || (j.types || []).length || j.remarks);
  // 「空殼」定義收得好窄：a 得單號（無時間／類型／備註），b 同單號且有內容。
  // 兩張都有內容但唔同（時間／類型／備註／標記）→ 一律兩張都留，絕不誤刪。
  const isShell = (a, b) => !hasBody(a) && hasBody(b) &&
    a.no_sync === b.no_sync && a.night_allowance === b.night_allowance;
  const out = [];
  for (const j of (Array.isArray(jobs) ? jobs : [])) {
    if (!j || typeof j !== 'object') continue;
    if (!j.client_no) {
      if (!out.some(o => !o.client_no && key(o) === key(j))) out.push(j);
      continue;
    }
    let hit = -1, replace = false;
    for (let i = 0; i < out.length; i++) {
      const o = out[i];
      if (o.client_no !== j.client_no) continue;
      if (key(o) === key(j)) { hit = i; replace = false; break; }   // 完全相同
      if (isShell(j, o)) { hit = i; replace = false; break; }       // 新嗰張係空殼
      if (isShell(o, j)) { hit = i; replace = true; break; }        // 已留嗰張係空殼
    }
    if (hit >= 0) { if (replace) out[hit] = j; continue; }
    out.push(j);
  }
  return out;
}

// Sanitize + validate a day record payload. Returns { ok, error, value }.
async function sanitizeWorktimePayload(body, emp) {
  const date = (body.date || '').toString().trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return { ok: false, error: '請提供正確日期 (YYYY-MM-DD)' };
  if (worktimeStandardHours(date) === null)
    return { ok: false, error: '星期日為休息日，無需填寫' };
  if (!withinWorktimeWindow(date))
    return { ok: false, error: '只可以填寫今日或前後 ' + WORKTIME_EDIT_DAYS + ' 日內嘅記錄' };
  let day_status = WORKTIME_STATUSES.includes(body.day_status) ? body.day_status : '正常上班';
  // 公眾假期自動判斷：當日係香港公眾假期 → 一律當「公眾假期」（唔使員工專登揀），
  // 除非員工自己揀咗大假/病假/生日假/其他（尊重明確請假）；開工就 tick「假期開工」
  if (hkPublicHolidayName(date) && !WORKTIME_LEAVE_STATUSES.includes(day_status)) day_status = '公眾假期';
  // 公眾假期預設當大假/病假處理（唔使填時間），除非 user 明確 tick 咗「假期開工」
  const holiday_work = (day_status === '公眾假期' && body.holiday_work === true);
  const needsTimes = (day_status === '正常上班' || day_status === '留守公司' || holiday_work);
  // 上班時間 + 實際上班 必填；下班時間可後補（做哂全日工作先去入）
  const fieldOf = { schedule_in: '上班時間', actual_in: '實際上班時間' };
  const vals = {};
  for (const f of ['schedule_in', 'actual_in']) {
    const v = (body[f] || '').toString().trim();
    if (needsTimes) {
      if (!v || parseHM(v) === null) return { ok: false, error: '請填寫正確嘅' + fieldOf[f] };
    }
    vals[f] = v;
  }
  const off_time = (body.off_time || '').toString().trim();
  if (off_time && parseHM(off_time) === null) return { ok: false, error: '請填寫正確嘅下班時間' };
  vals.off_time = off_time;
  // 開夜番晏（琴晚夜急單遲收，今日提早收工）— 剔咗 OT 由 18:00 起計
  const night_recovery = body.night_recovery === true;
  // 考試番早（今日考試提早完成）— 純備註 flag，不影響 OT 計算
  const exam_early = body.exam_early === true;
  const remark = (body.remark == null ? '' : String(body.remark)).trim().slice(0, 200);

  const rawJobs = Array.isArray(body.jobs) ? body.jobs : [];
  const jobs = [];
  if (needsTimes) {
    for (const j of rawJobs) {
      const types = (Array.isArray(j.types) ? j.types : []).filter(t => WORKTIME_TYPES.includes(t));
      const client_no = (j.client_no == null ? '' : String(j.client_no)).trim().slice(0, 40);
      const start = (j.start || '').toString().trim();
      const end = (j.end || '').toString().trim();
      const remarks = (j.remarks == null ? '' : String(j.remarks)).trim().slice(0, 200);
      if (!client_no && types.length === 0 && !start && !end && !remarks) continue; // skip empty row
      if (types.length === 0) return { ok: false, error: '每張單請選擇至少一個工作類型' };
      if (start && parseHM(start) === null) return { ok: false, error: '單開始時間格式唔正確' };
      if (end && parseHM(end) === null) return { ok: false, error: '單完結時間格式唔正確' };
      jobs.push({ client_no, start, end, types, remarks, no_sync: j.no_sync === true, night_allowance: j.night_allowance === true });
    }
  }

  // 今日隊員（2-4 人），只在開工日需要
  const members = [];
  if (needsTimes) {
    const employees = await loadJSON('employees.json', []);
    const rawMembers = Array.isArray(body.members) ? body.members : [];
    const seen = new Set();
    for (const m of rawMembers) {
      const id = Number(m && m.emp_id);
      if (!id || seen.has(id)) continue;
      const found = employees.find(e => e.id === id);
      if (!found) continue;
      seen.add(id);
      members.push({ emp_id: id, emp_name: found.name || '', emp_number: found.emp_number || '' });
    }
    if (members.length < 1 || members.length > 4)
      return { ok: false, error: '今日隊員必須 1 至 4 人' };
  }

  const ot = computeWorktimeOt({ day_status, date, schedule_in: vals.schedule_in, actual_in: vals.actual_in, off_time: vals.off_time, night_recovery: night_recovery });
  return {
    ok: true, value: {
      date, day_status, holiday_work, night_recovery, exam_early,
      schedule_in: vals.schedule_in, actual_in: vals.actual_in, off_time: vals.off_time,
      remark, jobs: dedupeWorktimeJobs(jobs), members,
      emp_id: emp.id, emp_number: emp.emp_number || '', emp_name: emp.name || '',
      total_duty_hours: ot.total_duty_hours, standard_hours: ot.standard_hours, ot_hours: ot.ot_hours,
      ot_evening_hours: ot.ot_evening_hours, ot_night_hours: ot.ot_night_hours
    }
  };
}

// 同步工作單：把 source 當日嘅 jobs 覆蓋到佢「今日隊員」名單入面其他隊員嘅同日記錄。
// 規則：淨同步 jobs（時間/狀態/備註/隊員各自保留）；source 冇 job 就唔郁（避免清空人哋）；
// 「後儲存覆蓋」= 邊個最後儲存，成隊工作單就跟佢。
function syncTeamJobs(recs, source, employees) {
  if (!source || !Array.isArray(source.jobs)) return;
  // 只同步「冇剔『此單不同步到其他隊員』」嗰啲單；如果全部單都係唔同步，就唔郁隊員（避免清走人哋）
  const syncedJobs = source.jobs.filter(j => j && !j.no_sync);
  if (syncedJobs.length === 0) return;
  // 防叠單擴散：同步出去嗰批先去重，避免把重複單複製去全隊。
  // 注意：只處理「今次同步嘅嗰批」，唔會掃／清／改隊員記錄入面既有嘅舊資料（用戶要求保留舊數）。
  const jobsCopy = dedupeWorktimeJobs(JSON.parse(JSON.stringify(syncedJobs)));
  if (jobsCopy.length === 0) return;
  const teammates = (source.members || []).filter(m => m && Number(m.emp_id) !== Number(source.emp_id));
  for (const t of teammates) {
    const tid = Number(t.emp_id);
    if (!tid) continue;
    const fromInfo = { emp_id: source.emp_id, emp_name: source.emp_name || '', at: nowStr() };
    const tIdx = recs.findIndex(r => r.emp_id === tid && r.date === source.date);
    if (tIdx >= 0) {
      // 保留隊友自己剔咗「此單不同步」嘅私單（如夜急單），只更新可同步嗰批，避免成個替換清走隊友嘅單
      const keepPrivate = (recs[tIdx].jobs || []).filter(j => j && j.no_sync === true);
      recs[tIdx].jobs = [...keepPrivate, ...JSON.parse(JSON.stringify(jobsCopy))];
      recs[tIdx].jobs_synced_from = fromInfo;
      recs[tIdx].updated_at = nowStr();
    } else {
      const emp = employees.find(e => e.id === tid);
      recs.push({
        id: recs.length ? Math.max(...recs.map(r => r.id || 0)) + 1 : 1,
        date: source.date,
        emp_id: tid,
        emp_number: t.emp_number || (emp && emp.emp_number) || '',
        emp_name: t.emp_name || (emp && emp.name) || '',
        day_status: '正常上班',
        holiday_work: false,
        night_recovery: false,
        exam_early: false,
        schedule_in: '', actual_in: '', off_time: '',
        remark: '',
        jobs: JSON.parse(JSON.stringify(jobsCopy)),
        members: JSON.parse(JSON.stringify(source.members || [])),
        total_duty_hours: 0, standard_hours: 0, ot_hours: 0, ot_evening_hours: 0, ot_night_hours: 0,
        jobs_synced_from: fromInfo,
        created_by_emp_id: source.emp_id,
        created_at: nowStr()
      });
    }
  }
}

// Employee: create or update (upsert by emp+date) own daily record.
app.post('/api/worktime/records', authRequired('employee'), async (req, res) => {
  try {
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: '員工資料不存在' });
    const s = await sanitizeWorktimePayload(req.body || {}, me);
    if (!s.ok) return res.status(400).json({ success: false, error: s.error });
    const v = s.value;
    const recs = await loadJSON(WORKTIME_FILE, []);
    // 跨隊重複隊員檢測：如果隊員名單中有人今日已經有另一隊嘅記錄，彈警告讓用戶確認
    // 「另一隊」= 現有記錄嘅 created_by 唔係自己，而且自己唔喺嗰筆記錄嘅 members 入面（否則只係同隊唔同人 save）
    if (!req.body.ignore_conflict && v.members && v.members.length > 0) {
      const conflicts = [];
      for (const m of v.members) {
        if (Number(m.emp_id) === me.id) continue; // 跳過自己
        const existing = recs.find(r => r.emp_id === Number(m.emp_id) && r.date === v.date);
        if (existing && existing.created_by_emp_id != null && existing.created_by_emp_id !== me.id) {
          // 檢查自己是否喺現有記錄嘅隊員名單入面 — 如果係，代表之前係同一隊保存，唔算跨隊衝突
          const existingMembers = Array.isArray(existing.members) ? existing.members : [];
          const meInExistingTeam = existingMembers.some(em => Number(em.emp_id) === me.id);
          if (meInExistingTeam) continue;
          const submitter = employees.find(e => e.id === existing.created_by_emp_id);
          conflicts.push({
            emp_name: m.emp_name || existing.emp_name || `ID:${m.emp_id}`,
            emp_number: m.emp_number || existing.emp_number || '',
            created_by: submitter ? submitter.name : `ID:${existing.created_by_emp_id}`
          });
        }
      }
      if (conflicts.length > 0) {
        return res.status(409).json({ success: false, error: '發現隊員與其他隊伍重複', conflicts });
      }
    }
    const idx = recs.findIndex(r => r.emp_id === me.id && r.date === v.date);
    let record, updated;
    if (idx >= 0) {
      const existing = recs[idx];
      record = { ...existing, ...v, id: existing.id, created_by_emp_id: existing.created_by_emp_id, created_at: existing.created_at, jobs_synced_from: null, updated_at: nowStr() };
      recs[idx] = record;
      updated = true;
    } else {
      record = { ...v, id: recs.length ? Math.max(...recs.map(r => r.id || 0)) + 1 : 1, created_by_emp_id: me.id, created_at: nowStr() };
      recs.push(record);
      updated = false;
    }
    syncTeamJobs(recs, record, employees);
    await saveJSON(WORKTIME_FILE, recs);
    res.json({ success: true, record, updated });
  } catch (e) { res.status(500).json({ success: false, error: '儲存失敗' }); }
});

// ===== WORKTIME SCHEDULE IMPORT (PDF, 重用 worktime_compare parser) =====
// 技術員上傳排單 PDF → 抽所屬隊伍嘅 Client 號碼 → 返前端 prefill 工作單（只填單號），其餘欄技術員自己填
// 唔使 AI / 唔使 key / 圖唔落地（multer memoryStorage）
async function extractClientNosFromPdf(buf, empNumber) {
  let parsed;
  try {
    parsed = await worktimeCompare.parseAppointmentPdfBuffer(buf, 'schedule.pdf');
  } catch (e) {
    return { ok: false, error: 'PDF 解析失敗: ' + e.message };
  }
  const blocks = parsed.blocks || [];
  const techNorm = worktimeCompare.normId(empNumber);
  let targetSlots = null;
  if (techNorm) {
    for (const b of blocks) {
      const matched = (b.techs || []).some(t => t.normId === techNorm);
      if (matched) { targetSlots = b.slots || []; break; }
    }
  }
  let contracts;
  const matchedTeam = !!targetSlots;
  if (targetSlots) {
    // 只取所屬隊伍嘅排單號碼（每個有 client 號嘅 slot 一張單）
    contracts = targetSlots.map(s => s.contract).filter(Boolean);
  } else {
    // 配對唔到所屬隊伍（如上傳者唔喺排單 tech 名單）: 抽取全份所有排單號碼（去重）
    const set = new Set();
    for (const b of blocks) for (const s of (b.slots || [])) if (s.contract) set.add(s.contract);
    for (const c of (parsed.contracts || [])) set.add(c);
    contracts = [...set];
  }
  const nos = [...new Set(contracts)].filter(Boolean);
  return { ok: true, clientNos: nos, matchedTeam };
}

app.post('/api/worktime/import-schedule', authRequired('employee'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: '無收到檔案' });
    const mime = req.file.mimetype || '';
    const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '');
    if (!isPdf) return res.status(400).json({ success: false, error: '只接受 PDF 檔案（排單）' });
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    const empNumber = me ? (me.emp_number || '') : '';
    const result = await extractClientNosFromPdf(req.file.buffer, empNumber);
    if (!result.ok) return res.json({ success: false, error: result.error });
    res.json({ success: true, clientNos: result.clientNos, matchedTeam: result.matchedTeam });
  } catch (e) {
    res.json({ success: false, error: '解析失敗: ' + e.message });
  }
});

// Employee: own records (optionally filtered by month / from / to).
app.get('/api/worktime/records', authRequired('employee'), async (req, res) => {
  try {
    const { month, from, to } = req.query;
    let recs = await loadJSON(WORKTIME_FILE, []);
    recs = recs.filter(r => r.emp_id === req.session.user_id).map(ensureWorktimeOtSplit);
    if (month) recs = recs.filter(r => (r.date || '').startsWith(String(month)));
    if (from) recs = recs.filter(r => (r.date || '') >= from);
    if (to) recs = recs.filter(r => (r.date || '') <= to);
    recs.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    res.json({ success: true, records: recs });
  } catch (e) { res.status(500).json({ success: false, error: '讀取失敗' }); }
});

// Employee: update own record (must be within edit window).
app.put('/api/worktime/records/:id', authRequired('employee'), async (req, res) => {
  try {
    const employees = await loadJSON('employees.json', []);
    const me = employees.find(e => e.id === req.session.user_id);
    if (!me) return res.status(401).json({ success: false, error: '員工資料不存在' });
    const recs = await loadJSON(WORKTIME_FILE, []);
    const idx = recs.findIndex(r => r.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    if (recs[idx].emp_id !== me.id) return res.status(403).json({ success: false, error: '只可以修改自己嘅記錄' });
    if (!withinWorktimeWindow(recs[idx].date)) return res.status(403).json({ success: false, error: '超過今日或前後 ' + WORKTIME_EDIT_DAYS + ' 日，唔可以修改' });
    const s = await sanitizeWorktimePayload(req.body || {}, me);
    if (!s.ok) return res.status(400).json({ success: false, error: s.error });
    const v = s.value;
    // 防重複已統一到 sanitizeWorktimePayload() 嘅 dedupeWorktimeJobs()（POST/PUT/admin PUT 共用）
    recs[idx] = { ...recs[idx], ...v, jobs_synced_from: null, updated_at: nowStr() };
    syncTeamJobs(recs, recs[idx], employees);
    await saveJSON(WORKTIME_FILE, recs);
    res.json({ success: true, record: recs[idx] });
  } catch (e) { res.status(500).json({ success: false, error: '修改失敗' }); }
});

// Employee: delete own record (must be within edit window).
app.delete('/api/worktime/records/:id', authRequired('employee'), async (req, res) => {
  try {
    const recs = await loadJSON(WORKTIME_FILE, []);
    const idx = recs.findIndex(r => r.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    if (recs[idx].emp_id !== req.session.user_id) return res.status(403).json({ success: false, error: '只可以刪除自己嘅記錄' });
    if (!withinWorktimeWindow(recs[idx].date)) return res.status(403).json({ success: false, error: '超過今日或前後 ' + WORKTIME_EDIT_DAYS + ' 日，唔可以刪除' });
    recs.splice(idx, 1);
    await saveJSON(WORKTIME_FILE, recs);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: '刪除失敗' }); }
});

// ===== WORKTIME admin routes =====
// Admin: all records (filter by emp_id / month / from / to).
app.get('/api/admin/worktime/records', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    const { emp_id, month, from, to } = req.query;
    let recs = await loadJSON(WORKTIME_FILE, []);
    recs = recs.map(ensureWorktimeOtSplit);
    if (emp_id) recs = recs.filter(r => String(r.emp_id) === String(emp_id));
    if (month) recs = recs.filter(r => (r.date || '').startsWith(String(month)));
    if (from) recs = recs.filter(r => (r.date || '') >= from);
    if (to) recs = recs.filter(r => (r.date || '') <= to);
    recs.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.id - a.id));
    res.json({ success: true, records: recs, total: recs.length });
  } catch (e) { res.status(500).json({ success: false, error: '讀取失敗' }); }
});

// Admin: update any record (no window restriction).
app.put('/api/admin/worktime/records/:id', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    const employees = await loadJSON('employees.json', []);
    const recs = await loadJSON(WORKTIME_FILE, []);
    const idx = recs.findIndex(r => r.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    // admin edit keeps the original employee attribution; re-validate times via a synthetic emp
    const me = employees.find(e => e.id === recs[idx].emp_id) || { id: recs[idx].emp_id, emp_number: recs[idx].emp_number, name: recs[idx].emp_name };
    const s = await sanitizeWorktimePayload(req.body || {}, me);
    if (!s.ok) return res.status(400).json({ success: false, error: s.error });
    recs[idx] = { ...recs[idx], ...s.value, jobs_synced_from: null, updated_at: nowStr() };
    // admin 修正單人記錄（例如補返隊員名單）可以帶 skip_sync:true，避免用呢位員工嘅單覆蓋隊友
    if (req.body.skip_sync !== true) syncTeamJobs(recs, recs[idx], employees);
    await saveJSON(WORKTIME_FILE, recs);
    res.json({ success: true, record: recs[idx] });
  } catch (e) { res.status(500).json({ success: false, error: '修改失敗' }); }
});

// Admin: delete any record.
app.delete('/api/admin/worktime/records/:id', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    const recs = await loadJSON(WORKTIME_FILE, []);
    const idx = recs.findIndex(r => r.id === Number(req.params.id));
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    recs.splice(idx, 1);
    await saveJSON(WORKTIME_FILE, recs);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: '刪除失敗' }); }
});

// Admin: export a week to Excel — one sheet per employee (matching the paper form).
// 打卡對賬：上載會計部打卡 xlsx，對比系統 worktime 記錄，搵出踐唔踐得上
app.post('/api/admin/attendance-reconcile', authRequired('admin'), requirePermission('worktime'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: '請上載打卡 xlsx 文件' });
    const RE = require('./reconcile_attendance');
    let attRows;
    try {
      attRows = RE.parseAttendance(req.file.buffer);
    } catch (e) {
      return res.status(400).json({ success: false, error: '打卡文件解析失敗：' + e.message });
    }
    if (!attRows.length) return res.status(400).json({ success: false, error: '打卡文件無有效資料（請確認係 S008/S009 attendance xlsx）' });
    const wtRecs = await loadJSON(WORKTIME_FILE, []);
    const exemptAdmins = (process.env.RECONCILE_EXEMPT_ADMINS || 'ST065,ST140,ST340').split(',').map(s => s.trim()).filter(Boolean);
    const lateTol = parseInt(process.env.RECONCILE_LATE_TOL || '1', 10);
    const { summary, mismatches } = RE.reconcileAttendance(attRows, wtRecs, {
      exemptAdmins, lateToleranceMin: lateTol, scopeEmployer: 'S008',
    });
    res.json({ success: true, summary, mismatches });
  } catch (e) {
    console.error('attendance-reconcile error', e);
    res.status(500).json({ success: false, error: '對賬失敗：' + e.message });
  }
});

app.get('/api/admin/worktime/export', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    // 支援日期範圍 (from/to)；無 from 時 fallback 舊 `week`（週一，取 7 日）保留兼容
    let from = (req.query.from || '').toString().trim();
    let to = (req.query.to || '').toString().trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = from; // 只揀單日
    } else {
      let week = (req.query.week || '').toString().trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) week = todayHK();
      let monday = parseDateUTC(week);
      if (!monday) monday = parseDateUTC(todayHK());
      from = new Date(monday.getTime()).toISOString().slice(0, 10);
      to = new Date(monday.getTime() + 6 * 86400000).toISOString().slice(0, 10);
    }
    const f = parseDateUTC(from), t = parseDateUTC(to);
    const dates = [];
    if (f && t) {
      if (f.getTime() > t.getTime()) { const tmp = from; from = to; to = tmp; }
      const fs = parseDateUTC(from).getTime(), ts = parseDateUTC(to).getTime();
      for (let cur = fs; cur <= ts; cur += 86400000) dates.push(new Date(cur).toISOString().slice(0, 10));
    }
    const weekStart = from, weekEnd = to;
    const dowName = ['日', '一', '二', '三', '四', '五', '六'];
    const all = await loadJSON(WORKTIME_FILE, []);
    const inWeek = all.map(ensureWorktimeOtSplit).filter(r => (r.date || '') >= weekStart && (r.date || '') <= weekEnd);
    const employees = await loadJSON('employees.json', []);
    const byEmp = {};
    for (const r of inWeek) {
      if (!byEmp[r.emp_id]) {
        const e = employees.find(x => x.id === r.emp_id);
        byEmp[r.emp_id] = { emp_id: r.emp_id, name: r.emp_name || (e ? e.name : ''), number: r.emp_number || (e ? e.emp_number : ''), recs: [] };
      }
      byEmp[r.emp_id].recs.push(r);
    }
    const wb = new ExcelJS.Workbook();
    for (const empId of Object.keys(byEmp)) {
      const emp = byEmp[empId];
      const round1 = v => Math.round((v || 0) * 10) / 10;
      const fmtQH = v => Math.round((v || 0) * 100) / 100; // OT 以 0.25h 單位，2 位小數顯示
      // rows + metas：每行帶樣式提示（粗體欄／填色／斜體灰）
      const rows = [], metas = [];
      const push = (cells, meta) => { rows.push(cells); metas.push(meta || {}); };
      push(['技術員工時記錄 — ' + emp.name + ' (' + emp.number + ')'], { title: true });
      push(['週次', weekStart + ' 至 ' + weekEnd], { bold: [0] });
      let weekOt = 0, weekDuty = 0, weekEveningOt = 0, weekNightOt = 0;
      for (const date of dates) {
        const rec = emp.recs.find(r => r.date === date);
        const d = parseDateUTC(date);
        const label = (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '(' + dowName[d.getUTCDay()] + ')';
        if (!rec) {
          if (d.getUTCDay() !== 0) { push(['日期', label, '狀態', '無記錄'], { bold: [0, 2], muted: true }); push([]); }
          continue;
        }
        if (d.getUTCDay() === 0) { push(['日期', label, '狀態', '休息日'], { bold: [0, 2], muted: true }); push([]); continue; }
        weekOt += rec.ot_hours || 0; weekDuty += rec.total_duty_hours || 0;
        weekEveningOt += rec.ot_evening_hours || 0; weekNightOt += rec.ot_night_hours || 0;
        push(['日期', label, '狀態', rec.day_status], { bold: [0, 2], fill: 'DDEBF7' });
        push(['上班時間', rec.schedule_in || '—', '實際上班', rec.actual_in || '—', '下班時間', rec.off_time || '—'], { bold: [0, 2, 4] });
        if (rec.members && rec.members.length) {
          const memText = rec.members.map(m => (m.emp_name && m.emp_number ? `${m.emp_name} (${m.emp_number})` : (m.emp_name || m.emp_number || ''))).join('、');
          push(['隊員', memText], { bold: [0], wrap: [1] });
        }
        push(['總當值(h)', round1(rec.total_duty_hours), '標準(h)', round1(rec.standard_hours), 'OT(h)', fmtQH(rec.ot_hours), '20:00前OT(h)', fmtQH(rec.ot_evening_hours), '20:00後OT(h)', fmtQH(rec.ot_night_hours)], { bold: [0, 2, 4, 6, 8] });
        if (rec.night_recovery) push(['🌙 開夜番晏', '琴晚夜急單遲收，OT 由 18:00 起計（20:00 後照舊深夜價）'], { bold: [0], italic: true, wrap: [1] });
        if (rec.exam_early) push(['✓ 考試番早', '今日考試提早完成'], { bold: [0], italic: true, wrap: [1] });
        if (rec.jobs && rec.jobs.length) {
          push(['單號', '開始', '完結', '工作類型', '備註'], { allBold: true, fill: 'D9E1F2' });
          for (const j of rec.jobs) push([j.client_no || '—', j.start || '—', j.end || '—', ((j.types || []).join('/') || '—') + (j.night_allowance ? ' 🌙急單' : ''), j.remarks || '—'], {});
        }
        if (rec.remark) push(['備註', rec.remark], { bold: [0], wrap: [1] });
        push([], { spacer: true }); // 每日之間留深色分隔條
      }
      push(['本週合計', '總當值: ' + round1(weekDuty) + 'h', 'OT: ' + fmtQH(weekOt) + 'h', '20:00前OT: ' + fmtQH(weekEveningOt) + 'h', '20:00後OT: ' + fmtQH(weekNightOt) + 'h'], { allBold: true, fill: 'FFF2CC' });
      const sheetName = (emp.name || emp.number || '員工').replace(/[\\\/\?\*\[\]:]/g, '-').substring(0, 28);
      const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 2 }] });
      ws.columns = Array.from({ length: 10 }, (_, i) => ({ width: i === 9 ? 30 : 14 }));
      const thin = { style: 'thin', color: { argb: 'FF000000' } };
      const boxBorder = { top: thin, left: thin, bottom: thin, right: thin };
      for (let i = 0; i < rows.length; i++) {
        const meta = metas[i], cells = rows[i];
        const r = ws.addRow(cells); // 空行都要 addRow（分隔行），否則行號會錯位
        if (!cells.length) {
          if (meta.spacer) { // 深色分隔條 A–J 填灰
            for (let c = 1; c <= 10; c++) r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBFBFBF' } };
            r.height = 6;
          }
          continue;
        }
        if (meta.title) {
          ws.mergeCells(r.number, 1, r.number, 10);
          r.getCell(1).font = { bold: true, size: 14, color: { argb: 'FF1F4E79' } };
          r.getCell(1).alignment = { vertical: 'middle' };
          r.height = 24;
          continue;
        }
        let base = {};
        if (meta.muted) base = { italic: true, color: { argb: 'FF7F7F7F' } };
        if (meta.allBold) base = Object.assign({}, base, { bold: true });
        for (let c = 1; c <= cells.length; c++) {
          const cell = r.getCell(c);
          cell.font = Object.assign({}, base);
          if (meta.wrap && meta.wrap.includes(c - 1)) cell.alignment = { wrapText: true, vertical: 'top' };
        }
        for (const bi of (meta.bold || [])) {
          if (bi < cells.length) r.getCell(bi + 1).font = Object.assign({}, base, { bold: true });
        }
        if (meta.italic) r.getCell(2).font = Object.assign({}, base, { italic: true });
        if (meta.fill) {
          for (let c = 1; c <= cells.length; c++) r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + meta.fill } };
        }
      }
      // 框線：所有有內容嘅行 A:J 全部落 thin border
      for (let i = 0; i < rows.length; i++) {
        if (!rows[i].length) continue;
        const r = ws.getRow(i + 1);
        for (let c = 1; c <= 10; c++) r.getCell(c).border = boxBorder;
      }
    }
    if (Object.keys(byEmp).length === 0) {
      const ws0 = wb.addWorksheet('無記錄');
      ws0.columns = [{ width: 24 }, { width: 30 }];
      const r0 = ws0.addRow(['本週無工時記錄', weekStart + ' 至 ' + weekEnd]);
      r0.getCell(1).font = { bold: true, size: 12 };
      for (let c = 1; c <= 2; c++) r0.getCell(c).border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    }
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="worktime_${weekStart}_${weekEnd}.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).json({ success: false, error: '匯出失敗' });
  }
});

// 工時對比報告：上載 Appointment PDF（可多份）→ 讀系統 worktime → 產生封面 + 3 sheet 的 xlsx
// 數據來源：系統已儲存嘅 worktime.json（唔使再上載 worktime xlsx）；只比對同 PDF 日期重疊嗰幾日
app.post('/api/admin/worktime/compare', authRequired('admin'), requirePermission('worktime_compare'), upload.array('pdfs', 30), async (req, res) => {
  try {
    const files = (req.files || []).filter(f => f && f.buffer && /\.pdf$/i.test(f.originalname || ''));
    if (files.length === 0) return res.status(400).json({ success: false, error: '請上載至少一份 Appointment PDF' });

    const apptDays = [];
    for (const f of files) {
      try {
        const ap = await worktimeCompare.parseAppointmentPdfBuffer(f.buffer, f.originalname || '');
        if (ap.datekey) apptDays.push(ap);
      } catch (e) {
        return res.status(400).json({ success: false, error: 'PDF 解析失敗: ' + (f.originalname || '') + ' — ' + (e && e.message ? e.message : e) });
      }
    }
    if (apptDays.length === 0) return res.status(400).json({ success: false, error: '冇辦法從 PDF 抽取到日期，請檢查檔案' });

    // 讀系統 worktime，只揀同 PDF 日期重疊嗰啲（datekey 匹配），避免撈晒成個歷史
    const allRecs = await loadJSON(WORKTIME_FILE, []);
    const apptDateKeys = new Set(apptDays.map(a => a.datekey));
    const recs = allRecs.filter(r => apptDateKeys.has(worktimeCompare.worktimeDateToKey(r.date)));

    const teamOff = worktimeCompare.analyzeTeamOff(recs);
    const apptVsWt = worktimeCompare.analyzeApptVsWorktime(recs, apptDays);
    const firstLast = worktimeCompare.analyzeFirstLast(recs, apptDays);

    const meta = {
      generatedAt: new Date().toLocaleString('zh-HK'),
      dateRange: [...apptDateKeys].sort().join(', '),
      pdfCount: apptDays.length,
      recordCount: recs.length
    };
    const buf = Buffer.from(await worktimeCompare.buildCombinedWorkbook({ teamOff, apptVsWt, firstLast, meta }));
    const safeDates = [...apptDateKeys].sort().join('_').replace(/\//g, '-');
    // 檔名加生成時間（HHmm，香港時間）：每次下載都係新檔名，避免同舊報告混淆
    const genStamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 16).replace(':', '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="worktime_compare_${safeDates}_${genStamp}.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).json({ success: false, error: '對比失敗: ' + (e && e.message ? e.message : e) });
  }
});

// ===== 月度 OT 出糧表 =====
app.get('/api/admin/worktime/monthly-ot', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7); // 預設當月 YYYY-MM
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const reports = await buildMonthlyOt(month);
    // 夜急單批准總覽（頁頂批准卡用）：待批准先至計入 reports 嘅津貼欄
    const all = (await loadJSON(WORKTIME_FILE, [])).map(ensureWorktimeOtSplit).filter(r => (r.date || '').startsWith(month + '-'));
    const decisions = await loadNightDecisions();
    const night_jobs = buildNightJobOverview(all, decisions);
    res.json({ success: true, month, reports, night_jobs, night_pending: night_jobs.filter(n => n.status === 'pending').length });
  } catch (e) {
    res.status(500).json({ success: false, error: '計算失敗' });
  }
});

// 夜急單津貼批准／拒絕（admin，worktime 權限）
app.post('/api/admin/worktime/night-jobs/decide', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    const { date, client_no, action } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return res.status(400).json({ success: false, error: '日期格式錯誤' });
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ success: false, error: 'action 錯誤' });
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    const decisions = await loadNightDecisions();
    const key = nightJobKey(date, client_no);
    decisions[key] = {
      status: action === 'approve' ? 'approved' : 'rejected',
      by: req.session.user_id,
      by_name: (me && (me.display_name || me.username)) || ('admin#' + req.session.user_id),
      at: nowStr()
    };
    await saveJSON(NIGHT_APPROVALS_FILE, decisions);
    res.json({ success: true, key, status: decisions[key].status });
  } catch (e) {
    res.status(500).json({ success: false, error: '操作失敗' });
  }
});

// ===== 會議記錄 Meeting Records（2026-09-22）=====
// admin 後台上傳文字版會議記錄，員工前台「記錄 → 會議記錄」睇。存 meeting_records.json（陣列）。
const MEETINGS_FILE = 'meeting_records.json';
async function loadMeetings() {
  let list = await loadJSON(MEETINGS_FILE, []);
  if (!Array.isArray(list)) list = [];
  return list;
}
function meetingSort(a, b) {
  return String(b.date || '').localeCompare(String(a.date || '')) ||
         String(b.created_at || '').localeCompare(String(a.created_at || ''));
}
// 員工：睇全部會議記錄（唯讀）
app.get('/api/meetings', authRequired('employee'), async (req, res) => {
  try {
    const list = await loadMeetings();
    res.json({ success: true, meetings: list.sort(meetingSort) });
  } catch (e) {
    res.status(500).json({ success: false, error: '載入失敗' });
  }
});
// admin：管理列表（同員工一樣內容，方便核對）
app.get('/api/admin/meetings', authRequired('admin'), requirePermission('meetings'), async (req, res) => {
  try {
    const list = await loadMeetings();
    res.json({ success: true, meetings: list.sort(meetingSort) });
  } catch (e) {
    res.status(500).json({ success: false, error: '載入失敗' });
  }
});
// admin：新增會議記錄
app.post('/api/admin/meetings', authRequired('admin'), requirePermission('meetings'), async (req, res) => {
  try {
    const { title, date, content } = req.body || {};
    if (!String(title || '').trim()) return res.status(400).json({ success: false, error: '請填標題' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return res.status(400).json({ success: false, error: '日期格式錯誤 (YYYY-MM-DD)' });
    if (!String(content || '').trim()) return res.status(400).json({ success: false, error: '請填會議內容' });
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    const list = await loadMeetings();
    const m = {
      id: Date.now(),
      title: String(title).trim().slice(0, 120),
      date: String(date),
      content: String(content),
      created_at: nowStr(),
      by: req.session.user_id,
      by_name: (me && (me.display_name || me.username)) || ('admin#' + req.session.user_id)
    };
    list.push(m);
    await saveJSON(MEETINGS_FILE, list);
    res.json({ success: true, meeting: m });
  } catch (e) {
    res.status(500).json({ success: false, error: '儲存失敗' });
  }
});
// admin：刪除會議記錄
app.delete('/api/admin/meetings/:id', authRequired('admin'), requirePermission('meetings'), async (req, res) => {
  try {
    let list = await loadMeetings();
    const before = list.length;
    list = list.filter(m => String(m.id) !== String(req.params.id));
    if (list.length === before) return res.status(404).json({ success: false, error: '找不到記錄（可能已刪除）' });
    await saveJSON(MEETINGS_FILE, list);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// ===== 員工自助：我的當月 OT（只讀，鎖 session，只返自己）=====
app.get('/api/worktime/my-ot', authRequired('employee'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7); // 預設當月 YYYY-MM
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const reports = await buildMonthlyOt(month);
    // 只回傳登入者自己一份（靠 session user_id，唔接受任何 emp 參數）
    const report = reports.find(r => r.emp_id === req.session.user_id) || null;
    res.json({ success: true, month, report });
  } catch (e) {
    res.status(500).json({ success: false, error: '計算失敗' });
  }
});

// ===== 技術員考試津貼 Allowance（2026-09-10）=====
const AAL = require('./allowance_logic.js'); // 共用計算邏輯（active interval + suspensions 模型）
const ALLOWANCE_TOPICS = [1, 2, 3, 4, 7, 8];
const ALLOWANCE_AMOUNT = 400;
const ALLOWANCE_TOPIC_NAMES = { 1: 'IPM', 2: 'BIOKILL', 3: '白蟻', 4: '職安', 7: '蒼蠅鼠患', 8: '蟑螂' };
// 免津貼職級：主管 + 見習主管 + 管理層（新 key）；另加舊 key alias (a/b/c/g) 頂住 deploy↔搬數據空窗，搬完後無害
const ALLOWANCE_EXEMPT = new Set(['supervisor', 'P.supervisor', 'AAM', 'DGM', 'GM', 'OPM', 'a', 'b', 'c', 'g']);
function ymIndex(ym) { const [y, m] = ym.split('-').map(Number); return y * 12 + (m - 1); }
function inWin(ym, start, end) { const i = ymIndex(ym); return ymIndex(start) <= i && i <= ymIndex(end); }

// 自動 mark 津貼（task #80）：考試提交(自動批改級別) / 作文批改 之後，
// 按 (員工 emp_number, 卷, 考試月) 增量更新 allowance store。
// 唔 reseed —— 直接 load 線上/本地現有 store（已經係 seed baseline），apply 事件，save。
// 同一 (考試月, 結果) 已 apply 過就 skip，避免 double-apply（提交 dedup + admin 重批改都安全）。
async function applyAllowanceEvent(empNumber, topicId, examYM, passed, source, actor) {
  try {
    if (!AAL.ALLOWANCE_TOPICS.includes(Number(topicId))) return; // 技術員手冊(5)/Old Topic 6(6) 唔計津貼
    const store = await loadJSON('allowance.json', {});
    if (!store[empNumber]) return; // 非 eligible 員工（管理層/豁免級）store 冇 entry，skip
    const rec = store[empNumber][topicId];
    if (rec && rec.history && rec.history.some(h =>
      h.exam_month === examYM && (passed ? String(h.result).startsWith('pass') : h.result === 'fail'))) {
      return; // 已 apply 過，skip
    }
    // 補考辨識：若呢個考試月啱啱係某個未完成 suspension 嘅補考月 → 當補考處理
    // （合格 → 解除停津貼 + 標記 makeup_done_month；唔合格 → 再停 3 個月 + 再排補考）
    const existingRec = store[empNumber][topicId];
    const openSus = (existingRec && Array.isArray(existingRec.suspensions))
      ? existingRec.suspensions.filter(s => s && !s.makeup_done_month && s.makeup_month === examYM)
      : [];
    if (openSus.length) {
      if (passed) AAL.applyMakeupPass(store, empNumber, topicId, examYM);
      else AAL.applyMakeupFail(store, empNumber, topicId, examYM);
    } else {
      AAL.applyExamEvent(store, empNumber, topicId, examYM, passed);
    }
    // 記 audit 痕跡：邊個卷咩時候 mark 咗（來源 + 操作者 + 真實時間）
    const r2 = store[empNumber][topicId];
    const nowIso = new Date().toISOString();
    r2.last_auto_update = nowIso;
    r2.audit = r2.audit || [];
    r2.audit.push({ at: nowIso, source: source || 'unknown', actor: actor || '', exam_month: examYM, result: passed ? 'pass' : 'fail' });
    await saveJSON('allowance.json', store);
  } catch (e) {
    console.error('[allowance] auto-mark failed', empNumber, topicId, examYM, e && e.message);
  }
}

app.get('/api/admin/allowance', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const store = await loadJSON('allowance.json', {});
    const employees = await loadJSON('employees.json', []);
    const commendations = await loadCommendations();
    const commendationPer = commendationPerEmp(commendationRowsForMonth(commendations, month));
    const rows = [];
    let grandTotal = 0;
    let lastAutoUpdate = null;
    const makeupDue = [];
    for (const emp of employees) {
      if (ALLOWANCE_EXEMPT.has(emp.level)) continue;
      if (String(emp.emp_number || '').startsWith('TEST')) continue;
      const recs = store[emp.emp_number] || {};
      const am = AAL.allowanceForMonth(store, emp.emp_number, month);
      const commAmt = commendationPer.get(String(emp.emp_number)) || 0;
      // 6 卷全部列埋 mark 痕跡（包括 suspended 卷），唔只 active 卷
      const breakdown = ALLOWANCE_TOPICS.map(t => {
        const r = recs[t];
        const lastAudit = (r && r.audit && r.audit.length) ? r.audit[r.audit.length - 1] : null;
        const lastHist = (r && r.history && r.history.length) ? r.history[r.history.length - 1] : null;
        if (r && r.last_auto_update && (!lastAutoUpdate || r.last_auto_update > lastAutoUpdate)) lastAutoUpdate = r.last_auto_update;
        // 受影響區間：當月是否處於 suspension 內（用於 UI 紅字醒目提示）
        const suspendedNow = r && r.suspensions && r.suspensions.some(s => {
          return AAL.monthsBetween(s.start, month) >= 0 && AAL.monthsBetween(month, s.end) >= 0;
        });
        // 顯示用津貼期：該卷喺查詢月份所屬嘅 6 個月 cycle（例 IPM 2026-09~2027-02）
        const cyc = AAL.allowanceCycleWindow(t, month);
        return {
          topic: t, name: ALLOWANCE_TOPIC_NAMES[t],
          window: cyc ? (cyc.start + '~' + cyc.end) : ((r ? r.active_start : '') + '~' + (r ? r.active_end : '')),
          baselineWindow: (r ? r.active_start : '') + '~' + (r ? r.active_end : ''),
          active: am.lines.some(l => l.topic === t),
          suspendedNow: !!suspendedNow,
          suspensions: (r && r.suspensions) || [],
          markedAt: lastAudit ? lastAudit.at : (r && r.last_auto_update) || null,
          markedSource: lastAudit ? lastAudit.source : null,
          markedActor: lastAudit ? lastAudit.actor : null,
          lastExamMonth: lastHist ? lastHist.exam_month : null,
          lastResult: lastHist ? lastHist.result : null
        };
      });
      grandTotal += am.total;
      rows.push({ emp_number: emp.emp_number, name: emp.name, level: emp.level, total: am.total, activeCount: am.activeCount, breakdown, commendation: commAmt });
      // 補考到期：有 suspension 且補考月 <= 當月 且未補考
      for (const t of ALLOWANCE_TOPICS) {
        const r = recs[t];
        if (r && r.suspensions) {
          for (const s of r.suspensions) {
            if (s.makeup_month && !s.makeup_done_month && AAL.monthsBetween(month, s.makeup_month) >= 0) {
              makeupDue.push({ emp_number: emp.emp_number, name: emp.name, topic: t, topic_name: ALLOWANCE_TOPIC_NAMES[t], makeup_month: s.makeup_month, suspended_window: s.start + '~' + s.end });
            }
          }
        }
      }
    }
    rows.sort((a, b) => b.total - a.total);
    makeupDue.sort((a, b) => (a.makeup_month || '').localeCompare(b.makeup_month || ''));
    res.json({ success: true, month, rows, grandTotal, makeupDue, lastAutoUpdate,
      commendationTotal: Math.round([...commendationPer.values()].reduce((s, v) => s + v, 0) * 100) / 100,
      topicNames: ALLOWANCE_TOPIC_NAMES });
  } catch (e) {
    res.status(500).json({ success: false, error: '計算失敗' });
  }
});

// ===== 員工自助：我的考試津貼（只讀，鎖 session，只返自己）=====
app.get('/api/allowance/me', authRequired('employee'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(404).json({ success: false, error: '員工不存在' });
    // 管理層職級不設津貼
    if (ALLOWANCE_EXEMPT.has(emp.level)) {
      return res.json({ success: true, month, exempt: true, amount: ALLOWANCE_AMOUNT, topicNames: ALLOWANCE_TOPIC_NAMES });
    }
    const store = await loadJSON('allowance.json', {});
    const recs = store[emp.emp_number] || {};
    const am = AAL.allowanceForMonth(store, emp.emp_number, month);
    // 6 卷全部列埋狀態（領取中 / 停發中 / 未考核），方便員工自己睇
    const breakdown = ALLOWANCE_TOPICS.map(t => {
      const r = recs[t];
      const lastHist = (r && r.history && r.history.length) ? r.history[r.history.length - 1] : null;
      const activeSusp = (r && r.suspensions) ? r.suspensions.find(s => AAL.monthsBetween(s.start, month) >= 0 && AAL.monthsBetween(month, s.end) >= 0) : null;
      const cyc = AAL.allowanceCycleWindow(t, month);
      return {
        topic: t,
        name: ALLOWANCE_TOPIC_NAMES[t],
        window: cyc ? (cyc.start + '~' + cyc.end) : (r ? (r.active_start + '~' + r.active_end) : ''),
        active: am.lines.some(l => l.topic === t),
        suspendedNow: !!activeSusp,
        makeupMonth: activeSusp ? activeSusp.makeup_month : null,
        lastExamMonth: lastHist ? lastHist.exam_month : null,
        lastResult: lastHist ? lastHist.result : null
      };
    });
    res.json({
      success: true, month, exempt: false,
      total: am.total, activeCount: am.activeCount, amount: ALLOWANCE_AMOUNT,
      breakdown, topicNames: ALLOWANCE_TOPIC_NAMES
    });
  } catch (e) {
    res.status(500).json({ success: false, error: '計算失敗' });
  }
});

// ===== 客戶讚賞信獎賞金（2026-12-07）=====
// 客戶 send 讚賞信 → 獎賞該 team 技術員；每張可自訂每人金額（預設 $200）。
// 資料獨立存 commendation_rewards.json，唔撈 allowance.json / 考試津貼。
// 月份歸屬用 record.date 嘅 YYYY-MM。
const COMMENDATIONS_FILE = 'commendation_rewards.json';
const COMMENDATION_DEFAULT_AMOUNT = 200;
async function loadCommendations() {
  const list = await loadJSON(COMMENDATIONS_FILE, []);
  return Array.isArray(list) ? list : [];
}
function commendationRowsForMonth(list, month) {
  return (list || []).filter(r => r && String(r.date || '').slice(0, 7) === month);
}
function commendationPerEmp(rows) {
  const per = new Map();
  for (const r of rows || []) {
    const amount = Number(r.amount_per_person != null ? r.amount_per_person : COMMENDATION_DEFAULT_AMOUNT);
    if (!isFinite(amount) || amount <= 0) continue;
    for (const n of (r.members || [])) {
      const key = String(n);
      per.set(key, Math.round(((per.get(key) || 0) + amount) * 100) / 100);
    }
  }
  return per;
}
async function commendationTotalForEmp(list, month, empNumber) {
  const rows = commendationRowsForMonth(list, month);
  const per = commendationPerEmp(rows);
  return per.get(String(empNumber)) || 0;
}

// admin：列出某月讚賞信（附全體 active 技術員名單，方便前端下拉）
app.get('/api/admin/commendations', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const all = await loadCommendations();
    const rows = commendationRowsForMonth(all, month).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const employees = await loadJSON('employees.json', []);
    const staff = employees.filter(e => e && e.active !== 0 && !String(e.emp_number || '').startsWith('TEST'))
      .map(e => ({ emp_number: e.emp_number, name: e.name, level: e.level }));
    res.json({ success: true, month, rows, staff, defaultAmount: COMMENDATION_DEFAULT_AMOUNT,
      totalAmount: Math.round([...commendationPerEmp(rows).values()].reduce((s, v) => s + v, 0) * 100) / 100 });
  } catch (e) {
    res.status(500).json({ success: false, error: '載入失敗' });
  }
});

// admin：新增讚賞信紀錄
app.post('/api/admin/commendations', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    const b = req.body || {};
    const date = String(b.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success: false, error: '日期格式錯誤 (YYYY-MM-DD)' });
    const customerNo = String(b.customer_no || '').trim().slice(0, 60);
    if (!customerNo) return res.status(400).json({ success: false, error: '請填客戶編號' });
    const content = String(b.content || '').trim().slice(0, 2000);
    if (!content) return res.status(400).json({ success: false, error: '請填讚賞內容' });
    let members = Array.isArray(b.members) ? b.members : [];
    members = [...new Set(members.map(m => String(m || '').trim()).filter(Boolean))];
    if (!members.length) return res.status(400).json({ success: false, error: '請揀至少一位技術員' });
    const amount = Number(b.amount_per_person);
    if (!isFinite(amount) || amount <= 0 || amount > 100000) return res.status(400).json({ success: false, error: '每人金額無效' });
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    const list = await loadCommendations();
    const rec = {
      id: Date.now(), date, customer_no: customerNo, members, content,
      amount_per_person: Math.round(amount * 100) / 100,
      created_at: nowStr(), by: req.session.user_id,
      by_name: (me && (me.display_name || me.username)) || ('admin#' + req.session.user_id)
    };
    list.push(rec);
    await saveJSON(COMMENDATIONS_FILE, list);
    res.json({ success: true, record: rec });
  } catch (e) {
    res.status(500).json({ success: false, error: '儲存失敗' });
  }
});

// admin：刪除讚賞信紀錄
app.delete('/api/admin/commendations/:id', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    const list = await loadCommendations();
    const before = list.length;
    const next = list.filter(r => String(r.id) !== String(req.params.id));
    if (next.length === before) return res.status(404).json({ success: false, error: '找不到記錄（可能已刪除）' });
    await saveJSON(COMMENDATIONS_FILE, next);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// 員工自助：我嘅讚賞信（只讀，鎖 session，只返自己有份嗰啲）
app.get('/api/commendations/me', authRequired('employee'), async (req, res) => {
  try {
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(404).json({ success: false, error: '員工不存在' });
    const me = String(emp.emp_number || '');
    const all = await loadCommendations();
    const mine = (all || []).filter(r => r && (r.members || []).some(m => String(m) === me));
    mine.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const rows = mine.map(r => ({
      id: r.id, date: r.date, customer_no: r.customer_no || '',
      content: r.content || '', amount: Number(r.amount_per_person != null ? r.amount_per_person : COMMENDATION_DEFAULT_AMOUNT),
      member_count: (r.members || []).length
    }));
    const total = Math.round(rows.reduce((s, r) => s + (isFinite(r.amount) ? r.amount : 0), 0) * 100) / 100;
    res.json({ success: true, emp_number: me, rows, total });
  } catch (e) {
    res.status(500).json({ success: false, error: '載入失敗' });
  }
});

app.get('/api/admin/allowance/export', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).send('月份格式錯誤 (YYYY-MM)');
    const store = await loadJSON('allowance.json', {});
    const employees = await loadJSON('employees.json', []);
    const commendations = await loadCommendations();
    const commendationPer = commendationPerEmp(commendationRowsForMonth(commendations, month));
    const rows = [];
    let grandTotal = 0;
    let commendationGrand = 0;
    for (const emp of employees) {
      if (ALLOWANCE_EXEMPT.has(emp.level)) continue;
      if (String(emp.emp_number || '').startsWith('TEST')) continue;
      const recs = store[emp.emp_number] || {};
      const am = AAL.allowanceForMonth(store, emp.emp_number, month);
      const commAmt = commendationPer.get(String(emp.emp_number)) || 0;
      commendationGrand += commAmt;
      // 6 卷全列，清楚標示 active / 不合格 / 補考狀態
      const parts = ALLOWANCE_TOPICS.map(t => {
        const r = recs[t];
        const name = ALLOWANCE_TOPIC_NAMES[t];
        const cyc = AAL.allowanceCycleWindow(t, month);
        const win = cyc ? (cyc.start + '~' + cyc.end) : ((r ? r.active_start : '') + '~' + (r ? r.active_end : ''));
        const isActive = am.lines.some(l => l.topic === t);
        if (!isActive && r && r.suspensions && r.suspensions.length) {
          const s = r.suspensions[r.suspensions.length - 1];
          const examMonth = r.history && r.history.length ? r.history[r.history.length - 1].exam_month : '';
          if (s.makeup_done_month) {
            return `${name}(${win}) ✓ 已補考${s.makeup_done_month}`;
          }
          return `${name}(${win}) ❌ ${examMonth}不合格 補考${s.makeup_month || ''}`;
        }
        return `${name}(${win}) ${isActive ? '✓' : '—'}`;
      });
      // 備註欄：集中寫 suspended 摘要
      const remarks = ALLOWANCE_TOPICS.map(t => {
        const r = recs[t];
        if (!r || !r.suspensions || !r.suspensions.length) return null;
        const s = r.suspensions[r.suspensions.length - 1];
        const examMonth = r.history && r.history.length ? r.history[r.history.length - 1].exam_month : '';
        if (s.makeup_done_month) return `${ALLOWANCE_TOPIC_NAMES[t]} 已於 ${s.makeup_done_month} 補考合格`;
        return `${ALLOWANCE_TOPIC_NAMES[t]} ${examMonth} 不合格，補考 ${s.makeup_month || ''}`;
      }).filter(Boolean);
      grandTotal += am.total;
      rows.push([emp.emp_number, emp.name, emp.level, am.total, am.activeCount, parts.join(' / '), remarks.join('；'), commAmt]);
    }
    const aoa = [['技術員考試津貼出糧表 — ' + month], []];
    aoa.push(['員工編號', '姓名', '職級', '當月津貼(HKD)', 'Active卷數', '津貼明細 (卷 / window / 狀態)', '備註 (不合格/補考)', '讚賞信獎賞(HKD)']);
    for (const r of rows) aoa.push(r);
    aoa.push([]); aoa.push(['合計', '', '', grandTotal, '', '', '', Math.round(commendationGrand * 100) / 100]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 14 }, { wch: 16 }, { wch: 10 }, { wch: 16 }, { wch: 12 }, { wch: 80 }, { wch: 50 }, { wch: 18 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Allowance ' + month);

    // ===== 夜急單津貼獨立 sheet（2026-12-01）=====
    // 同一份 Excel 多加一個分頁，方便會計計糧；只讀 existing 資料，唔寫 prod。
    // 只列「已批准」先至係實際要出糧嘅錢；pending / rejected 照列但標明狀態，避免會計誤計。
    try {
      const wtRows = (await loadJSON(WORKTIME_FILE, [])).filter(r => (r.date || '').startsWith(month + '-'));
      const nightDec = await loadJSON(NIGHT_APPROVALS_FILE, {});
      const nightJobs = buildNightJobOverview(wtRows, nightDec && typeof nightDec === 'object' ? nightDec : {});
      const nAoa = [['夜急單津貼批核 — ' + month], []];
      nAoa.push(['每張 $300 由當日隊員平分；只有「已批准」會計入出糧。']);
      nAoa.push([]);
      nAoa.push(['日期', '單號', '隊員', '分攤人數', '每人金額(HKD)', '狀態', '批准人', '批准日期']);
      const statusText = { approved: '已批准', pending: '待批准', rejected: '已拒絕' };
      let approvedJobs = 0, approvedTotal = 0;
      const perEmp = new Map();
      for (const j of nightJobs) {
        nAoa.push([j.date, j.client_no || '—', (j.members || []).join('、'), j.heads, j.share,
          statusText[j.status] || j.status, j.decided_by || '—', j.decided_at || '—']);
        if (j.status === 'approved') {
          approvedJobs++;
          approvedTotal += j.total;
          for (const m of (j.members || [])) perEmp.set(m, Math.round(((perEmp.get(m) || 0) + j.share) * 100) / 100);
        }
      }
      if (!nightJobs.length) nAoa.push(['本月無夜急單津貼記錄']);
      nAoa.push([]);
      nAoa.push(['已批准張數', approvedJobs, '津貼總額(HKD)', Math.round(approvedTotal * 100) / 100]);
      nAoa.push([]);
      const summaryTitleRow = nAoa.length;
      nAoa.push(['按隊員汇总（只計已批准）']);
      nAoa.push(['隊員', '每人津貼合計(HKD)']);
      if (perEmp.size) {
        for (const [m, v] of [...perEmp.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) nAoa.push([m, v]);
      } else {
        nAoa.push(['—', 0]);
      }
      const nws = XLSX.utils.aoa_to_sheet(nAoa);
      nws['!cols'] = [{ wch: 14 }, { wch: 12 }, { wch: 46 }, { wch: 12 }, { wch: 16 }, { wch: 12 }, { wch: 24 }, { wch: 14 }];
      // merge 標題 / 提示 / 汇总標題，避免文字被相鄰格 cut 掉
      nws['!merges'] = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 7 } },
        { s: { r: 2, c: 0 }, e: { r: 2, c: 7 } },
        { s: { r: summaryTitleRow, c: 0 }, e: { r: summaryTitleRow, c: 1 } }
      ];
      XLSX.utils.book_append_sheet(wb, nws, '夜急單津貼 ' + month);
    } catch (e) {
      console.error('[allowance export] 夜急單津貼 sheet 失敗（唔影響原本津貼 sheet）', e && e.message);
    }

    // ===== 客戶讚賞信獎賞金 獨立 sheet（2026-12-07）=====
    // 每張讚賞信逐條列，每人金額可自訂（預設 $200）；按隊員汇总畀會計直接計糧。
    try {
      const cRows = commendationRowsForMonth(commendations, month)
        .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
      const cPer = commendationPerEmp(cRows);
      const cAoa = [['客戶讚賞信獎賞金 — ' + month], []];
      cAoa.push(['每張讚賞信每位列出嘅技術員各得指定金額（預設 HKD 200）；同一技術員月內多張會逐張累加。']);
      cAoa.push([]);
      cAoa.push(['日期', '客戶編號', '技術員', '人數', '每人金額(HKD)', '該張總額(HKD)', '讚賞內容', '登記人', '登記時間']);
      let cTotal = 0;
      for (const r of cRows) {
        const amt = Number(r.amount_per_person != null ? r.amount_per_person : COMMENDATION_DEFAULT_AMOUNT);
        const heads = (r.members || []).length;
        const rowTotal = Math.round(amt * heads * 100) / 100;
        cTotal += rowTotal;
        cAoa.push([r.date, r.customer_no || '—', (r.members || []).join('、'), heads, amt, rowTotal,
          r.content || '', r.by_name || '—', r.created_at || '—']);
      }
      if (!cRows.length) cAoa.push(['本月無讚賞信獎賞記錄']);
      cAoa.push([]);
      cAoa.push(['讚賞信張數', cRows.length, '獎賞總額(HKD)', Math.round(cTotal * 100) / 100]);
      cAoa.push([]);
      const cSummaryTitleRow = cAoa.length;
      cAoa.push(['按隊員汇总（每人每張計一次）']);
      cAoa.push(['技術員', '獎賞合計(HKD)']);
      if (cPer.size) {
        for (const [m, v] of [...cPer.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) cAoa.push([m, v]);
      } else {
        cAoa.push(['—', 0]);
      }
      const cws = XLSX.utils.aoa_to_sheet(cAoa);
      cws['!cols'] = [{ wch: 14 }, { wch: 14 }, { wch: 40 }, { wch: 10 }, { wch: 16 }, { wch: 16 }, { wch: 60 }, { wch: 20 }, { wch: 20 }];
      cws['!merges'] = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 8 } },
        { s: { r: 2, c: 0 }, e: { r: 2, c: 8 } },
        { s: { r: cSummaryTitleRow, c: 0 }, e: { r: cSummaryTitleRow, c: 1 } }
      ];
      XLSX.utils.book_append_sheet(wb, cws, '讚賞信獎賞 ' + month);
    } catch (e) {
      console.error('[allowance export] 讚賞信獎賞 sheet 失敗（唔影響原本津貼 sheet）', e && e.message);
    }

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="allowance_' + month + '.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) {
    res.status(500).send('匯出失敗');
  }
});

// ===== Module 7: 保證薪酬 / 包薪 (Guaranteed Pay) =====
const GP_FILE = 'guaranteed_pay.json';
const GP_CATEGORIES = ['考試不合格', '遲到', '病假', '客戶投訴', '損壞物品', '交通意外', '其他'];
const GP_LEVELS = ['supervisor', 'D.supervisor', 'senior', 'junior'];
const GP_LEVEL_LABELS = { supervisor: '技術員主管 Supervisor', 'D.supervisor': '副主管 Deputy', senior: '高級技術員 Senior', junior: '初級技術員 Junior' };

function gpKey(level, driving) { return level + ':' + (driving ? '1' : '0'); }
function shiftYM(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const idx = y * 12 + (m - 1) + delta;
  return Math.floor(idx / 12) + '-' + String((idx % 12) + 1).padStart(2, '0');
}
function hhmmToMin(v) {
  if (typeof v !== 'string') return null;
  const m = v.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}
async function loadGp() {
  const g = await loadJSON(GP_FILE, {});
  return {
    levels: g.levels && typeof g.levels === 'object' ? g.levels : {},
    driving_qual: g.driving_qual && typeof g.driving_qual === 'object' ? g.driving_qual : {},
    incidents: Array.isArray(g.incidents) ? g.incidents : [],
    decisions: Array.isArray(g.decisions) ? g.decisions : []
  };
}
// 參考數據（只供 Admin 參考，唔會自動判定）：遲到次數 + 病假天數，由 worktime 計
async function computeGpRefs(prevMonth) {
  const refs = {};
  const ensure = (n) => { if (!refs[n]) refs[n] = { lateCount: 0, sickDays: 0, lateDates: [], sickDates: [] }; return refs[n]; };
  let wt = [];
  try { wt = await loadJSON('worktime.json', []); } catch (e) { wt = []; }
  const monthRecs = wt.filter(r => r && r.date && String(r.date).slice(0, 7) === prevMonth);
  // 工時模組係「每人每日一條記錄」，每條記錄嘅 members[] 只係記低同組同事（成員本身冇自己時間）。
  // 所以遲到 / 病假一定要用「本人自己嗰條記錄」嘅時間，唔可以將 submitter 嘅時間套落全組人度。
  // 只有當某位成員喺同一日完全冇自己嘅記錄時，先 fallback 借用嗰條記錄嘅時間。
  const owners = new Set();
  for (const rec of monthRecs) {
    if (rec.emp_number) owners.add(String(rec.emp_number) + '|' + String(rec.date).slice(0, 10));
  }
  for (const rec of monthRecs) {
    const dateKey = String(rec.date).slice(0, 10);
    const nums = new Set();
    if (rec.emp_number) nums.add(String(rec.emp_number));
    if (Array.isArray(rec.members)) for (const mm of rec.members) {
      if (!mm || !mm.emp_number) continue;
      const n = String(mm.emp_number);
      if (!owners.has(n + '|' + dateKey)) nums.add(n); // 冇自己記錄先借用
    }
    const sched = hhmmToMin(rec.schedule_in);
    const actual = hhmmToMin(rec.actual_in);
    const isLate = sched != null && actual != null && actual > sched;
    const isSick = rec.day_status === '病假';
    if (!isLate && !isSick) continue;
    for (const n of nums) {
      const r = ensure(n);
      if (isLate) { r.lateCount++; r.lateDates.push(dateKey); }
      if (isSick) { r.sickDays++; r.sickDates.push(dateKey); }
    }
  }
  // 日期排序 + 去重（同一人同一日只計一次；次數跟去重後日期一致）
  for (const r of Object.values(refs)) {
    r.lateDates = [...new Set(r.lateDates)].sort();
    r.sickDates = [...new Set(r.sickDates)].sort();
    r.lateCount = r.lateDates.length;
    r.sickDays = r.sickDates.length;
  }
  return refs;
}
// 參考數據：上月考試唔合格邊份卷（由 allowance store 讀）
async function computeGpExamFails(prevMonth) {
  const fails = {};
  let store = {};
  try { store = await loadJSON('allowance.json', {}); } catch (e) { store = {}; }
  for (const [empNo, recs] of Object.entries(store || {})) {
    for (const [topic, r] of Object.entries(recs || {})) {
      if (!r || !Array.isArray(r.history)) continue;
      for (const h of r.history) {
        if (h && h.exam_month === prevMonth && String(h.result).startsWith('fail')) {
          (fails[empNo] = fails[empNo] || []).push(ALLOWANCE_TOPIC_NAMES[topic] || ('Topic ' + topic));
        }
      }
    }
  }
  return fails;
}

// 考試唔合格 → 包薪自動停用區間（公司規則）：
//   出事下一個月起停，一直停到「補考嗰個月」為止（即 Fail 月+1 ~ Fail 月+3）
//   補考合格 → 記錄 makeup_done_month，由「補考月+1」起自動恢復
//   補考再唔合格 → 由 applyMakeupFail 產生新 suspension，無縫接住繼續停
async function computeGpExamBlocks() {
  const blocks = {};
  let store = {};
  try { store = await loadJSON('allowance.json', {}); } catch (e) { store = {}; }
  for (const [empNo, recs] of Object.entries(store || {})) {
    for (const [topic, r] of Object.entries(recs || {})) {
      if (!r || !Array.isArray(r.suspensions)) continue;
      for (const s of r.suspensions) {
        if (!s || !s.start) continue;
        const startPay = shiftYM(s.start, 1);                                   // 出事下一個月先開始停
        const endPay = s.makeup_done_month ? s.makeup_done_month : (s.makeup_month || shiftYM(s.end || s.start, 1));
        (blocks[empNo] = blocks[empNo] || []).push({
          topic: Number(topic), topic_name: ALLOWANCE_TOPIC_NAMES[topic] || ('Topic ' + topic),
          exam_month: s.start, makeup_month: s.makeup_month, makeup_done_month: s.makeup_done_month || null,
          start_pay: startPay, end_pay: endPay
        });
      }
    }
  }
  return blocks;
}

app.get('/api/admin/guaranteed-pay', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const prevMonth = shiftYM(month, -1);
    const gp = await loadGp();
    const employees = await loadJSON('employees.json', []);
    const refs = await computeGpRefs(prevMonth);
    const examFails = await computeGpExamFails(prevMonth);
    const examBlocks = await computeGpExamBlocks();
    const rows = [];
    let nGranted = 0, nSuspended = 0, nPending = 0, nAuto = 0;
    for (const emp of employees) {
      if (!GP_LEVELS.includes(emp.level)) continue;
      if (String(emp.emp_number || '').startsWith('TEST')) continue;
      const empNo = String(emp.emp_number);
      const hasDriving = !!gp.driving_qual[empNo];
      const amount = gp.levels[gpKey(emp.level, hasDriving)] || null;
      const dec = gp.decisions.find(d => String(d.emp_number) === empNo && d.month === month);
      const empBlocks = (examBlocks[empNo] || []).sort((a, b) => a.start_pay.localeCompare(b.start_pay));
      const examHit = empBlocks.find(b => b.start_pay <= month && month <= b.end_pay) || null;
      const autoSusp = !!examHit;
      const status = dec ? dec.status : (autoSusp ? 'suspended' : 'granted');
      const overrideGranted = !!(dec && dec.status === 'granted' && autoSusp); // 人手放行（系統本來建議停）
      // 該員工所有違規記錄（任何月份）——UI 會分辨邊啲屬於本頁參考月、邊啲屬其他月
      const inc = gp.incidents
        .filter(i => String(i.emp_number) === empNo)
        .sort((a, b) => String(b.month || '').localeCompare(String(a.month || '')) || (b.id - a.id));
      const incPrev = inc.filter(i => i.month === prevMonth);
      if (status === 'suspended') { nSuspended++; if (!dec) nAuto++; } else nGranted++;
      if (!dec && incPrev.length) nPending++;
      rows.push({
        emp_number: empNo, name: emp.name, level: emp.level,
        level_label: GP_LEVEL_LABELS[emp.level] || emp.level,
        has_driving: hasDriving,
        guaranteed_amount: amount,
        status, decision_note: dec ? (dec.note || '') : '', decided_by: dec ? dec.by : null, decided_at: dec ? dec.at : null,
        incidents: inc,
        exam_auto: examHit,
        exam_blocks: empBlocks,
        status_source: dec ? 'manual' : (autoSusp ? 'auto' : 'default'),
        override_granted: overrideGranted,
        refs: { lateCount: (refs[empNo] || {}).lateCount || 0, sickDays: (refs[empNo] || {}).sickDays || 0, lateDates: (refs[empNo] || {}).lateDates || [], sickDates: (refs[empNo] || {}).sickDates || [], examFails: examFails[empNo] || [] }
      });
    }
    rows.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'suspended' ? -1 : 1;
      const la = GP_LEVELS.indexOf(a.level), lb = GP_LEVELS.indexOf(b.level);
      if (la !== lb) return la - lb;
      return String(a.emp_number).localeCompare(String(b.emp_number));
    });
    res.json({ success: true, month, prevMonth, levels: gp.levels, categories: GP_CATEGORIES, levelLabels: GP_LEVEL_LABELS, rows, stats: { granted: nGranted, suspended: nSuspended, pending: nPending, auto: nAuto } });
  } catch (e) {
    console.error('[guaranteed-pay] list failed', e && e.message);
    res.status(500).json({ success: false, error: '載入失敗' });
  }
});

app.post('/api/admin/guaranteed-pay/levels', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const levels = req.body && req.body.levels;
    if (!levels || typeof levels !== 'object') return res.status(400).json({ success: false, error: 'levels 格式錯誤' });
    const gp = await loadGp();
    for (const lv of GP_LEVELS) for (const d of [0, 1]) {
      const k = gpKey(lv, d === 1);
      const v = levels[k];
      if (v === '' || v === null || v === undefined) delete gp.levels[k];
      else gp.levels[k] = Number(v) || 0;
    }
    await saveJSON(GP_FILE, gp);
    res.json({ success: true, levels: gp.levels });
  } catch (e) { res.status(500).json({ success: false, error: '儲存失敗' }); }
});

app.post('/api/admin/guaranteed-pay/driving', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const empNo = String((req.body && req.body.emp_number) || '');
    const val = !!(req.body && req.body.has_driving);
    if (!empNo) return res.status(400).json({ success: false, error: '缺少員工編號' });
    const gp = await loadGp();
    gp.driving_qual[empNo] = val;
    await saveJSON(GP_FILE, gp);
    res.json({ success: true, emp_number: empNo, has_driving: val });
  } catch (e) { res.status(500).json({ success: false, error: '儲存失敗' }); }
});

app.post('/api/admin/guaranteed-pay/incidents', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const b = req.body || {};
    const empNo = String(b.emp_number || '');
    const month = String(b.month || '');
    const category = String(b.category || '');
    if (!empNo || !/^\d{4}-\d{2}$/.test(month) || !GP_CATEGORIES.includes(category)) {
      return res.status(400).json({ success: false, error: '資料不完整或類別無效' });
    }
    const gp = await loadGp();
    const id = gp.incidents.length ? Math.max(...gp.incidents.map(x => x.id)) + 1 : 1;
    gp.incidents.push({ id, emp_number: empNo, month, category, note: String(b.note || '').slice(0, 300), by: req.session ? (req.session.username || '') : '', at: new Date().toISOString() });
    await saveJSON(GP_FILE, gp);
    res.json({ success: true, id });
  } catch (e) { res.status(500).json({ success: false, error: '新增失敗' }); }
});

app.delete('/api/admin/guaranteed-pay/incidents/:id', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const gp = await loadGp();
    gp.incidents = gp.incidents.filter(i => i.id !== id);
    await saveJSON(GP_FILE, gp);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: '刪除失敗' }); }
});

// 一鍵帶入：將 prevMonth 參考數據（考試唔合格 / 遲到 / 病假）自動建立違規記錄
app.post('/api/admin/guaranteed-pay/auto-incidents', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const b = req.body || {};
    let month = String(b.month || '').trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '月份格式錯誤 (YYYY-MM)' });
    const prevMonth = shiftYM(month, -1);
    const gp = await loadGp();
    const employees = await loadJSON('employees.json', []);
    const refs = await computeGpRefs(prevMonth);
    const examFails = await computeGpExamFails(prevMonth);
    let nextId = gp.incidents.length ? Math.max(...gp.incidents.map(x => Number(x.id) || 0)) + 1 : 1;
    const by = req.session ? (req.session.username || '') : '';
    const fmtDates = (ds) => (ds || []).map(d => { const p = String(d).split('-'); return p.length === 3 ? (Number(p[1]) + '/' + Number(p[2])) : d; }).join('、');
    const added = [], skipped = [], updated = [];
    for (const emp of employees) {
      if (!GP_LEVELS.includes(emp.level)) continue;
      if (String(emp.emp_number || '').startsWith('TEST')) continue;
      const empNo = String(emp.emp_number);
      const r = refs[empNo] || {};
      const fails = examFails[empNo] || [];
      const items = [];
      if (fails.length) items.push({ category: '考試不合格', note: fails.join('、') });
      if (r.lateCount) items.push({ category: '遲到', note: r.lateCount + ' 次（' + fmtDates(r.lateDates) + '）' });
      if (r.sickDays) items.push({ category: '病假', note: r.sickDays + ' 日（' + fmtDates(r.sickDates) + '）' });
      for (const it of items) {
        const dup = gp.incidents.find(i => String(i.emp_number) === empNo && i.month === prevMonth && i.category === it.category);
        // 舊嘅 auto 記錄如果 note 過時（例如之前帶入時得 1 日病假，而家 4 日）→ 自動更新，唔好永遠停喺舊數
        if (dup && dup.source === 'auto' && dup.note !== it.note) {
          dup.note = it.note; dup.by = by; dup.at = new Date().toISOString(); dup.updated_at = new Date().toISOString();
          updated.push({ emp_number: empNo, name: emp.name, category: it.category, detail: it.note });
          continue;
        }
        if (dup) { skipped.push({ emp_number: empNo, name: emp.name, category: it.category, reason: '已存在' }); continue; }
        gp.incidents.push({ id: nextId++, emp_number: empNo, month: prevMonth, category: it.category, note: String(it.note || '').slice(0, 300), source: 'auto', by, at: new Date().toISOString() });
        added.push({ emp_number: empNo, name: emp.name, category: it.category, detail: String(it.note || '') });
      }
    }
    await saveJSON(GP_FILE, gp);
    res.json({ success: true, month, prevMonth, added, skipped, updated, addedCount: added.length, skippedCount: skipped.length, updatedCount: updated.length });
  } catch (e) {
    console.error('[guaranteed-pay] auto-incidents failed', e && e.message);
    res.status(500).json({ success: false, error: '帶入失敗' });
  }
});

// 撤銷批示：刪除指定員工 + 月份嘅 decision，回復預設（有包薪）且唔留底
app.delete('/api/admin/guaranteed-pay/decisions', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const b = Object.assign({}, req.body || {}, req.query || {});
    const empNo = String(b.emp_number || '');
    const month = String(b.month || '');
    if (!empNo || !/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '資料不完整' });
    const gp = await loadGp();
    const before = gp.decisions.length;
    gp.decisions = gp.decisions.filter(d => !(String(d.emp_number) === empNo && d.month === month));
    await saveJSON(GP_FILE, gp);
    res.json({ success: true, removed: before - gp.decisions.length });
  } catch (e) { res.status(500).json({ success: false, error: '撤銷失敗' }); }
});

app.post('/api/admin/guaranteed-pay/decisions', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    const b = req.body || {};
    const empNo = String(b.emp_number || '');
    const month = String(b.month || '');
    const status = (b.status === 'suspended') ? 'suspended' : 'granted';
    if (!empNo || !/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: '資料不完整' });
    const gp = await loadGp();
    const existing = gp.decisions.find(d => String(d.emp_number) === empNo && d.month === month);
    const payload = { emp_number: empNo, month, status, note: String(b.note || '').slice(0, 300), by: req.session ? (req.session.username || '') : '', at: new Date().toISOString() };
    if (existing) Object.assign(existing, payload);
    else gp.decisions.push(Object.assign({ id: gp.decisions.length ? Math.max(...gp.decisions.map(x => x.id)) + 1 : 1 }, payload));
    await saveJSON(GP_FILE, gp);
    res.json({ success: true, status });
  } catch (e) { res.status(500).json({ success: false, error: '批示失敗' }); }
});

app.get('/api/admin/guaranteed-pay/export', authRequired('admin'), requirePermission('guaranteed_pay'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).send('月份格式錯誤 (YYYY-MM)');
    const prevMonth = shiftYM(month, -1);
    const gp = await loadGp();
    const employees = await loadJSON('employees.json', []);
    const admins = await loadJSON('admins.json', []);
    const adminName = (u) => { const a = (admins || []).find(x => x.username === u); return a && a.display_name ? a.display_name : ''; };
    const examBlocks = await computeGpExamBlocks();
    const aoa = [['保證薪酬（包薪）批示表 — ' + month], [], ['員工編號', '姓名', '職級', '駕駛資格', '包薪線(HKD)', month + ' 包薪狀態', '狀態來源', '參考：' + prevMonth + ' 違規', '考試唔合格停發區間', '備註']];
    for (const emp of employees) {
      if (!GP_LEVELS.includes(emp.level)) continue;
      if (String(emp.emp_number || '').startsWith('TEST')) continue;
      const empNo = String(emp.emp_number);
      const hasDriving = !!gp.driving_qual[empNo];
      const amount = gp.levels[gpKey(emp.level, hasDriving)] || '';
      const dec = gp.decisions.find(d => String(d.emp_number) === empNo && d.month === month);
      const examHit = (examBlocks[empNo] || []).find(b => b.start_pay <= month && month <= b.end_pay) || null;
      const status = dec ? dec.status : (examHit ? 'suspended' : 'granted');
      const inc = gp.incidents.filter(i => String(i.emp_number) === empNo && i.month === prevMonth);
      const examTxt = (examBlocks[empNo] || []).map(b => b.topic_name + ' ' + b.exam_month + ' 不合格 → 停 ' + b.start_pay + '~' + b.end_pay + (b.makeup_done_month ? ('（' + b.makeup_done_month + ' 補考合格）') : ('（補考 ' + (b.makeup_month || '') + '）'))).join('；');
      let sourceTxt = '預設';
      if (dec) {
        const nm = adminName(dec.by);
        const dt = dec.at ? new Date(dec.at).toLocaleDateString('zh-HK', { timeZone: 'Asia/Hong_Kong' }) : '';
        sourceTxt = '人手批示（' + (dec.by || '?') + (nm ? ' ' + nm : '') + (dt ? ' · ' + dt : '') + '）';
      } else if (examHit) sourceTxt = '考試規則自動';
      aoa.push([empNo, emp.name, GP_LEVEL_LABELS[emp.level] || emp.level, hasDriving ? '有' : '無', amount,
        status === 'suspended' ? '停發' : '有包薪',
        sourceTxt,
        inc.map(i => i.category + (i.note ? '(' + i.note + ')' : '')).join('、') || '', examTxt,
        dec ? (dec.note || '') : (examHit ? (examHit.topic_name + ' ' + examHit.exam_month + ' 不合格，補考 ' + (examHit.makeup_month || '') + '，恢復 ' + shiftYM(examHit.end_pay, 1)) : '')]);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 14 }, { wch: 18 }, { wch: 16 }, { wch: 12 }, { wch: 14 }, { wch: 16 }, { wch: 34 }, { wch: 34 }, { wch: 46 }, { wch: 34 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'GuaranteedPay ' + month);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="guaranteed_pay_' + month + '.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) { res.status(500).send('匯出失敗'); }
});

// 初始化/匯入津貼數據：只寫 allowance.json 一個 key，唔影響其他數據。
// 部署後由線下版 POST { store } 寫入（或日後由線上 exam_results 重新生成）。
app.post('/api/admin/allowance/import', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    const store = req.body && req.body.store;
    if (!store || typeof store !== 'object') return res.status(400).json({ success: false, error: 'store 格式錯誤' });
    await saveJSON('allowance.json', store);
    res.json({ success: true, msg: '津貼數據已寫入', empCount: Object.keys(store).length });
  } catch (e) {
    res.status(500).json({ success: false, error: '寫入失敗' });
  }
});

// 手動標記補考結果（補考唔係經線上考試系統進行時用，例如紙筆補考 / 補考排喺第個月）
app.post('/api/admin/allowance/makeup', authRequired('admin'), requirePermission('allowance'), async (req, res) => {
  try {
    const b = req.body || {};
    const empNo = String(b.emp_number || '');
    const topicId = Number(b.topic);
    const makeupMonth = String(b.month || '');
    const passed = b.passed !== false;
    if (!empNo || !ALLOWANCE_TOPICS.includes(topicId) || !/^\d{4}-\d{2}$/.test(makeupMonth)) {
      return res.status(400).json({ success: false, error: '資料不完整（emp_number / topic / month）' });
    }
    const store = await loadJSON('allowance.json', {});
    if (!store[empNo]) return res.status(400).json({ success: false, error: '該員工冇津貼記錄' });
    if (passed) AAL.applyMakeupPass(store, empNo, topicId, makeupMonth);
    else AAL.applyMakeupFail(store, empNo, topicId, makeupMonth);
    const r = store[empNo][topicId];
    const nowIso = new Date().toISOString();
    r.last_auto_update = nowIso;
    r.audit = r.audit || [];
    r.audit.push({ exam_month: makeupMonth, result: passed ? 'pass(makeup)' : 'fail(makeup)', at: nowIso, source: 'admin-makeup', actor: req.session ? (req.session.username || '') : '' });
    await saveJSON('allowance.json', store);
    res.json({ success: true, status: r.status, active_start: r.active_start, active_end: r.active_end });
  } catch (e) {
    console.error('[allowance] makeup failed', e && e.message);
    res.status(500).json({ success: false, error: '標記失敗' });
  }
});

app.get('/api/admin/worktime/monthly-ot/export', authRequired('admin'), requirePermission('worktime'), async (req, res) => {
  try {
    let month = (req.query.month || '').toString().trim();
    if (!month) month = todayHK().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).send('月份格式錯誤 (YYYY-MM)');
    const reports = await buildMonthlyOt(month);
    const wb = XLSX.utils.book_new();
    for (const r of reports) {
      const rows = [];
      rows.push(['月度 OT 出糧表 — ' + r.emp_name + ' (' + r.emp_number + ')']);
      rows.push(['職級', r.level_label, '月份', month]);
      rows.push([]);
      rows.push(['日期', '星期', '上班', '下班', '狀態', 'Normal Hours(20:00前)', 'Normal Rate', 'Special Hours(20:00後)', 'Special Rate', 'Total OT (HKD)']);
      for (const d of r.days) {
        rows.push([d.date, d.dow, d.from, d.to, d.status, d.normal_hours, d.normal_rate, d.special_hours, d.special_rate, d.day_total]);
      }
      rows.push([]);
      rows.push(['合計', '', '', '', '', r.total_normal_hours, '', r.total_special_hours, '', r.gross_ot_hkd]);
      rows.push(['當月 OT 總時數', r.total_hours, 'Gross OT HKD', r.gross_ot_hkd]);
      rows.push(['Extra % (' + Math.round(r.extra_pct * 100) + '%)', '', 'Extra OT HKD', r.extra_ot_hkd]);
      rows.push(['Total OT HKD', r.total_ot_hkd]);
      if ((r.night_allowance_items || []).length) {
        rows.push([]);
        rows.push(['夜急單津貼（每張 $300 由當日隊員平分，OT 照計）']);
        rows.push(['日期', '單號', '分攤人數', '每人金額 HKD', '批准人', '批准日期']);
        for (const it of r.night_allowance_items) rows.push([it.date, it.client_no || '—', it.heads + ' 人', it.share, it.approved_by || '—', it.approved_at || '—']);
        rows.push(['夜急單津貼小計 HKD', r.night_allowance_hkd]);
        rows.push(['總計（OT + 夜急單津貼）HKD', Math.round((r.total_ot_hkd + r.night_allowance_hkd) * 100) / 100]);
      }
      const sheetName = (r.emp_name || r.emp_number || '員工').replace(/[\\\/\?\*\[\]:]/g, '-').substring(0, 28);
      const ws = XLSX.utils.aoa_to_sheet(rows);
      ws['!cols'] = [
        { wch: 14 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 12 },
        { wch: 30 }, { wch: 14 }, { wch: 32 }, { wch: 14 }, { wch: 20 }
      ];
      ws['!merges'] = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 9 } },
        { s: { r: 1, c: 0 }, e: { r: 1, c: 9 } }
      ];
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
    }
    if (reports.length === 0) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['本月無 OT 記錄', month]]), '無記錄');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="monthly_ot_${month}.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).send('匯出失敗');
  }
});

// ===== FEEDBACK BOX (意見箱) =====
// Employee: submit anonymous feedback. No employee id/name is stored.
const FEEDBACK_CATEGORIES = ['一般意見', '系統問題', '工作流程', '設備物資', '管理建議', '其他'];
app.post('/api/feedback', authRequired('employee'), async (req, res) => {
  try {
    const category = (req.body.category || '').toString().trim();
    const content = (req.body.content || '').toString().trim();
    if (!category || !FEEDBACK_CATEGORIES.includes(category)) {
      return res.json({ success: false, error: '請選擇有效分類' });
    }
    if (!content || content.length < 3) {
      return res.json({ success: false, error: '意見內容至少 3 個字' });
    }
    if (content.length > 2000) {
      return res.json({ success: false, error: '意見內容不可超過 2000 字' });
    }
    const list = await loadJSON(FEEDBACK_FILE, []);
    const id = list.length ? Math.max(...list.map(x => x.id)) + 1 : 1;
    list.push({ id, category, content, is_read: false, created_at: nowStr() });
    await saveJSON(FEEDBACK_FILE, list);
    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, error: '提交失敗，請稍後再試' });
  }
});

app.get('/api/feedback/categories', authRequired('employee'), async (req, res) => {
  res.json(FEEDBACK_CATEGORIES);
});

// Admin: list all feedback entries (newest first)
app.get('/api/admin/feedback', authRequired('admin'), requirePermission('feedback'), async (req, res) => {
  try {
    const list = await loadJSON(FEEDBACK_FILE, []);
    list.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    res.json({ success: true, feedback: list });
  } catch (e) {
    res.status(500).json({ success: false, error: '載入失敗' });
  }
});

// Admin: mark feedback as read/unread
app.put('/api/admin/feedback/:id', authRequired('admin'), requirePermission('feedback'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const list = await loadJSON(FEEDBACK_FILE, []);
    const item = list.find(x => x.id === id);
    if (!item) return res.status(404).json({ success: false, error: '找不到該意見' });
    if (typeof req.body.is_read === 'boolean') item.is_read = req.body.is_read;
    await saveJSON(FEEDBACK_FILE, list);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '更新失敗' });
  }
});

// Admin: delete a feedback entry
app.delete('/api/admin/feedback/:id', authRequired('admin'), requirePermission('feedback'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    let list = await loadJSON(FEEDBACK_FILE, []);
    const before = list.length;
    list = list.filter(x => x.id !== id);
    if (list.length === before) return res.status(404).json({ success: false, error: '找不到該意見' });
    await saveJSON(FEEDBACK_FILE, list);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// ====== FULL SYSTEM BACKUP EXPORT (super-admin only) ======
// Dumps every data key into a single JSON the browser downloads.
// No credit card / no external service needed — reads straight from Redis (or local files).
app.get('/api/admin/backup/export', authRequired('admin'), async (req, res) => {
  try {
    // Contains PII + password hashes, so only super admins may export the whole system.
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    if (!me || !me.is_super) return res.status(403).json({ success: false, error: '需要超級管理員權限' });

    // Comprehensive known data keys (redis key === filename in file mode)
    const TOPIC_IDS = [1, 2, 3, 4, 7, 8];
    const KNOWN = [
      'admins.json', 'employees.json', 'sessions.json',
      'exam_results.json', 'essay_answers.json', 'exam_config.json',
      'topics.json', 'job_levels.json',
      'warehouse_items.json', 'warehouse_transactions.json', 'warehouse_vehicles.json',
      'commission_records.json', 'tech_leads.json',
      'fleet_vehicles.json', 'fleet_trips.json', 'fleet_fuels.json', 'fleet_maintenance.json', 'fleet_repairs.json',
      'worktime.json', 'feedback.json', 'allowance.json', 'guaranteed_pay.json'
    ];
    for (const id of TOPIC_IDS) { KNOWN.push(`questions_topic_${id}_mc`, `questions_topic_${id}_essay`); }

    // Build key set: try redis.keys('*') (catches dynamic/new keys), union with KNOWN fallback.
    const keys = new Set(KNOWN);
    if (redis) {
      try {
        const all = await redis.keys('*');
        if (Array.isArray(all)) all.forEach(k => keys.add(k));
      } catch (e) {
        // Upstash may block KEYS on some plans — fall back to the known key list.
        console.warn('[BACKUP] redis.keys failed, using known key list:', e.message);
      }
    }

    const snapshot = {};
    for (const k of keys) {
      let v;
      try { v = await loadJSON(k, null); } catch (e) { v = null; }
      if (v === null || v === undefined) continue;
      snapshot[k] = v;
    }

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const payload = {
      meta: {
        system: 'BIOCYCLE exam-system',
        exported_at: new Date().toISOString(),
        exported_by: me.username,
        key_count: Object.keys(snapshot).length,
        source: redis ? 'upstash-redis' : 'local-file'
      },
      data: snapshot
    };

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="biocycle_backup_${ts}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  } catch (e) {
    res.status(500).json({ success: false, error: '備份失敗: ' + e.message });
  }
});

// 共用：建立完整備份 snapshot（data map），唔做權限檢查（由呼叫方保證）
async function buildFullBackupSnapshot() {
  const TOPIC_IDS = [1, 2, 3, 4, 7, 8];
  const KNOWN = [
    'admins.json', 'employees.json', 'sessions.json',
    'exam_results.json', 'essay_answers.json', 'exam_config.json',
    'topics.json', 'job_levels.json',
    'warehouse_items.json', 'warehouse_transactions.json', 'warehouse_vehicles.json',
    'commission_records.json', 'tech_leads.json',
    'fleet_vehicles.json', 'fleet_trips.json', 'fleet_fuels.json', 'fleet_maintenance.json', 'fleet_repairs.json',
    'worktime.json', 'feedback.json', 'allowance.json', 'guaranteed_pay.json', 'night_job_approvals.json', 'meeting_records.json'
  ];
  for (const id of TOPIC_IDS) { KNOWN.push(`questions_topic_${id}_mc`, `questions_topic_${id}_essay`); }
  const keys = new Set(KNOWN);
  if (redis) {
    try {
      const all = await redis.keys('*');
      if (Array.isArray(all)) all.forEach(k => keys.add(k));
    } catch (e) {
      console.warn('[BACKUP] redis.keys failed, using known key list:', e.message);
    }
  }
  const snapshot = {};
  for (const k of keys) {
    if (typeof k === 'string' && k.startsWith('backup:')) continue; // 唔好將舊快照嵌埋入去
    let v;
    try { v = await loadJSON(k, null); } catch (e) { v = null; }
    if (v === null || v === undefined) continue;
    snapshot[k] = v;
  }
  return snapshot;
}

// 每日快照：寫入 backup:YYYY-MM-DD（落 Upstash，救 free tier 驅逐／部分 overwrite）
async function takeDailyBackupSnapshot() {
  try {
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.is_super) || admins[0];
    const snapshot = await buildFullBackupSnapshot();
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const payload = {
      meta: { system: 'BIOCYCLE exam-system', snapshot_at: new Date().toISOString(), by: me ? me.username : 'system', key_count: Object.keys(snapshot).length, source: redis ? 'upstash-redis' : 'local-file' },
      data: snapshot
    };
    await saveJSON('backup:' + day, payload);
    console.log('[BACKUP] daily snapshot saved backup:' + day + ' (' + Object.keys(snapshot).length + ' keys)');
    // Retention: 清走 7 日前嘅舊快照，避免 backup:* keys 無限累積（慳 Upstash storage）
    try {
      if (redis) {
        const oldKeys = await redis.keys('backup:*');
        const cutoff = new Date(Date.now() + 8 * 3600000 - 7 * 86400000).toISOString().slice(0, 10);
        for (const k of oldKeys) {
          const d = String(k).replace('backup:', '');
          if (d && d < cutoff) { await redis.del(k); console.log('[BACKUP] pruned old snapshot ' + k); }
        }
      }
    } catch (pe) { console.warn('[BACKUP] prune old snapshots failed:', pe.message); }
  } catch (e) {
    console.warn('[BACKUP] daily snapshot failed:', e.message);
  }
}

app.post('/api/admin/backup/snapshot', authRequired('admin'), async (req, res) => {
  try {
    const admins = await loadJSON('admins.json', []);
    const me = admins.find(a => a.id === req.session.user_id);
    if (!me || !me.is_super) return res.status(403).json({ success: false, error: '需要超級管理員權限' });
    const snapshot = await buildFullBackupSnapshot();
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const payload = {
      meta: { system: 'BIOCYCLE exam-system', snapshot_at: new Date().toISOString(), by: me.username, key_count: Object.keys(snapshot).length, source: redis ? 'upstash-redis' : 'local-file' },
      data: snapshot
    };
    await saveJSON('backup:' + day, payload);
    res.json({ success: true, day, key_count: Object.keys(snapshot).length });
  } catch (e) { res.status(500).json({ success: false, error: '快照失敗: ' + e.message }); }
});

app.get('/api/admin/backup/last', authRequired('admin'), async (req, res) => {
  try {
    let found = null;
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.now() + 8 * 3600000 - i * 86400000).toISOString().slice(0, 10);
      const v = await loadJSON('backup:' + d, null);
      if (v && v.meta) { found = { day: d, by: v.meta.by, at: v.meta.snapshot_at, key_count: v.meta.key_count }; break; }
    }
    res.json({ success: true, last: found });
  } catch (e) { res.json({ success: true, last: null }); }
});

// Employee: list all employees (for team-member picker)
app.get('/api/commission/employees', authRequired('employee'), async (req, res) => {
  const employees = await loadJSON('employees.json', []);
  const list = employees
    .filter(e => WORKTIME_TECH_LEVELS.includes(e.level) && (e.active === undefined || e.active === 1)) // 只顯示技術員體系職級（同 OT 記錄隊員名單一致），排除行政/高層(a/c/g) 及已停用帳號
    .map(e => ({ id: e.id, name: e.name, emp_number: e.emp_number, group_name: e.group_name || '' }))
    .sort((a, b) => String(a.emp_number).localeCompare(String(b.emp_number)));
  res.json(list);
});

// Compute commission breakdown on the server (never trust client totals)
function computeCommission(members) {
  const subtotals = members.map(m => {
    const sales = Math.max(0, parseInt(m.sales) || 0);
    const installs = Math.max(0, parseInt(m.installs) || 0);
    return {
      emp_id: m.emp_id,
      emp_name: m.emp_name,
      sales,
      installs,
      subtotal: sales * COMM_SALE_RATE + installs * COMM_INSTALL_RATE
    };
  });
  const total_amount = subtotals.reduce((s, x) => s + x.subtotal, 0);
  const total_commission = Math.round(total_amount * COMM_PCT * 100) / 100;
  const per_person = subtotals.length ? Math.round((total_commission / subtotals.length) * 100) / 100 : 0;
  return { subtotals, total_amount, total_commission, per_person };
}

// Employee: create a team sales record
// 佣金提交後通知有「佣金」權限嘅管理員（非同步；SMTP 未設定或失敗都唔影響提交）
async function notifyCommissionSubmitted(record) {
  try {
    const admins = await loadJSON('admins.json', []);
    const recipients = admins
      .filter(a => effectivePermissions(a).includes('commission'))
      .map(a => String(a.email || '').trim())
      .filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (recipients.length === 0) {
      recordMailAttempt('佣金提交通知', [], { skipped: true, reason: 'no-recipient' });
      return { skipped: true, reason: 'no-recipient' };
    }

    const memberRows = (record.members || []).map(m =>
      `<tr><td style="padding:4px 10px">${m.emp_name || ''}</td>` +
      `<td style="padding:4px 10px;text-align:right">${m.sales}</td>` +
      `<td style="padding:4px 10px;text-align:right">${m.installs}</td>` +
      `<td style="padding:4px 10px;text-align:right">$${m.subtotal}</td></tr>`
    ).join('');

    const html = `
      <div style="font-family:-apple-system,'Segoe UI',Arial,sans-serif;max-width:560px">
        <h2 style="margin:0 0 12px;color:#1a5490">BIOCYCLE 佣金申請通知</h2>
        <p style="margin:0 0 14px;color:#333">
          <b>${record.created_by_emp_name || '(未知)'}</b> 提交咗一筆佣金申請，請到後台批核。
        </p>
        <table style="border-collapse:collapse;margin-bottom:14px;font-size:14px">
          <tr><td style="padding:4px 10px;color:#666">單號</td><td style="padding:4px 10px"><b>#${record.id}</b></td></tr>
          <tr><td style="padding:4px 10px;color:#666">日期</td><td style="padding:4px 10px">${record.record_date}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">客戶編號</td><td style="padding:4px 10px">${record.customer_code ? '#' + record.customer_code : '—'}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">提交時間</td><td style="padding:4px 10px">${record.created_at || ''}</td></tr>
        </table>
        <table style="border-collapse:collapse;font-size:14px;border:1px solid #e0e0e0">
          <thead><tr style="background:#f5f7fa">
            <th style="padding:6px 10px;text-align:left">隊員</th>
            <th style="padding:6px 10px;text-align:right">銷售</th>
            <th style="padding:6px 10px;text-align:right">安裝</th>
            <th style="padding:6px 10px;text-align:right">小計</th>
          </tr></thead>
          <tbody>${memberRows}</tbody>
        </table>
        <table style="border-collapse:collapse;margin-top:14px;font-size:14px">
          <tr><td style="padding:4px 10px;color:#666">總金額</td><td style="padding:4px 10px">$${record.total_amount}</td></tr>
          <tr><td style="padding:4px 10px;color:#666">佣金 (${Math.round((record.commission_pct || 0) * 100)}%)</td><td style="padding:4px 10px"><b>$${record.total_commission}</b></td></tr>
          <tr><td style="padding:4px 10px;color:#666">每人</td><td style="padding:4px 10px"><b style="color:#c0392b">$${record.per_person_commission}</b></td></tr>
        </table>
        <p style="margin:18px 0 0;font-size:12px;color:#999">此電郵由 BIOCYCLE 系統自動發出，請勿直接回覆。</p>
      </div>`;

    const r = await mailer.sendMail({
      to: recipients,
      subject: `【佣金申請】${record.created_by_emp_name || '技術員'} 提交 #${record.id}（${record.record_date}）`,
      html
    });
    recordMailAttempt('佣金提交通知', recipients, r);
    return r;
  } catch (e) {
    console.error('[commission] 通知準備失敗：' + (e && e.message ? e.message : e));
    return { success: false, error: e && e.message ? e.message : String(e) };
  }
}

app.post('/api/commission/records', authRequired('employee'), async (req, res) => {
  try {
    const { record_date, customer_code, members } = req.body || {};
    if (!record_date || !/^\d{4}-\d{2}-\d{2}$/.test(record_date)) return res.status(400).json({ error: '請選擇有效日期' });
    if (!Array.isArray(members) || members.length < 1 || members.length > 3) return res.status(400).json({ error: '隊員必須 1 至 3 人' });
    // 客戶編號可選,自動 trim 及去掉開頭 # / 空白
    const custCode = (customer_code == null ? '' : String(customer_code)).trim().replace(/^#+/, '').trim();
    const employees = await loadJSON('employees.json', []);
    const seen = new Set();
    const resolved = [];
    for (const m of members) {
      const emp = employees.find(e => e.id === Number(m.emp_id));
      if (!emp) return res.status(400).json({ error: '隊員不存在' });
      if (seen.has(emp.id)) return res.status(400).json({ error: '隊員不可重複' });
      seen.add(emp.id);
      resolved.push({ emp_id: emp.id, emp_name: emp.name, sales: Math.max(0, parseInt(m.sales) || 0), installs: Math.max(0, parseInt(m.installs) || 0) });
    }
    const me = employees.find(e => e.id === req.session.user_id);
    const calc = computeCommission(resolved);
    const records = await loadJSON(COMM_FILE, []);
    const nextId = records.length ? Math.max(...records.map(r => r.id)) + 1 : 1;
    const record = {
      id: nextId,
      record_date,
      customer_code: custCode,
      created_by_emp_id: me ? me.id : null,
      created_by_emp_name: me ? me.name : 'unknown',
      rate_sale: COMM_SALE_RATE,
      rate_install: COMM_INSTALL_RATE,
      commission_pct: COMM_PCT,
      members: calc.subtotals,
      total_amount: calc.total_amount,
      total_commission: calc.total_commission,
      per_person_commission: calc.per_person,
      created_at: nowStr()
    };
    records.push(record);
    await saveJSON(COMM_FILE, records);
    // 通知有佣金權限嘅管理員（非同步，失敗只 log，唔會影響提交結果）
    notifyCommissionSubmitted(record).catch(e => console.error('[commission] 通知失敗：', e && e.message ? e.message : e));
    res.json({ success: true, record });
  } catch (e) {
    res.status(500).json({ success: false, error: '記錄失敗' });
  }
});

// Employee: list own records (where I am a member)
app.get('/api/commission/records', authRequired('employee'), async (req, res) => {
  const records = await loadJSON(COMM_FILE, []);
  const myId = req.session.user_id;
  const mine = records.filter(r => (r.members || []).some(m => m.emp_id === myId)).sort((a, b) => b.id - a.id);
  res.json(mine);
});

// Employee: delete own record within 24h
app.delete('/api/commission/records/:id', authRequired('employee'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(401).json({ error: '員工資料不存在' });
    const records = await loadJSON(COMM_FILE, []);
    const idx = records.findIndex(r => r.id === id);
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    if (records[idx].created_by_emp_id !== emp.id) return res.status(403).json({ success: false, error: '只可以刪除自己記錄的單' });
    const created = new Date((records[idx].created_at || '').replace(' ', 'T') + '+08:00');
    if (isNaN(created.getTime()) || Date.now() - created.getTime() > 24 * 3600 * 1000) {
      return res.status(403).json({ success: false, error: '超過 24 小時，不可刪除，請聯絡管理員' });
    }
    records.splice(idx, 1);
    await saveJSON(COMM_FILE, records);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// ===== ADMIN COMMISSION ROUTES =====
app.get('/api/admin/commission/records', authRequired('admin'), requirePermission('commission'), async (req, res) => {
  const { month, year } = req.query;
  let records = await loadJSON(COMM_FILE, []);
  if (month) records = records.filter(r => (r.record_date || '').startsWith(`${year || new Date().getFullYear()}-${String(month).padStart(2, '0')}`));
  else if (year) records = records.filter(r => (r.record_date || '').startsWith(String(year)));
  res.json(records.sort((a, b) => b.id - a.id));
});

app.delete('/api/admin/commission/records/:id', authRequired('admin'), requirePermission('commission'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const records = await loadJSON(COMM_FILE, []);
    const idx = records.findIndex(r => r.id === id);
    if (idx < 0) return res.status(404).json({ success: false, error: '記錄不存在' });
    records.splice(idx, 1);
    await saveJSON(COMM_FILE, records);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// Monthly report: per-employee accumulated commission
app.get('/api/admin/commission/report', authRequired('admin'), requirePermission('commission'), async (req, res) => {
  const { month, year } = req.query;
  const y = year ? parseInt(year) : new Date().getFullYear();
  const m = month ? String(month).padStart(2, '0') : null;
  let records = await loadJSON(COMM_FILE, []);
  if (m) records = records.filter(r => (r.record_date || '').startsWith(`${y}-${m}`));
  else records = records.filter(r => (r.record_date || '').startsWith(String(y)));

  const perEmp = {};
  let teamSales = 0, teamInstalls = 0, teamSubtotal = 0, teamCommission = 0;
  for (const r of records) {
    teamSales += r.members.reduce((s, x) => s + x.sales, 0);
    teamInstalls += r.members.reduce((s, x) => s + x.installs, 0);
    teamSubtotal += r.total_amount;
    teamCommission += r.total_commission;
    for (const mem of r.members) {
      if (!perEmp[mem.emp_id]) perEmp[mem.emp_id] = { emp_id: mem.emp_id, emp_name: mem.emp_name, sales: 0, installs: 0, subtotal: 0, commission: 0 };
      perEmp[mem.emp_id].sales += mem.sales;
      perEmp[mem.emp_id].installs += mem.installs;
      perEmp[mem.emp_id].subtotal += mem.subtotal;
      perEmp[mem.emp_id].commission += r.per_person_commission;
    }
  }
  const rows = Object.values(perEmp).map(e => ({ ...e, commission: Math.round(e.commission * 100) / 100 }))
    .sort((a, b) => b.commission - a.commission);
  res.json({ rows, team: { sales: teamSales, installs: teamInstalls, subtotal: Math.round(teamSubtotal * 100) / 100, commission: Math.round(teamCommission * 100) / 100 } });
});

// Admin: toggle 已批核 on a commission record (渠網佣金批核狀態)
app.put('/api/admin/commission/records/:id/approve', authRequired('admin'), requirePermission('commission'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const approved = !!(req.body && req.body.approved);
    const records = await loadJSON(COMM_FILE, []);
    const r = records.find(x => x.id === id);
    if (!r) return res.status(404).json({ success: false, error: '記錄不存在' });
    const admins = await loadJSON('admins.json', []);
    const admin = admins.find(a => a.id === req.session.user_id);
    r.approved = approved;
    r.approved_at = approved ? nowStr() : null;
    r.approved_by = approved ? ((admin && (admin.display_name || admin.username)) || 'admin') : null;
    await saveJSON(COMM_FILE, records);
    res.json({ success: true, record: r });
  } catch (e) {
    res.status(500).json({ success: false, error: '更新失敗' });
  }
});

// Export to Excel
app.get('/api/admin/commission/export', authRequired('admin'), requirePermission('commission'), async (req, res) => {
  try {
    const { month, year } = req.query;
    const y = year ? parseInt(year) : new Date().getFullYear();
    const m = month ? String(month).padStart(2, '0') : null;
    let records = await loadJSON(COMM_FILE, []);
    if (m) records = records.filter(r => (r.record_date || '').startsWith(`${y}-${m}`));
    else records = records.filter(r => (r.record_date || '').startsWith(String(y)));
    records.sort((a, b) => b.id - a.id);

    const wb = XLSX.utils.book_new();
    const header = ['記錄編號', '日期', '客戶編號', '入數人', '隊員', '銷售件數', '安裝件數', '小計', '每人應得佣金', '全隊總額', '全隊總佣金', '批核狀態'];
    const rows = [];
    // 2026-11-30：同一張單有多個隊員時，全隊總額／全隊總佣金合併儲存格，
    // 避免 Excel 直接 sum 嗰兩欄重複計數（每張單嘅全隊數字只計一次）。
    const merges = [];
    for (const r of records) {
      const startRow = rows.length + 1; // +1 = header row
      for (const mem of r.members) {
        rows.push([r.id, r.record_date, r.customer_code ? '#' + r.customer_code : '', r.created_by_emp_name, mem.emp_name, mem.sales, mem.installs, mem.subtotal, r.per_person_commission, r.total_amount, r.total_commission, r.approved ? '已批核' : '未批核']);
      }
      const endRow = rows.length; // last pushed row (1-based incl header)
      if (endRow > startRow) {
        merges.push({ s: { r: startRow, c: 9 }, e: { r: endRow, c: 9 } });  // J 全隊總額
        merges.push({ s: { r: startRow, c: 10 }, e: { r: endRow, c: 10 } }); // K 全隊總佣金
      }
    }
    const sheet = XLSX.utils.aoa_to_sheet([header, ...rows]);
    if (merges.length) sheet['!merges'] = merges;
    XLSX.utils.book_append_sheet(wb, sheet, '所有記錄');

    const perEmp = {};
    for (const r of records) for (const mem of r.members) {
      if (!perEmp[mem.emp_id]) perEmp[mem.emp_id] = { emp_name: mem.emp_name, sales: 0, installs: 0, subtotal: 0, commission: 0 };
      perEmp[mem.emp_id].sales += mem.sales;
      perEmp[mem.emp_id].installs += mem.installs;
      perEmp[mem.emp_id].subtotal += mem.subtotal;
      perEmp[mem.emp_id].commission += r.per_person_commission;
    }
    const sumRows = Object.values(perEmp).map(e => ({ ...e, commission: Math.round(e.commission * 100) / 100 })).sort((a, b) => b.commission - a.commission)
      .map(e => [e.emp_name, e.sales, e.installs, e.subtotal, e.commission]);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['隊員', '總銷售件數', '總安裝件數', '總小計', '累計應得佣金'], ...sumRows]), '每人匯總');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="commission_report_${y}${m ? ('_' + m) : ''}.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).json({ success: false, error: '匯出失敗' });
  }
});

// ===== VEHICLE (車號) ROUTES =====
// Employee: read vehicle list for out-transaction picker
app.get('/api/warehouse/vehicles', authRequired('employee'), async (req, res) => {
  res.json(await ensureDefaultVehicles());
});

// Admin: list vehicles
app.get('/api/admin/warehouse/vehicles', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  res.json(await ensureDefaultVehicles());
});

// Admin: add vehicle
app.post('/api/admin/warehouse/vehicles', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code || !code.trim()) return res.status(400).json({ error: '請填寫車號' });
    const clean = code.trim();
    const vehicles = await ensureDefaultVehicles();
    if (vehicles.find(v => v.code === clean)) return res.status(400).json({ error: '車號已存在' });
    const nextId = vehicles.length ? Math.max(...vehicles.map(v => v.id)) + 1 : 1;
    vehicles.push({ id: nextId, code: clean });
    await saveJSON(WH_VEHICLES, vehicles);
    res.json({ success: true, vehicle: { id: nextId, code: clean } });
  } catch (e) {
    res.status(500).json({ success: false, error: '新增車號失敗' });
  }
});

// Admin: rename vehicle
app.put('/api/admin/warehouse/vehicles/:id', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { code } = req.body || {};
    if (!code || !code.trim()) return res.status(400).json({ error: '請填寫車號' });
    const clean = code.trim();
    const vehicles = await ensureDefaultVehicles();
    const v = vehicles.find(x => x.id === id);
    if (!v) return res.status(404).json({ error: '車號不存在' });
    if (vehicles.find(x => x.code === clean && x.id !== id)) return res.status(400).json({ error: '車號已存在' });
    v.code = clean;
    await saveJSON(WH_VEHICLES, vehicles);
    res.json({ success: true, vehicle: v });
  } catch (e) {
    res.status(500).json({ success: false, error: '修改失敗' });
  }
});

// Admin: delete vehicle
app.delete('/api/admin/warehouse/vehicles/:id', authRequired('admin'), requirePermission('warehouse'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const vehicles = await ensureDefaultVehicles();
    await saveJSON(WH_VEHICLES, vehicles.filter(v => v.id !== id));
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: '刪除失敗' });
  }
});

// Serve frontend pages
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/exam', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// Export for Vercel serverless
module.exports = app;

// Migration: grant all permissions to existing non-super admins that lack the field.
(async () => {
  try { await migrateAdminPermissions(); } catch (e) { console.error('migrateAdminPermissions error:', e.message); }
})();

// Migration: 移除已廢棄 topic（技術員手冊=5, 舊Topic6=6）。只寫 topics.json 呢個 key，唔掂 questions 題庫/其他數據。
(async () => {
  try {
    const DEPRECATED_TOPIC_IDS = new Set([5, 6]);
    const topics = await loadJSON('topics.json', []);
    const filtered = topics.filter(t => !DEPRECATED_TOPIC_IDS.has(t.id));
    if (filtered.length !== topics.length) {
      await saveJSON('topics.json', filtered);
      console.log('migrateTopicsRemoveDeprecated: 移除廢棄 topic', topics.filter(t => DEPRECATED_TOPIC_IDS.has(t.id)).map(t => t.id).join(','));
    }
  } catch (e) { console.error('migrateTopicsRemoveDeprecated error:', e.message); }
})();

// Migration (一次性): 收回非超管嘅 guaranteed_pay 權限。舊邏輯每次啟動會自動將新權限 key
// 加俾所有非超管（今次 guaranteed_pay 就係咁加咗），現改為由超管手動授權。
(async () => {
  try {
    const admins = await loadJSON('admins.json', []);
    let dirty = false;
    for (const a of admins) {
      if (a.is_super) continue;
      if (Array.isArray(a.permissions) && a.permissions.includes('guaranteed_pay')) {
        a.permissions = a.permissions.filter(p => p !== 'guaranteed_pay');
        dirty = true;
      }
    }
    if (dirty) { await saveJSON('admins.json', admins); console.log('migrateRevokeGuaranteedPay: 已從非超管收回 guaranteed_pay（需超管手動授權）'); }
  } catch (e) { console.error('migrateRevokeGuaranteedPay error:', e.message); }
})();

// Migration (一次性): 職級改名 d → D.supervisor（2026-09-16）。guaranteed_pay.levels 用 `level:driving` 做 key，
// 舊 'd:0'/'d:1' 改名為 'D.supervisor:0'/'D.supervisor:1'，保留原值。
(async () => {
  try {
    const gp = await loadJSON(GP_FILE, null);
    if (gp && gp.levels) {
      let dirty = false;
      for (const [oldK, newK] of [['d:0', 'D.supervisor:0'], ['d:1', 'D.supervisor:1']]) {
        if (Object.prototype.hasOwnProperty.call(gp.levels, oldK)) {
          gp.levels[newK] = gp.levels[oldK];
          delete gp.levels[oldK];
          dirty = true;
        }
      }
      if (dirty) { await saveJSON(GP_FILE, gp); console.log('migrateGpRenameDsu: 包薪 levels d: → D.supervisor: 已搬'); }
    }
  } catch (e) { console.error('migrateGpRenameDsu error:', e.message); }
})();

// ===================== QUIZ (邏輯與智力測驗) =====================
// 員工每人限做一次；題目由 admin 管理（data/quiz_questions.json → Redis）。
// Stores: quiz_questions.json（題目，含正確答案）、quiz_records.json（作答記錄）

// 員工攞題（洗走答案）；順便講返佢做咗未
app.get('/api/quiz/questions', authRequired('employee'), async (req, res) => {
  try {
    const questions = await loadJSON('quiz_questions.json', []);
    const records = await loadJSON('quiz_records.json', []);
    const taken = records.some(r => r.employee_id === req.session.user_id);
    const safe = questions.map(q => ({
      id: q.id,
      category: q.category,
      question: q.question,
      options: (q.options || []).map(o => ({ key: o.key, text: o.text }))
    }));
    res.json({ taken, total: safe.length, questions: safe });
  } catch (e) {
    res.status(500).json({ error: '讀取題目失敗' });
  }
});

// 員工睇自己嘅記錄（做咗 -> 連正確答案 + 解釋，畀佢重睇）
app.get('/api/quiz/record', authRequired('employee'), async (req, res) => {
  try {
    const records = await loadJSON('quiz_records.json', []);
    const rec = records.find(r => r.employee_id === req.session.user_id);
    if (!rec) return res.json({ record: null });
    const questions = await loadJSON('quiz_questions.json', []);
    const qmap = {};
    questions.forEach(q => { qmap[q.id] = q; });
    const details = (rec.details || []).map(d => {
      const q = qmap[d.qid] || {};
      return {
        qid: d.qid,
        category: q.category || '',
        question: q.question || '',
        options: (q.options || []).map(o => ({ key: o.key, text: o.text })),
        chosen: d.chosen,
        correct: d.correct,
        correctAnswer: q.answer || '',
        explanation: q.explanation || ''
      };
    });
    res.json({ record: { id: rec.id, score: rec.score, total: rec.total, correct: rec.correct, percent: rec.percent, submitted_at: toHKTStr(rec.submitted_at) }, details });
  } catch (e) {
    res.status(500).json({ error: '讀取記錄失敗' });
  }
});

// 員工交卷（限做一次）
app.post('/api/quiz/submit', authRequired('employee'), async (req, res) => {
  try {
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(401).json({ error: '員工不存在' });

    const records = await loadJSON('quiz_records.json', []);
    if (records.some(r => r.employee_id === emp.id)) {
      return res.status(403).json({ error: '你已經做過呢份測驗，每人限做一次' });
    }

    const questions = await loadJSON('quiz_questions.json', []);
    if (!questions.length) return res.status(400).json({ error: '題庫尚未準備好' });

    const answers = (req.body && req.body.answers) || {};
    let correct = 0;
    const details = [];
    questions.forEach(q => {
      const chosen = answers[q.id];
      const isCorrect = chosen != null && String(chosen) === String(q.answer);
      if (isCorrect) correct++;
      details.push({ qid: q.id, chosen: chosen != null ? String(chosen) : null, correct: isCorrect });
    });
    const total = questions.length;
    const percent = total ? Math.round((correct / total) * 100) : 0;
    const rec = {
      id: uuidv4(),
      employee_id: emp.id,
      emp_number: emp.emp_number,
      name: emp.name,
      group: emp.group_name || '',
      level: emp.level || '',
      answers,
      correct,
      total,
      score: correct,
      percent,
      details,
      submitted_at: nowStr()
    };
    records.push(rec);
    await saveJSON('quiz_records.json', records);
    res.json({ success: true, score: correct, total, percent, correct });
  } catch (e) {
    res.status(500).json({ error: '提交失敗：' + e.message });
  }
});

// ---------- Admin ----------
// 全員記錄
app.get('/api/admin/quiz/records', authRequired('admin'), requirePermission('quiz'), async (req, res) => {
  try {
    const records = await loadJSON('quiz_records.json', []);
    const sorted = records.slice().sort((a, b) => (b.submitted_at || '').localeCompare(a.submitted_at || ''))
      .map(r => ({ ...r, submitted_at: toHKTStr(r.submitted_at) }));
    res.json({ records: sorted, total: sorted.length });
  } catch (e) {
    res.status(500).json({ error: '讀取記錄失敗' });
  }
});

// 題目（含答案，管理用）
app.get('/api/admin/quiz/questions', authRequired('admin'), requirePermission('quiz'), async (req, res) => {
  try {
    const questions = await loadJSON('quiz_questions.json', []);
    res.json({ questions });
  } catch (e) {
    res.status(500).json({ error: '讀取題目失敗' });
  }
});

function normalizeQuizQuestion(q) {
  const id = String(q.id || '').trim();
  const category = String(q.category || '').trim();
  const question = String(q.question || '').trim();
  const opts = Array.isArray(q.options) ? q.options : [];
  const options = opts.map(o => ({ key: String(o.key), text: String(o.text || '').trim() })).filter(o => o.key && o.text);
  const answer = String(q.answer || '').trim();
  const explanation = String(q.explanation || '').trim();
  return { id, category, question, options, answer, explanation };
}

app.post('/api/admin/quiz/questions', authRequired('admin'), requirePermission('quiz'), async (req, res) => {
  try {
    const q = normalizeQuizQuestion(req.body);
    if (!q.question) return res.status(400).json({ error: '題目不能為空' });
    if (q.options.length < 2) return res.status(400).json({ error: '至少需要 2 個選項' });
    if (!q.answer || !q.options.some(o => o.key === q.answer)) return res.status(400).json({ error: '正確答案必須是其中一個選項 key' });
    const questions = await loadJSON('quiz_questions.json', []);
    if (!q.id) q.id = 'q' + (questions.length + 1) + '_' + Date.now().toString().slice(-4);
    if (questions.some(x => x.id === q.id)) return res.status(400).json({ error: '題目 ID 重複' });
    questions.push(q);
    await saveJSON('quiz_questions.json', questions);
    res.json({ success: true, question: q });
  } catch (e) {
    res.status(500).json({ error: '新增失敗：' + e.message });
  }
});

app.put('/api/admin/quiz/questions/:id', authRequired('admin'), requirePermission('quiz'), async (req, res) => {
  try {
    const qid = req.params.id;
    const questions = await loadJSON('quiz_questions.json', []);
    const idx = questions.findIndex(x => x.id === qid);
    if (idx < 0) return res.status(404).json({ error: '題目不存在' });
    const q = normalizeQuizQuestion(req.body);
    if (!q.question) return res.status(400).json({ error: '題目不能為空' });
    if (q.options.length < 2) return res.status(400).json({ error: '至少需要 2 個選項' });
    if (!q.answer || !q.options.some(o => o.key === q.answer)) return res.status(400).json({ error: '正確答案必須是其中一個選項 key' });
    q.id = qid;
    questions[idx] = q;
    await saveJSON('quiz_questions.json', questions);
    res.json({ success: true, question: q });
  } catch (e) {
    res.status(500).json({ error: '更新失敗：' + e.message });
  }
});

app.delete('/api/admin/quiz/questions/:id', authRequired('admin'), requirePermission('quiz'), async (req, res) => {
  try {
    const qid = req.params.id;
    const questions = await loadJSON('quiz_questions.json', []);
    const idx = questions.findIndex(x => x.id === qid);
    if (idx < 0) return res.status(404).json({ error: '題目不存在' });
    questions.splice(idx, 1);
    await saveJSON('quiz_questions.json', questions);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: '刪除失敗：' + e.message });
  }
});

// 記錄匯出（CSV，Excel 可直接開）
app.get('/api/admin/quiz/export', authRequired('admin'), requirePermission('quiz'), async (req, res) => {
  try {
    const records = await loadJSON('quiz_records.json', []);
    const header = ['員工編號', '姓名', '組別', '職級', '答對題數', '總題數', '答對率%', '提交時間'];
    const lines = [header.join(',')];
    records.slice().sort((a, b) => (b.submitted_at || '').localeCompare(a.submitted_at || ''))
      .forEach(r => {
        const row = [r.emp_number, r.name, r.group || '', r.level || '', r.correct, r.total, r.percent, toHKTStr(r.submitted_at)];
        lines.push(row.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','));
      });
    const csv = '﻿' + lines.join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="quiz_records.csv"');
    res.send(csv);
  } catch (e) {
    res.status(500).json({ error: '匯出失敗' });
  }
});

// ===================== GAMES (小遊戲 + 排行榜) =====================
// 員工可以無限玩，每次送分數；系統記錄每人每款遊戲最佳分，並提供全員排行榜。
// Stores: game_scores.json（按 game id 分組，key = employee_id）。
// ⚠️ 呢個 store 含員工名 + 分數，runtime 數據，唔 commit（已加 .gitignore）。
const GAMES = {
  reaction: { id: 'reaction', name: '反應測試', desc: '見到綠色就撳，越快越好', unit: 'ms', lowerIsBetter: true, min: 80, max: 5000 },
  '2048': { id: '2048', name: '2048', desc: '合併相同數字，分數越高越好', unit: '分', lowerIsBetter: false, min: 0, max: 5000000 },
  simon: { id: 'simon', name: '記憶閃燈', desc: '跟住閃燈順序撳，越長越好', unit: '關', lowerIsBetter: false, min: 0, max: 50 },
  stroop: { id: 'stroop', name: '色字測試', desc: '撳文字嘅顏色（唔係字義），愈快愈高分', unit: '分', lowerIsBetter: false, min: 0, max: 750 },
  nummem: { id: 'nummem', name: '記憶數字', desc: '記低閃過嘅數字，越長越好', unit: '位', lowerIsBetter: false, min: 0, max: 20 },
  tapspeed: { id: 'tapspeed', name: '狂撳測試', desc: '限時 5 秒盡量撳，撳幾多下', unit: '下', lowerIsBetter: false, min: 0, max: 100 },
  dirreact: { id: 'dirreact', name: '方向反應', desc: '出箭嘴撳對應方向，愈快愈高分', unit: '分', lowerIsBetter: false, min: 0, max: 750 },
  math: { id: 'math', name: '數學心算', desc: '限時計算式，愈快愈高分', unit: '分', lowerIsBetter: false, min: 0, max: 750 },
  schulte: { id: 'schulte', name: '舒爾特方格', desc: '按 1→25 順序撳，愈快愈高分（無上限）', unit: '分', lowerIsBetter: false, min: 0, max: 99999999 },
  mahjong: { id: 'mahjong', name: '上海麻雀', desc: '配對消除所有麻雀牌，愈快愈高分', unit: '分', lowerIsBetter: false, min: 0, max: 2500 },
  dash: { id: 'dash', name: '閃身步 · 老頭回避怪', desc: '左右閃避怪物，撐越耐分數越高', unit: '分', lowerIsBetter: false, min: 0, max: 999999 }
};
const GAME_IDS = Object.keys(GAMES);

app.get('/api/games/meta', authRequired('employee'), async (req, res) => {
  try {
    const store = await loadJSON('game_scores.json', {});
    const games = GAME_IDS.map(g => {
      const e = (store[g] || {})[req.session.user_id];
      return { ...GAMES[g], myBest: e ? e.best : null };
    });
    res.json({ games });
  } catch (e) { res.status(500).json({ error: '讀取失敗' }); }
});

app.post('/api/games/submit', authRequired('employee'), async (req, res) => {
  try {
    const gameId = req.body && req.body.game;
    const g = GAMES[gameId];
    if (!g) return res.status(400).json({ error: '未知遊戲' });
    let score = Number(req.body && req.body.score);
    if (!isFinite(score)) return res.status(400).json({ error: '分數無效' });
    score = Math.round(score);
    if (score < g.min || score > g.max) return res.status(400).json({ error: '分數超出合理範圍' });
    const employees = await loadJSON('employees.json', []);
    const emp = employees.find(e => e.id === req.session.user_id);
    if (!emp) return res.status(401).json({ error: '員工不存在' });
    const store = await loadJSON('game_scores.json', {});
    if (!store[gameId]) store[gameId] = {};
    const prev = store[gameId][emp.id];
    const isBetter = !prev || (g.lowerIsBetter ? score < prev.best : score > prev.best);
    const best = isBetter ? score : (prev ? prev.best : score);
    store[gameId][emp.id] = {
      employee_id: emp.id,
      emp_number: emp.emp_number,
      name: emp.name,
      best,
      plays: (prev ? prev.plays : 0) + 1,
      last_played: nowStr()
    };
    await saveJSON('game_scores.json', store);
    const entries = Object.values(store[gameId]).sort((a, b) => g.lowerIsBetter ? a.best - b.best : b.best - a.best);
    const rank = entries.findIndex(e => e.employee_id === emp.id) + 1;
    res.json({ success: true, best, isNewBest: isBetter, rank, total: entries.length });
  } catch (e) { res.status(500).json({ error: '提交失敗：' + e.message }); }
});

app.get('/api/games/leaderboard', authRequired('employee'), async (req, res) => {
  try {
    const gameId = req.query.game;
    const g = GAMES[gameId];
    if (!g) return res.status(400).json({ error: '未知遊戲' });
    const store = await loadJSON('game_scores.json', {});
    const all = Object.values(store[gameId] || {}).sort((a, b) => g.lowerIsBetter ? a.best - b.best : b.best - a.best);
    const leaderboard = all.slice(0, 20).map((e, i) => ({ rank: i + 1, name: e.name, emp_number: e.emp_number, best: e.best, plays: e.plays }));
    const me = (store[gameId] || {})[req.session.user_id];
    const myRank = me ? all.findIndex(e => e.employee_id === req.session.user_id) + 1 : null;
    res.json({ game: g, leaderboard, myRank, myBest: me ? me.best : null, total: all.length });
  } catch (e) { res.status(500).json({ error: '讀取排行榜失敗' }); }
});

// 每日自動備份快照（香港時間約 03:00 執行一次；Railway 唔保證精準時間，但每日至少一次）
if (!isVercel) {
  const scheduleDailyBackup = () => {
    const now = new Date(Date.now() + 8 * 3600000);
    const ms = ((27 - now.getHours()) * 60 - now.getMinutes()) * 60000; // 距下個 03:00 HKT
    const delay = ms <= 0 ? ms + 24 * 3600000 : ms;
    setTimeout(async () => {
      await takeDailyBackupSnapshot();
      scheduleDailyBackup();
    }, delay);
  };
  scheduleDailyBackup();
  // 啟動時都做一次（確保部署後即刻有當日快照）
  takeDailyBackupSnapshot();
}

// Start server locally only (not on Vercel)
if (!isVercel) {
  app.listen(PORT, () => {
    console.log(`BIOCYCLE Exam System running on http://localhost:${PORT}`);
    console.log(`Admin panel: http://localhost:${PORT}/admin`);
    console.log(`Employee exam: http://localhost:${PORT}`);
  });
}
