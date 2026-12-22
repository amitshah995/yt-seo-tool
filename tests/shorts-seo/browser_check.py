"""Real browser check of portal.html against tests/shorts-seo/mock-server.js.
Run: node tests/shorts-seo/mock-server.js 8787 &  python3 tests/shorts-seo/browser_check.py
Needs: python playwright + google-chrome (CHROME env var to override the path)."""
import json, os, sys, urllib.request
from playwright.sync_api import sync_playwright

BASE = 'http://localhost:8787'
OUT = os.environ.get('SHOTS', '/tmp/shots'); os.makedirs(OUT, exist_ok=True)
fails = []
def check(name, cond, extra=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' :: ' + str(extra) if extra and not cond else ''))
    if not cond: fails.append(name)
def mock(path): return json.load(urllib.request.urlopen(BASE + path))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 1280, 'height': 1000}, timezone_id='Asia/Kolkata', locale='en-IN')
    ctx.add_init_script("localStorage.pw='test'; localStorage.colab_url='https://colab.research.google.com/drive/abc';")
    ctx.grant_permissions(['clipboard-read', 'clipboard-write'], origin=BASE)
    page = ctx.new_page()
    errors = []; page.on('pageerror', lambda e: errors.append(str(e))); page.on('console', lambda m: m.type == 'error' and errors.append(m.text))
    dialogs = []
    page.on('dialog', lambda d: (dialogs.append(d.message), d.accept()))

    mock('/__mock/worker?online=1')
    page.goto(BASE + '/portal.html'); page.wait_for_selector('.job'); page.wait_for_timeout(500)
    check('no JS errors on load', not errors, errors)
    check('worker badge online', 'Worker Online' in page.inner_text('#wk'), page.inner_text('#wk'))
    check('4 jobs rendered', page.locator('.job').count() == 4, page.locator('.job').count())
    check('queue/processing counts shown', '1 queue mein' in page.inner_text('#wkinfo') and '1 chal rahi' in page.inner_text('#wkinfo'), page.inner_text('#wkinfo'))
    check('colab link set', page.get_attribute('#colab', 'href') == 'https://colab.research.google.com/drive/abc')
    check('brands in select', page.locator('#brandSel option').count() == 2)
    check('channels grouped by brand', 'Asort' in page.inner_text('#chanList') and 'Dobara connect karo' in page.inner_text('#chanList'))
    check('queue rows', page.locator('.q').count() == 3)
    check('hostile error text shown as text, no XSS', page.evaluate('window.__xss') is None and '<img src=x' in page.inner_text('#jobs'))
    check('no stray "null"/"undefined" text in jobs', 'null' not in page.inner_text('#jobs') and 'undefined' not in page.inner_text('body'), page.inner_text('#jobs')[:200])
    page.screenshot(path=OUT + '/01_desktop_top.png')

    # open done job + planner
    page.get_by_text('Dekho aur post karo').click(); page.wait_for_selector('.short')
    check('5 shorts shown', page.locator('.short').count() == 5)
    check('hostile title is text', page.evaluate('window.__xss') is None and '<img src=x' in page.locator('.short .ti').first.inner_text())
    chips = page.locator('.plan-box .ch'); check('planner shows 3 connected channels', chips.count() == 3, chips.count())
    check('brand channels preselected', page.locator('.plan-box .ch.on').count() == 2, page.locator('.plan-box .ch.on').count())
    page.get_by_text('Auto-spread: plan banao').click(); page.wait_for_selector('.plan:not(.h)')
    rows = page.locator('.plan:not(.h)'); check('5 plan rows', rows.count() == 5, rows.count())
    first_when = rows.nth(0).locator('input[type=datetime-local]').input_value()
    check('first slot = tomorrow 09:00 local', first_when.endswith('T09:00'), first_when)
    page.screenshot(path=OUT + '/02_desktop_planner.png', full_page=True)
    # AI title button
    rows.nth(1).get_by_text('AI title').click(); page.wait_for_timeout(300)
    check('AI title applied', rows.nth(1).locator('input').first.input_value() == 'Naya angle: RERA ka sach', rows.nth(1).locator('input').first.input_value())
    # remove a row, enqueue
    rows.nth(4).get_by_text('×').click(); check('row removed', page.locator('.plan:not(.h)').count() == 4)
    page.get_by_text('Queue mein daalo (4)').click(); page.wait_for_timeout(500)
    st = mock('/__mock/state'); enq = [x for x in st['log'] if x.get('action') == 'enqueue']
    check('enqueue sent once', len(enq) == 1)
    if enq:
        it = enq[0]['items']; check('4 items with ISO UTC publish_at', len(it) == 4 and all(i['publish_at'].endswith('Z') for i in it), it)
        check('09:00 IST = 03:30Z', it[0]['publish_at'].endswith('T03:30:00.000Z'), it[0]['publish_at'])
        check('default privacy private', all(i['privacy'] == 'private' for i in it))
        check('job_id passed', enq[0]['job_id'] == 'j1')
    check('queue now has 7 rows', page.locator('.q').count() == 7, page.locator('.q').count())

    # turant upload -> no publish_at
    page.get_by_text('Dekho aur post karo').first.click() if False else None
    page.locator('.plan-box select').nth(2).select_option('1')   # Turant upload = Haan
    page.get_by_text('Auto-spread: plan banao').click(); page.wait_for_selector('.plan:not(.h)')
    check('turant rows have empty time', all(page.locator('.plan:not(.h) input[type=datetime-local]').nth(i).input_value() == '' for i in range(page.locator('.plan:not(.h)').count())))

    # new job form
    page.fill('#jsrc', '/ShortsTool/inbox/new.mp4'); page.fill('#jnum', '3'); page.click('#jgo'); page.wait_for_timeout(500)
    st = mock('/__mock/state'); newj = [j for j in st['jobs'] if j['source_path'].endswith('new.mp4')]
    check('job created with trimmed path + brand', len(newj) == 1 and newj[0]['source_path'] == 'ShortsTool/inbox/new.mp4' and newj[0]['brand'] == 'Asort', newj)
    page.fill('#jnum', '99'); page.fill('#jsrc', 'a.mp4'); page.click('#jgo'); page.wait_for_timeout(200)
    check('shorts count validated (1..50)', 'Shorts ki ginti' in page.inner_text('#toast'), page.inner_text('#toast'))

    # retry failed job, run poster, copy
    page.get_by_text('Dobara try').click(); page.wait_for_timeout(400)
    check('failed job retried -> queued', [j for j in mock('/__mock/state')['jobs'] if j['id'] == 'j4'][0]['status'] == 'queued')
    page.click('#qrun'); page.wait_for_timeout(400)
    check('poster run called', any(x.get('action') == 'run' for x in mock('/__mock/state')['log']))
    page.screenshot(path=OUT + '/03_desktop_bottom.png', full_page=True)

    # worker offline banner
    mock('/__mock/worker?online=0'); page.reload(); page.wait_for_selector('.job'); page.wait_for_timeout(600)
    check('worker offline badge + banner', 'Worker Offline' in page.inner_text('#wk') and 'Run all' in page.inner_text('#banner'), page.inner_text('#banner'))
    page.screenshot(path=OUT + '/04_offline.png')
    mock('/__mock/worker?online=1')

    # oauth return banner
    page.goto(BASE + '/portal.html?connected=drive'); page.wait_for_selector('.job')
    check('connected banner', 'Google Drive jud gaya' in page.inner_text('#banner'))
    check('query cleaned from URL', page.url.endswith('/portal.html'), page.url)

    # connect buttons build the URL (mock redirects back)
    page.select_option('#connBrand', 'b2'); page.click('#connYt'); page.wait_for_selector('.job')
    check('oauth redirect round trip shows youtube banner', 'YouTube channel jud gaya' in page.inner_text('#banner'))

    # 401 -> password cleared
    ctx2 = b.new_context(); ctx2.add_init_script("localStorage.pw='wrong';"); p2 = ctx2.new_page()
    p2.on('dialog', lambda d: d.dismiss()); p2.goto(BASE + '/portal.html'); p2.wait_for_timeout(1200)
    check('wrong password -> cleared + message', p2.evaluate("localStorage.pw") in ('', None) and 'Password galat' in p2.inner_text('#toast'), p2.inner_text('#toast'))

    # mobile
    m = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, device_scale_factor=2, timezone_id='Asia/Kolkata')
    m.add_init_script("localStorage.pw='test';"); pm = m.new_page(); pm.goto(BASE + '/portal.html'); pm.wait_for_selector('.job'); pm.wait_for_timeout(500)
    pm.screenshot(path=OUT + '/05_mobile_top.png')
    check('no horizontal scroll on mobile', pm.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), pm.evaluate('document.documentElement.scrollWidth'))
    pm.get_by_text('Dekho aur post karo').click(); pm.wait_for_selector('.short'); pm.get_by_text('Auto-spread: plan banao').click(); pm.wait_for_selector('.plan:not(.h)')
    pm.locator('.plan-box').screenshot(path=OUT + '/06_mobile_planner.png')
    check('no horizontal scroll with planner open', pm.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), pm.evaluate('document.documentElement.scrollWidth'))
    b.close()

print('\n%d failed' % len(fails) if fails else '\nALL PASSED'); sys.exit(1 if fails else 0)
