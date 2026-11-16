# -*- coding: utf-8 -*-
"""
逐題作答詳情（後台「睇卷」）UI 回歸 — 本機靜態 server + 真 Chromium。
零 prod 風險：fetch 全部 stub，唔起 Node server、唔連 Upstash、唔寫 data。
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

# ---- fixture：4 題，2 對 2 錯 ----
DETAILS = [
    {"questionNumber": 1, "questionText": "IPM 的第一步是甚麼？",
     "options": ["A. 施用農藥", "B. 檢查與監測", "C. 封堵縫隙", "D. 客戶溝通"],
     "userAnswer": 1, "correctAnswer": 1, "isCorrect": True},
    {"questionNumber": 2, "questionText": "BioKill 藥餌對大鼠的致死進食次數？",
     "options": ["A. 1次", "B. 2次", "C. 3次", "D. 4次"],
     "userAnswer": 0, "correctAnswer": 1, "isCorrect": False},
    {"questionNumber": 3, "questionText": "以下哪項屬個人防護裝備？",
     "options": ["A. 手套", "B. 電筒", "C. 記錄板", "D. 膠袋"],
     "userAnswer": 0, "correctAnswer": 0, "isCorrect": True},
    {"questionNumber": 4, "questionText": "施藥後最短禁止進入時間？",
     "options": ["A. 30 分鐘", "B. 2 小時", "C. 4 小時", "D. 8 小時"],
     "userAnswer": 3, "correctAnswer": 2, "isCorrect": False},
]

META_NEW = {"id": 1, "emp_name": "Chan Tai Man", "emp_number": "ST001", "level_label": "初級技術員",
            "topic_name": "職業安全", "topic_name_en": "Occupational Safety", "mc_correct": 2, "mc_total": 4,
            "mc_score": 50, "passed": 0, "submitted_at": "2026-11-16 09:30", "time_used": 480,
            "month": 11, "year": 2026, "max_wrong": 4}
META_OLD = dict(META_NEW, id=2, emp_name="Lee Siu Ming", emp_number="ST002",
                mc_correct=4, mc_total=5, mc_score=80, passed=1)

ROWS = [
    {"id": 1, "emp_number": "ST001", "emp_name": "Chan Tai Man", "level": "junior", "level_label": "初級技術員",
     "group_name": "A", "topic_name": "職業安全", "mc_score": 50, "mc_correct": 2, "mc_total": 4,
     "essay_score": 0, "total_score": 50, "passed": 0, "essay_graded": 1, "submitted_at": "2026-11-16 09:30"},
    {"id": 2, "emp_number": "ST002", "emp_name": "Lee Siu Ming", "level": "junior", "level_label": "初級技術員",
     "group_name": "A", "topic_name": "職業安全", "mc_score": 80, "mc_correct": 4, "mc_total": 5,
     "essay_score": 0, "total_score": 80, "passed": 1, "essay_graded": 1, "submitted_at": "2026-10-16 09:30"},
]

STUB = """
window.__detailCalls = [];
window.fetch = function (url, opts) {
  url = String(url && url.url ? url.url : url);
  function R(obj) { return Promise.resolve(new Response(JSON.stringify(obj), {status:200, headers:{'Content-Type':'application/json'}})); }
  if (/\\/api\\/admin\\/results\\/\\d+\\/details/.test(url)) {
    var id = parseInt(url.match(/results\\/(\\d+)\\/details/)[1]);
    window.__detailCalls.push(id);
    if (id === 1) return R({success:true, meta: META_NEW, details: DETAILS});
    if (id === 2) return R({success:true, meta: META_OLD, details: null});
    return R({success:false, error:'找不到成績記錄'});
  }
  if (/\\/api\\/admin\\/job-levels/.test(url)) {
    return R({success:true, jobLevels:[{key:'junior', label:'初級技術員', order:1}]});
  }
  if (/\\/api\\/admin\\/results/.test(url)) {
    return R({success:true, results: ROWS});
  }
  return R({authenticated:false, ok:true, success:true});
};
"""

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
    ctx.add_init_script("var META_NEW=%s; var META_OLD=%s; var DETAILS=%s; var ROWS=%s;\n%s" % (
        json.dumps(META_NEW, ensure_ascii=False), json.dumps(META_OLD, ensure_ascii=False),
        json.dumps(DETAILS, ensure_ascii=False), json.dumps(ROWS, ensure_ascii=False), STUB))
    pg = ctx.new_page()
    errors = []
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.goto(BASE + '/admin.html', wait_until='domcontentloaded')
    pg.wait_for_timeout(300)

    print('\n[A] 成績表「睇卷」入口')
    pg.evaluate("showScreen('adminPanel'); adminData={isSuper:true,permissions:[]};")
    pg.wait_for_timeout(120)
    pg.evaluate("loadResults()")
    pg.wait_for_timeout(500)

    ck('A1 每行都有「睇卷」掣', pg.locator('#resultsTable button:has-text("睇卷")').count() == 2,
       pg.locator('#resultsTable button:has-text("睇卷")').count())
    ck('A2 「睇卷」唔會撞爛原本「刪除」掣', pg.locator('#resultsTable button:has-text("刪除")').count() == 2)
    ck('A3 「睇卷」傳正確 result id',
       'showResultDetails(1)' in pg.locator('#resultsTable button:has-text("睇卷")').first.get_attribute('onclick'),
       pg.locator('#resultsTable button:has-text("睇卷")').first.get_attribute('onclick'))

    print('\n[B] 新記錄：逐題詳情')
    pg.locator('#resultsTable button:has-text("睇卷")').first.click()
    pg.wait_for_timeout(500)

    ck('B1 modal 彈出', pg.locator('#resultDetailModal').count() == 1)
    ck('B2 標題有員工編號／姓名／主題',
       'ST001' in pg.locator('#resultDetailModal .modal-header h3').inner_text() and
       'Chan Tai Man' in pg.locator('#resultDetailModal .modal-header h3').inner_text() and
       '職業安全' in pg.locator('#resultDetailModal .modal-header h3').inner_text(),
       pg.locator('#resultDetailModal .modal-header h3').inner_text())
    ck('B3 顯示分數／答對數／錯幾題',
       '50%' in pg.locator('#resultDetailModal .modal-body').inner_text() and
       '答對 2 / 4' in pg.locator('#resultDetailModal .modal-body').inner_text())
    ck('B4 顯示合格線 max_wrong=4', '最多可錯 4 題' in pg.locator('#resultDetailModal .modal-body').inner_text())
    ck('B5 4 題全部列出', pg.locator('#resultDetailModal [data-ok]').count() == 4,
       pg.locator('#resultDetailModal [data-ok]').count())
    ck('B6 對／錯標記 2 對 2 錯',
       pg.locator('#resultDetailModal [data-ok="1"]').count() == 2 and
       pg.locator('#resultDetailModal [data-ok="0"]').count() == 2)
    bl = pg.evaluate("""()=>{
      const w = document.querySelector('#resultDetailModal [data-ok="0"]');
      const o = document.querySelector('#resultDetailModal [data-ok="1"]');
      return {wrong: getComputedStyle(w).borderLeftColor, ok: getComputedStyle(o).borderLeftColor};
    }""")
    ck('B7 答錯題有紅框、答對有綠框',
       bl['wrong'] == 'rgb(209, 43, 43)' and bl['ok'] == 'rgb(26, 138, 79)', bl)
    body_txt = pg.locator('#resultDetailModal .modal-body').inner_text()
    ck('B8 正確答案有標示', '✓ 正確答案' in body_txt)
    ck('B9 考生揀錯嘅選項有標示', '✗ 佢揀咗呢個' in body_txt)
    ck('B10 題目文字有顯示', 'BioKill 藥餌對大鼠的致死進食次數？' in body_txt)
    ck('B11 選項文字有顯示', 'B. 2次' in body_txt)

    # 顏色：正確選項綠底、揀錯紅底
    bg = pg.evaluate("""()=>{
      const wrong = document.querySelectorAll('#resultDetailModal [data-ok="0"]')[0];
      const divs = [...wrong.querySelectorAll('div')].map(d=>getComputedStyle(d).backgroundColor);
      return divs;
    }""")
    ck('B12 答錯題內有紅底（揀錯）同綠底（正確）',
       'rgb(253, 234, 234)' in bg and 'rgb(232, 245, 233)' in bg, bg)

    print('\n[C] 只睇錯題')
    pg.evaluate("document.getElementById('rdOnlyWrong').click()")
    pg.wait_for_timeout(200)
    visible = pg.evaluate("""[...document.querySelectorAll('#resultDetailModal [data-ok]')]
        .filter(e=>e.offsetParent!==null).length""")
    ck('C1 勾選後只顯示 2 題錯題', visible == 2, visible)
    pg.evaluate("document.getElementById('rdOnlyWrong').click()")
    pg.wait_for_timeout(200)
    visible2 = pg.evaluate("""[...document.querySelectorAll('#resultDetailModal [data-ok]')]
        .filter(e=>e.offsetParent!==null).length""")
    ck('C2 取消勾選回復 4 題', visible2 == 4, visible2)

    print('\n[D] 關閉')
    pg.locator('#resultDetailModal .modal-footer button').click()
    pg.wait_for_timeout(200)
    ck('D1 關閉後 modal 移除', pg.locator('#resultDetailModal').count() == 0)

    print('\n[E] 舊記錄（冇存詳情）')
    pg.locator('#resultsTable button:has-text("睇卷")').nth(1).click()
    pg.wait_for_timeout(400)
    old_txt = pg.locator('#resultDetailModal .modal-body').inner_text()
    ck('E1 有提示係舊版本', '舊版本交嘅' in old_txt or '未儲存逐題作答' in old_txt, old_txt[:120])
    ck('E2 舊記錄唔會顯示假題目', pg.locator('#resultDetailModal [data-ok]').count() == 0)
    ck('E3 舊記錄仍顯示分數', '80%' in old_txt)
    pg.evaluate("closeResultDetail()")
    pg.wait_for_timeout(150)

    print('\n[F] 手機 390px')
    pg.set_viewport_size({'width': 390, 'height': 844})
    pg.wait_for_timeout(150)
    pg.locator('#resultsTable button:has-text("睇卷")').first.click()
    pg.wait_for_timeout(400)
    box = pg.evaluate("""()=>{
      const m = document.querySelector('#resultDetailModal .modal-content');
      const r = m.getBoundingClientRect();
      return {w: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right),
              vw: window.innerWidth, scrollW: m.scrollWidth, clientW: m.clientWidth,
              docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1};
    }""")
    ck('F1 modal 完全喺畫面內', box['left'] >= 0 and box['right'] <= box['vw'] + 1, box)
    ck('F2 modal 內容冇橫向溢出', box['scrollW'] <= box['clientW'] + 1, box)
    ck('F3 頁面冇被推寬', box['docOverflow'] is False, box)
    ck('F4 手機仍然 4 題齊全', pg.locator('#resultDetailModal [data-ok]').count() == 4)

    ck('G1 全程冇 JS error', len(errors) == 0, errors[:3])
    browser.close()

print('\n===== %d passed, %d failed =====' % (len(PASS), len(FAIL)))
if FAIL:
    print('FAILED: ' + ', '.join(FAIL))
