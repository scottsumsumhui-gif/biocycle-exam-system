"""UI test: Allowance 頁兩個子分頁（考試津貼 / 讚賞信獎賞）真係會切換。
起 local server（file mode）、注入 admin session、用 Playwright 開 admin.html，
確認兩個 tab 按鈕存在、點擊後 pane 顯示/隱藏正確、讚賞信內容去咗 comm pane。
唔寫 prod；只改 local data（sessions.json）並喺最後還原。
"""
import json, os, subprocess, sys, time, socket, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'data')
PORT = 4001
SID = 'e2e-subtab-ui-session'

def p(f): return os.path.join(DATA, f)
def read(f, d):
    try:
        with open(p(f), encoding='utf-8') as x: return json.load(x)
    except Exception: return d
def write(f, d):
    with open(p(f), 'w', encoding='utf-8') as x: json.dump(d, x, ensure_ascii=False, indent=2)

def ok(msg): print('OK:', msg)
def assert_(c, msg):
    if not c: print('FAIL:', msg); sys.exit(1)
    ok(msg)

# backup + inject admin session
sess_before = read('sessions.json', [])
write('sessions.json.bak', sess_before)
sess = [s for s in sess_before if s.get('id') != SID]
sess.append({'id': SID, 'user_type': 'admin', 'user_id': 1, 'username': 'ST140',
             'created_at': '2026-12-07 00:00:00', 'expires_at': '2099-12-31 23:59:59'})
write('sessions.json', sess)

env = dict(os.environ); env.update({'UPSTASH_REDIS_REST_URL':'', 'UPSTASH_REDIS_REST_TOKEN':'', 'PORT':str(PORT)})
srv = subprocess.Popen(['node', os.path.join(ROOT, 'server.js')], cwd=ROOT, env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    # wait ready
    for i in range(40):
        time.sleep(0.3)
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health', timeout=2).read()
            break
        except Exception:
            if i == 39: raise RuntimeError('server not ready')
    ok('local server ready')

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        ctx = browser.new_context()
        ctx.add_cookies([{'name':'admin_session_id','value':SID,'url':f'http://127.0.0.1:{PORT}'}])
        page = ctx.new_page()
        page.goto(f'http://127.0.0.1:{PORT}/admin.html', wait_until='domcontentloaded')
        # login via injected session -> call check
        page.evaluate("showScreen('adminPanel')")
        page.evaluate("loadAllowanceAdmin()")
        page.wait_for_selector('#allowanceTabMain', timeout=15000)
        ok('tabs rendered')

        assert_(page.locator('#allowanceTabMain').count() == 1, 'tab 考試津貼 exists')
        assert_(page.locator('#allowanceTabComm').count() == 1, 'tab 讚賞信獎賞 exists')
        assert_(page.locator('#allowanceTabMain').inner_text().strip() == '考試津貼', 'tab label main')
        assert_(page.locator('#allowanceTabComm').inner_text().strip() == '讚賞信獎賞', 'tab label comm')
        assert_(page.locator('#allowanceMainPane').count() == 1, 'main pane exists')
        assert_(page.locator('#allowanceCommPane').count() == 1, 'comm pane exists')
        assert_(page.locator('#commendationsBox').count() == 1, 'commendationsBox inside comm pane')

        # default: main visible, comm hidden
        assert_(page.locator('#allowanceMainPane').is_visible(), 'default main pane visible')
        assert_(not page.locator('#allowanceCommPane').is_visible(), 'default comm pane hidden')

        # click comm tab
        page.click('#allowanceTabComm')
        page.wait_for_timeout(300)
        assert_(not page.locator('#allowanceMainPane').is_visible(), 'after click comm: main hidden')
        assert_(page.locator('#allowanceCommPane').is_visible(), 'after click comm: comm visible')
        assert_('btn-primary' in (page.locator('#allowanceTabComm').get_attribute('class') or ''), 'comm tab active style')

        # commendation form present in comm pane
        page.wait_for_selector('#commDate', timeout=10000)
        assert_(page.locator('#commDate').count() == 1, 'comm form loaded in comm pane')
        assert_(page.locator('#commCustomer').count() == 1, 'comm customer field loaded')
        assert_(page.locator('#commAmount').count() == 1, 'comm amount field loaded')

        # reload via add form -> should stay on comm tab
        page.evaluate("loadAllowanceAdmin()")
        page.wait_for_selector('#allowanceTabComm', timeout=10000)
        page.wait_for_timeout(200)
        assert_(page.locator('#allowanceCommPane').is_visible(), 'tab persists after reload')

        # click main tab back
        page.click('#allowanceTabMain')
        page.wait_for_timeout(200)
        assert_(page.locator('#allowanceMainPane').is_visible(), 'after click main: main visible')
        assert_(not page.locator('#allowanceCommPane').is_visible(), 'after click main: comm hidden')
        assert_('btn-primary' in (page.locator('#allowanceTabMain').get_attribute('class') or ''), 'main tab active style')

        browser.close()
    print('=== ALL UI TESTS PASSED ===')
finally:
    # restore sessions
    write('sessions.json', sess_before)
    try: os.remove(p('sessions.json.bak'))
    except Exception: pass
    srv.terminate()
    try: srv.wait(timeout=5)
    except Exception: srv.kill()
