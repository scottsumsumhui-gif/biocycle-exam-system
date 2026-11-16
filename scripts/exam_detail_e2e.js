/**
 * E2E：交卷 → 管理員睇逐題作答詳情
 * 同進程起 server（沙盒進程之間唔通網），走真實 HTTP + 真實 cookie session。
 * 只寫本地 data/（file mode），跑完由呼叫者還原備份。
 */
process.env.PORT = '3997';

const http = require('http');
const fs = require('fs');
const ROOT = 'C:/Users/Sum/WorkBuddy/2026-06-28-22-52-03/exam-system';
require(ROOT + '/server.js');

const PORT = 3997;
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra ? '  → ' + extra : '')); }
}

function request(method, path, body, cookie) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (cookie) headers['Cookie'] = cookie;
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path, headers }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(d); } catch (e) {}
        const setCookie = res.headers['set-cookie'] || [];
        resolve({ status: res.statusCode, json, raw: d, setCookie });
      });
    });
    req.on('error', e => resolve({ status: 0, error: e.message }));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  await new Promise(r => setTimeout(r, 2000));

  // ---- 1. 員工登入 ----
  const login = await request('POST', '/api/auth/employee-login', { empNumber: 'TEST01', password: '0000' });
  ok('員工 TEST01 登入成功', login.json && login.json.success === true, login.raw.slice(0, 160));
  const empCookie = (login.setCookie || []).map(c => c.split(';')[0]).join('; ');
  ok('拿到員工 session cookie', /session_id=/.test(empCookie), empCookie);

  // ---- 2. 取題目 ----
  const qs = await request('GET', '/api/exam/questions/4', null, empCookie);
  const mc = (qs.json && qs.json.mc) || [];
  ok('取到 MC 題目（>=20）', mc.length >= 20, 'got ' + mc.length);

  // ---- 3. 交卷：一半題目故意亂答 ----
  const mcAnswers = {};
  mc.forEach((q, i) => { mcAnswers['mc_' + i] = (i % 4); });   // 循環 0,1,2,3
  const sub = await request('POST', '/api/exam/submit', { topicId: 4, mcAnswers, essayAnswers: {}, timeUsed: 480 }, empCookie);
  ok('交卷成功', sub.json && sub.json.success === true, sub.raw.slice(0, 240));
  const r0 = (sub.json && sub.json.result) || {};
  ok('交卷回應有 questionDetails', Array.isArray(r0.questionDetails) && r0.questionDetails.length >= 20, 'len ' + (r0.questionDetails || []).length);
  ok('mcCorrect 與 questionDetails 對錯一致',
    r0.questionDetails && r0.questionDetails.filter(d => d.isCorrect).length === r0.mcCorrect,
    `details=${(r0.questionDetails || []).filter(d => d.isCorrect).length} mcCorrect=${r0.mcCorrect}`);
  ok('有答錯題目（測試前提）', (r0.questionDetails || []).some(d => !d.isCorrect));

  // ---- 4. 管理員登入 ----
  let adminPw = null;
  for (const pw of ['61583398', '0000', 'admin']) {
    const r = await request('POST', '/api/auth/admin-login', { username: 'ST140', password: pw });
    if (r.json && r.json.success) { adminPw = pw; var adminCookie = (r.setCookie || []).map(c => c.split(';')[0]).join('; '); break; }
  }
  ok('管理員 ST140 登入成功', !!adminPw, '試過 61583398 / 0000 / admin 都失敗');

  if (adminPw) {
    // ---- 5. 找剛才那條成績 ----
    const now = new Date();
    const list = await request('GET', `/api/admin/results?year=${now.getFullYear()}&month=${now.getMonth() + 1}`, null, adminCookie);
    const rows = (list.json && list.json.results) || [];
    const mine = rows.filter(r => r.emp_number === 'TEST01').sort((a, b) => b.id - a.id)[0];
    ok('成績列表搵到 TEST01 新記錄', !!mine, 'rows ' + rows.length);

    if (mine) {
      // ---- 6. 逐題詳情 ----
      const det = await request('GET', `/api/admin/results/${mine.id}/details`, null, adminCookie);
      ok('詳情 API 200 / success', det.status === 200 && det.json && det.json.success === true, det.raw.slice(0, 200));
      const d = (det.json && det.json.details) || null;
      ok('詳情有逐題資料', Array.isArray(d) && d.length >= 20, 'len ' + (d ? d.length : null));
      if (Array.isArray(d)) {
        ok('逐題數目 == 交卷時題數', d.length === r0.questionDetails.length, `${d.length} vs ${r0.questionDetails.length}`);
        const mismatch = d.filter((x, i) => {
          const y = r0.questionDetails[i];
          return x.questionNumber !== y.questionNumber || x.isCorrect !== y.isCorrect ||
            Number(x.correctAnswer) !== Number(y.correctAnswer) ||
            String(x.userAnswer) !== String(y.userAnswer);
        });
        ok('逐題內容同交卷回應 100% 一致', mismatch.length === 0, 'mismatch ' + mismatch.length);
        ok('每題都有題目文字同選項', d.every(x => x.questionText && Array.isArray(x.options) && x.options.length >= 2));
        ok('有記錄考生實際揀咗邊個', d.every(x => x.userAnswer !== null && x.userAnswer !== undefined));
        ok('meta 分數與成績表一致',
          Number(det.json.meta.mc_correct) === Number(mine.mc_correct) && Number(det.json.meta.mc_total) === Number(mine.mc_total),
          `${det.json.meta.mc_correct}/${det.json.meta.mc_total} vs ${mine.mc_correct}/${mine.mc_total}`);
        ok('meta 有合格線 max_wrong', typeof det.json.meta.max_wrong === 'number');
      }

      // ---- 7. 權限：員工 cookie 唔可以讀詳情 ----
      const forbidden = await request('GET', `/api/admin/results/${mine.id}/details`, null, empCookie);
      ok('員工 cookie 讀詳情會被拒', forbidden.status === 401 || forbidden.status === 403, 'status ' + forbidden.status);

      // ---- 8. 舊記錄 fallback ----
      const all = await request('GET', '/api/admin/results', null, adminCookie);
      const oldList = ((all.json && all.json.results) || []).filter(r => r.id !== mine.id);
      ok('有舊記錄可以做 fallback 測試', oldList.length > 0, 'rows ' + oldList.length);
      if (oldList.length) {
        const old = await request('GET', `/api/admin/results/${oldList[0].id}/details`, null, adminCookie);
        ok('舊記錄 API 照返 success', old.json && old.json.success === true, old.raw.slice(0, 160));
        ok('舊記錄 details = null（會顯示提示）', old.json && old.json.details === null, 'details=' + JSON.stringify(old.json && old.json.details).slice(0, 60));
        ok('舊記錄 meta 仍然有分數', old.json && old.json.meta && typeof old.json.meta.mc_score === 'number');
      }

      // ---- 9. 不存在的 id ----
      const ghost = await request('GET', '/api/admin/results/999999/details', null, adminCookie);
      ok('不存在 id 返 success:false', ghost.json && ghost.json.success === false);

      console.log('\nNEW_RESULT_ID=' + mine.id);

      // ---- 9b. 刪除成績要一併刪走逐題詳情 ----
      const detailPath = ROOT + '/data/exam_detail_' + mine.id + '.json';
      ok('交卷後有獨立 exam_detail_<id>.json', fs.existsSync(detailPath), detailPath);
      if (fs.existsSync(detailPath)) {
        const savedJson = JSON.parse(fs.readFileSync(detailPath, 'utf8'));
        ok('detail 檔有 result_id / details',
          savedJson.result_id === mine.id && Array.isArray(savedJson.details) && savedJson.details.length >= 20,
          'result_id=' + savedJson.result_id + ' len=' + (savedJson.details || []).length);
      }
      const del = await request('DELETE', `/api/admin/results/${mine.id}`, null, adminCookie);
      ok('刪除成績成功', del.json && del.json.success === true, del.raw.slice(0, 180));
      ok('刪除成績同時清走 exam_detail 檔', fs.existsSync(detailPath) === false, 'still exists');
    }
  }

  // ---- 10. 清理確認：冇殘留 detail 檔 ----
  const left = fs.readdirSync(ROOT + '/data').filter(f => /^exam_detail_\d+\.json$/.test(f));
  ok('跑完冇殘留 exam_detail 檔', left.length === 0, left.join(','));

  console.log(`\n===== ${pass} passed, ${fail} failed =====`);
  process.exit(fail ? 1 : 0);
})();
