"""E2E: 前台員工「記錄 > 讚賞信」只顯示自己有份嘅讚賞信 + 內容/金額。
起 local server（file mode），注入 employee session（ST388, id 14）+ 測試讚賞信資料，
用 Python Playwright 開 index.html，檢查 tab、pane、只見自己嘅信、金額總額。
唔寫 prod；改動 local data 並喺最後還原。
"""
import json, os, subprocess, sys, time, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'data')
PORT = 4002
SID = 'e2e-front-praise-session'

def p(f): return os.path.join(DATA, f)
def read(f, d):
    try:
        with open(p(f), encoding='utf-8') as x: return json.load(x)
    except Exception: return d
def write(f, d):
    with open(p(f), 'w', encoding='utf-8') as x: json.dump(d, x, ensure_ascii=False, indent=2)

def ok(m): print('OK:', m)
def assert_(c, m):
    if not c: print('FAIL:', m); sys.exit(1)
    ok(m)

# backup
sess_before = read('sessions.json', [])
comm_before = read('commendation_rewards.json', [])
write('sessions.front-bak.json', sess_before)
write('commendation_rewards.front-bak.json', comm_before)

# inject employee session ST388 (id 14)
sess = [s for s in sess_before if s.get('id') != SID]
sess.append({'id': SID, 'user_type': 'employee', 'user_id': 14, 'username': 'ST388',
             'created_at': '2026-12-07 00:00:00', 'expires_at': '2099-12-31 23:59:59'})
write('sessions.json', sess)

# commendations: one for ST388, one NOT for ST388
comm = [
  {'id': 99001, 'date': '2026-12-07', 'customer_no': '1942', 'members': ['ST388','ST410'],
   'content': 'Flat C 客户的讚賞信：服務專業，解決蟑螂問題', 'amount_per_person': 200,
   'created_at': '2026-12-07 10:00:00', 'by': 1, 'by_name': 'Hui Sum Sum'},
  {'id': 99002, 'date': '2026-12-06', 'customer_no': '8888', 'members': ['ST410'],
   'content': 'OTHER-TECH-ONLY-SECRET', 'amount_per_person': 500,
   'created_at': '2026-12-06 10:00:00', 'by': 1, 'by_name': 'Hui Sum Sum'},
]
write('commendation_rewards.json', comm)

env = dict(os.environ); env.update({'UPSTASH_REDIS_REST_URL':'', 'UPSTASH_REDIS_REST_TOKEN':'', 'PORT':str(PORT)})
srv = subprocess.Popen(['node', os.path.join(ROOT, 'server.js')], cwd=ROOT, env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for i in range(40):
        time.sleep(0.3)
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health', timeout=2).read(); break
        except Exception:
            if i == 39: raise RuntimeError('server not ready')
    ok('local server ready')

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        ctx = browser.new_context()
        ctx.add_cookies([{'name':'session_id','value':SID,'url':f'http://127.0.0.1:{PORT}'}])
        page = ctx.new_page()
        page.goto(f'http://127.0.0.1:{PORT}/index.html', wait_until='domcontentloaded')
        # login state: set currentEmp via check endpoint if needed
        page.evaluate("showScreen('myRecordsScreen'); document.getElementById('myRecordsScreen').style.display='block'")
        page.wait_for_selector('#myTabPraise', state='attached', timeout=10000)
        ok('praise tab rendered')

        assert_(page.locator('#myTabPraise').inner_text().strip() == '讚賞信', 'praise tab label')
        assert_(page.locator('#myPraisePane').count() == 1, 'praise pane exists')

        # click praise tab
        page.evaluate("switchMyTab('praise')")
        page.wait_for_timeout(300)
        assert_(page.evaluate("document.getElementById('myPraisePane').style.display !== 'none'"), 'praise pane visible after click')
        assert_('btn-primary' in (page.locator('#myTabPraise').get_attribute('class') or ''), 'praise tab active style')
        page.wait_for_function("document.getElementById('myPraisePane').innerText.indexOf('載入中') === -1", timeout=10000)

        body = page.locator('#myPraisePane').inner_text()
        assert_('1942' in body, 'customer 1942 shown')
        assert_('Flat C' in body, 'commendation content shown')
        assert_('200.00' in body, 'amount 200 shown')
        assert_('OTHER-TECH-ONLY-SECRET' not in body, 'other tech commendation NOT leaked')

        # API direct check
        api = page.evaluate("fetch(API + '/api/commendations/me', {credentials:'include'}).then(r=>r.json())")
        assert_(api.get('success') and len(api.get('rows',[])) == 1, 'API returns exactly 1 row for ST388')
        assert_(api['rows'][0]['customer_no'] == '1942', 'API row customer 1942')
        assert_(api.get('total') == 200, 'API total 200')

        browser.close()
    print('=== ALL FRONT PRAISE TESTS PASSED ===')
finally:
    write('sessions.json', sess_before)
    write('commendation_rewards.json', comm_before)
    for f in ['sessions.front-bak.json','commendation_rewards.front-bak.json']:
        try: os.remove(p(f))
        except Exception: pass
    srv.terminate()
    try: srv.wait(timeout=5)
    except Exception: srv.kill()
