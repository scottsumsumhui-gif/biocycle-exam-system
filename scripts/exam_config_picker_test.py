# -*- coding: utf-8 -*-
"""
後台「考試日期／時間選單」回歸 — 本機靜態 server + 真 Chromium。
零 prod 風險：fetch 全部 stub，唔起 Node server、唔連 Upstash、唔寫 data。
驗證：全部選單化、分鐘 15 分鐘間隔、寫入格式半形 YYYY-MM-DD HH:mm、
      舊全形冒號/非 15 分鐘設定正常 parse 且唔會被靜靜改、開始<結束驗證、手機無溢出。
"""
import threading, functools, http.server, socketserver, pathlib, json
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent / 'public'
PASS, FAIL = [], []

def ck(name, cond, extra=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS  ' if cond else '  FAIL  ') + name + (('  | ' + str(extra)) if extra else ''))

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

handler = functools.partial(Quiet, directory=str(ROOT))
srv = socketserver.TCPServer(('127.0.0.1', 0), handler)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = 'http://127.0.0.1:%d' % port

CONFIGS = [
    {"id": 1, "year": 2026, "month": 11, "topic_id": 4, "topic_name": "職業安全",
     "groups": "I", "start_date": "2026-11-25 07:30", "end_date": "2026-11-25 08:15", "is_active": 1},
    # 舊設定：全形冒號 + 分鐘 10（非 15 倍數）→ 測試容錯
    {"id": 2, "year": 2026, "month": 11, "topic_id": 4, "topic_name": "職業安全",
     "groups": "G", "start_date": "2026-11-24 07：30", "end_date": "2026-11-24 08：10", "is_active": 0},
]

STUB = r"""
window.__posts = []; window.__puts = []; window.__dialogs = [];
window.fetch = function (url, opts) {
  opts = opts || {};
  url = String(url && url.url ? url.url : url);
  function R(obj) { return Promise.resolve(new Response(JSON.stringify(obj), {status:200, headers:{'Content-Type':'application/json'}})); }
  var method = (opts.method || 'GET').toUpperCase();
  if (/\/api\/topics/.test(url)) return R({success:true, topics:[{id:4,name:'職業安全',name_en:'Occupational Safety'}]});
  if (/\/api\/admin\/exam-config\/\d+/.test(url) && method === 'PUT') {
    window.__puts.push({url:url, body: JSON.parse(opts.body || '{}')}); return R({success:true});
  }
  if (/\/api\/admin\/exam-config/.test(url) && method === 'POST') {
    window.__posts.push({url:url, body: JSON.parse(opts.body || '{}')}); return R({success:true});
  }
  if (/\/api\/admin\/exam-config/.test(url)) return R({success:true, configs: CONFIGS});
  return R({authenticated:false, ok:true, success:true});
};
"""

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
    ctx.add_init_script("var CONFIGS=%s;\n%s" % (
        json.dumps(CONFIGS, ensure_ascii=False), STUB))
    pg = ctx.new_page()
    errors = []
    pg.on('pageerror', lambda e: errors.append(str(e)))
    dialogs = []
    pg.on('dialog', lambda d: (dialogs.append(d.message), d.accept()))
    pg.goto(BASE + '/admin.html', wait_until='domcontentloaded')
    pg.wait_for_timeout(250)

    print('=== A. 載入考試配置頁 ===')
    pg.evaluate("""async () => {
      if (!document.getElementById('adminBody')) {
        var d = document.createElement('div'); d.id = 'adminBody'; document.body.appendChild(d);
      }
      // 模擬已登入：後台容器預設 hidden，強制顯示先可以做真實互動
      ['adminPanel', 'adminBody', 'configForm'].forEach(function (id) {
        var e = document.getElementById(id);
        if (e) { e.style.display = 'block'; e.style.visibility = 'visible'; }
      });
      document.querySelectorAll('.admin-overlay, .login-overlay, #loginScreen').forEach(function (e) {
        e.style.display = 'none';
      });
      await loadExamConfig();
    }""")
    ck('A1 配置表格渲染', pg.locator('#adminBody table.data-table').count() == 1)
    ck('A2 configForm 容器存在', pg.locator('#configForm').count() == 1)

    print('=== B. 新增表單：全部選單化 ===')
    pg.evaluate("() => showAddConfig()")
    def tag(sel):
        return pg.evaluate("(s)=>{const e=document.querySelector(s);return e?e.tagName.toLowerCase():null}", sel)
    def set_date(sel, v):
        pg.evaluate("""([s,v])=>{const e=document.querySelector(s); e.value=v; e.dispatchEvent(new Event('change',{bubbles:true}));}""", [sel, v])
    def set_sel(sel, v):
        pg.evaluate("""([s,v])=>{const e=document.querySelector(s); e.value=v; e.dispatchEvent(new Event('change',{bubbles:true}));}""", [sel, v])
    ck('B1 月份係 SELECT', tag('#cfgMonth') == 'select')
    ck('B2 年份係 SELECT', tag('#cfgYear') == 'select')
    ck('B3 開始日期係 input[type=date]',
       pg.get_attribute('#cfgStartDate', 'type') == 'date')
    ck('B4 結束日期係 input[type=date]',
       pg.get_attribute('#cfgEndDate', 'type') == 'date')
    ck('B5 開始小時係 SELECT', tag('#cfgStartHour') == 'select')
    ck('B6 結束分鐘係 SELECT', tag('#cfgEndMin') == 'select')
    ck('B7 舊手打 input 已移除', pg.locator('#cfgStart, #cfgEnd, #editCfgStart, #editCfgEnd').count() == 0)
    ck('B8 月份 12 個選項', pg.locator('#cfgMonth option').count() == 12)
    ck('B9 年份 4 個選項', pg.locator('#cfgYear option').count() == 4)
    ck('B10 小時 24 個選項', pg.locator('#cfgStartHour option').count() == 24)
    mins = pg.locator('#cfgStartMin option').all_text_contents()
    ck('B11 分鐘只有 00/15/30/45', mins == ['00', '15', '30', '45'], mins)
    mins_e = pg.locator('#cfgEndMin option').all_text_contents()
    ck('B12 結束分鐘只有 00/15/30/45', mins_e == ['00', '15', '30', '45'], mins_e)
    ck('B13 提示列存在', pg.locator('#configForm .cfg-hint').count() == 1)

    print('=== C. 選單改值 → preview 即時更新 ===')
    set_date('#cfgStartDate', '2026-11-25')
    set_sel('#cfgStartHour', '07')
    set_sel('#cfgStartMin', '30')
    set_date('#cfgEndDate', '2026-11-25')
    set_sel('#cfgEndHour', '08')
    set_sel('#cfgEndMin', '15')
    pg.wait_for_timeout(120)
    ck('C1 開始 preview = 2026-11-25 07:30',
       pg.locator('#cfgStartPreview').inner_text() == '2026-11-25 07:30',
       pg.locator('#cfgStartPreview').inner_text())
    ck('C2 結束 preview = 2026-11-25 08:15',
       pg.locator('#cfgEndPreview').inner_text() == '2026-11-25 08:15',
       pg.locator('#cfgEndPreview').inner_text())

    print('=== D. 新增 → POST body 格式正確 ===')
    pg.evaluate("async () => { await addConfig(); }")
    posts = pg.evaluate("() => window.__posts")
    ck('D1 POST 被觸發一次', len(posts) == 1, posts)
    body = posts[0]['body'] if posts else {}
    ck('D2 startDate = 2026-11-25 07:30（半形）', body.get('startDate') == '2026-11-25 07:30', body.get('startDate'))
    ck('D3 endDate = 2026-11-25 08:15（半形）', body.get('endDate') == '2026-11-25 08:15', body.get('endDate'))
    ck('D4 冇全形冒號', '：' not in json.dumps(body, ensure_ascii=False))
    ck('D5 month/year 正確', str(body.get('month')) == '11' and str(body.get('year')) == '2026', body)

    print('=== E. 開始 >= 結束會被擋、唔 POST ===')
    pg.evaluate("() => showAddConfig()")
    set_date('#cfgStartDate', '2026-11-25')
    set_sel('#cfgStartHour', '09')
    set_sel('#cfgStartMin', '00')
    set_date('#cfgEndDate', '2026-11-25')
    set_sel('#cfgEndHour', '08')
    set_sel('#cfgEndMin', '00')
    before = pg.evaluate("() => window.__posts.length")
    pg.evaluate("async () => { await addConfig(); }")
    after = pg.evaluate("() => window.__posts.length")
    ck('E1 冇新增 POST', before == after, (before, after))
    ck('E2 有提示「結束時間必須遲過開始時間」',
       any('結束時間必須遲過開始時間' in d for d in dialogs), dialogs)

    print('=== F. 編輯舊設定（全形冒號 + 非 15 分鐘） ===')
    pg.evaluate("async () => { await editConfig(2); }")
    ck('F1 全形冒號被 normalize：日期 = 2026-11-24',
       pg.input_value('#editCfgStartDate') == '2026-11-24', pg.input_value('#editCfgStartDate'))
    ck('F2 全形冒號被 normalize：開始小時 = 07',
       pg.input_value('#editCfgStartHour') == '07', pg.input_value('#editCfgStartHour'))
    ck('F3 全形冒號被 normalize：開始分鐘 = 30',
       pg.input_value('#editCfgStartMin') == '30', pg.input_value('#editCfgStartMin'))
    ck('F4 非 15 倍數分鐘保留做「原設定」且選中 10',
       pg.input_value('#editCfgEndMin') == '10', pg.input_value('#editCfgEndMin'))
    ck('F5 「原設定」option 有標示',
       any('原設定' in t for t in pg.locator('#editCfgEndMin option').all_text_contents()),
       pg.locator('#editCfgEndMin option').all_text_contents())
    ck('F6 結束 preview 係半形 2026-11-24 08:10',
       pg.locator('#editCfgEndPreview').inner_text() == '2026-11-24 08:10',
       pg.locator('#editCfgEndPreview').inner_text())
    ck('F7 開始分鐘 select 仍只有 4 個 15 分鐘選項',
       pg.locator('#editCfgStartMin option').count() == 4,
       pg.locator('#editCfgStartMin option').all_text_contents())

    print('=== G. 保存 → PUT body 格式正確 ===')
    pg.evaluate("async () => { await saveConfig(2); }")
    puts = pg.evaluate("() => window.__puts")
    ck('G1 PUT 被觸發一次', len(puts) == 1, puts)
    pb = puts[0]['body'] if puts else {}
    ck('G2 startDate 半形 2026-11-24 07:30', pb.get('startDate') == '2026-11-24 07:30', pb.get('startDate'))
    ck('G3 endDate 半形 2026-11-24 08:10', pb.get('endDate') == '2026-11-24 08:10', pb.get('endDate'))
    ck('G4 冇全形冒號', '：' not in json.dumps(pb, ensure_ascii=False))

    print('=== H. 手機 390px 排版 ===')
    pg.set_viewport_size({'width': 390, 'height': 900})
    pg.evaluate("() => showAddConfig()")
    pg.wait_for_timeout(150)
    over = pg.evaluate("""() => {
      const f = document.getElementById('configForm');
      const r = f.getBoundingClientRect();
      return {docW: document.documentElement.scrollWidth, winW: window.innerWidth,
              formRight: Math.round(r.right), dateW: Math.round(document.querySelector('#cfgStartDate').getBoundingClientRect().width)};
    }""")
    ck('H1 無橫向溢出', over['docW'] <= over['winW'] + 1, over)
    ck('H2 日期輸入有實際寬度', over['dateW'] > 100, over)
    ck('H3 picker 全部可見',
       pg.locator('#cfgStartDate, #cfgStartHour, #cfgStartMin, #cfgEndDate, #cfgEndHour, #cfgEndMin').count() == 6)

    ck('Z 頁面冇 JS 錯誤', len(errors) == 0, errors[:3])

    browser.close()

print('\n===== 結果：%d PASS / %d FAIL =====' % (len(PASS), len(FAIL)))
if FAIL:
    print('FAIL:', '; '.join(FAIL))
    raise SystemExit(1)
