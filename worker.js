const { chromium } = require('playwright');

const SUPABASE_URL = 'https://yfrypxmighxwmwgudtes.supabase.co';
const SUPABASE_KEY = (process.env.SUPABASE_KEY || 'sb_publishable_jDN-Yg7WjkmRCAT01mGWyQ_TdqhK1vL').trim();
const GEMINI_KEYS = (process.env.GEMINI_API_KEYS || '').split(',').map(k => k.trim()).filter(Boolean);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '3', 10);

let keyIndex = 0;
function getNextGeminiKey() {
  if (GEMINI_KEYS.length === 0) throw new Error('ምንም GEMINI_API_KEYS አልገባም!');
  const key = GEMINI_KEYS[keyIndex % GEMINI_KEYS.length];
  keyIndex++;
  return key;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function safeGoto(page, url, retries = 3) {
  for (let i = 1; i <= retries; i++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
      return;
    } catch (err) {
      if (i === retries) throw err;
      await sleep(8000);
    }
  }
}

async function getPendingStudents(limit) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/students?status=eq.pending&select=*&limit=${limit}`,
    {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json'
      }
    }
  );
  if (!res.ok) throw new Error(`Supabase Fetch Error (${res.status})`);
  return await res.json();
}

async function updateStudent(id, updates) {
  await fetch(`${SUPABASE_URL}/rest/v1/students?id=eq.${id}`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify(updates)
  }).catch(() => {});
}

async function askGroqFallback(promptText) {
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) return null;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${groqKey}` },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: promptText }],
        temperature: 0.1
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rawText = data?.choices?.[0]?.message?.content || '';
    const match = rawText.match(/\[.*\]/s);
    return match ? JSON.parse(match[0]) : null;
  } catch {
    return null;
  }
}

async function askGemini(promptText, useProModel = false) {
  const models = useProModel
    ? ['gemini-3.5-flash', 'gemini-3.5-flash-lite']
    : ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  let lastErr = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const apiKey = getNextGeminiKey();
    const model = models[(attempt - 1) % models.length];
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
          })
        }
      );
      const data = await res.json();
      if (data.error) throw new Error(data.error.message);
      const rawText = data.candidates[0].content.parts[0].text;
      const match = rawText.match(/\[.*\]/s);
      if (!match) throw new Error('Incomplete JSON');
      return JSON.parse(match[0]);
    } catch (err) {
      lastErr = err;
      if (attempt === 3 || attempt === 6) {
        const groqAns = await askGroqFallback(promptText);
        if (groqAns) return groqAns;
      }
      await sleep(2000);
    }
  }
  throw lastErr;
}

async function processStudent(browser, student) {
  const context = await browser.newContext();
  await context.route('**/*.{png,jpg,jpeg,gif,svg,webp,woff,woff2,mp4,mp3}', route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(90000);

  try {
    await updateStudent(student.id, { status: 'running', log_message: 'ወደ Digital Amhara በመግባት ላይ...' });
    await safeGoto(page, 'https://digitalamhara.et/dl/login/index.php');
    await page.fill('#username', student.username);
    await page.fill('#password', student.password);
    await page.click('#loginbtn');
    await page.waitForLoadState('domcontentloaded');

    if (page.url().includes('login/index.php')) {
      throw new Error('Username ወይም Password ተሳስቷል!');
    }

    const courseIds = String(student.course_id || 'all').toLowerCase() === 'all'
      ? ['2', '3', '4']
      : [String(student.course_id)];

    const failedCourses = [];

    for (const cid of courseIds) {
      const courseLabel = cid === '2' ? 'Course 1' : cid === '3' ? 'Course 2' : 'Course 3';
      const visited = new Set();
      let certUnlocked = false;

      await updateStudent(student.id, { log_message: `▶️ ${courseLabel} በየክፍሉ (Sections) በመፈተሽ ላይ...` });

      // 1. ሁሉንም ሴክሽኖች (section=0 እስከ 30) በመክፈት ሁሉንም ትምህርቶችና ፈተናዎች መሰብሰብና መስራት
      for (let sec = 0; sec <= 30; sec++) {
        const secUrl = `https://digitalamhara.et/dl/course/view.php?id=${cid}&section=${sec}`;
        await safeGoto(page, secUrl);
        await sleep(500);

        // ሰርተፍኬቱ ክፍት መሆኑን ማረጋገጥ
        const isCertOpen = await page.evaluate(() => {
          const certAct = Array.from(document.querySelectorAll('li.activity')).find(a => a.innerHTML.includes('customcert'));
          if (!certAct) return false;
          const locked = certAct.querySelector('.availabilityinfo, .isrestricted') || certAct.innerText.toLowerCase().includes('not available unless');
          return !locked;
        }).catch(() => false);

        if (isCertOpen) {
          certUnlocked = true;
          await updateStudent(student.id, { log_message: `✅ ${courseLabel} ሰርተፍኬት ተከፍቷል!` });
          break;
        }

        // በዚህ section ውስጥ ያሉትን "Mark as done" ቁልፎች መጫን
        await page.evaluate(() => {
          document.querySelectorAll("button[data-action='toggle-manual-completion']").forEach(b => {
            if (b.innerText.toLowerCase().includes('mark as done')) b.click();
          });
        }).catch(() => {});

        // በዚህ section ውስጥ ያሉትን ያልተጠናቀቁ ሊንኮች መሰብሰብ
        const targets = await page.evaluate((vArr) => {
          const vSet = new Set(vArr);
          const list = [];
          const links = document.querySelectorAll("a[href*='/mod/page/view.php'], a[href*='/mod/quiz/view.php'], a[href*='/mod/feedback/view.php'], a[href*='/mod/resource/view.php'], a[href*='/mod/url/view.php'], a[href*='/mod/lesson/view.php']");
          for (const a of links) {
            const cleanUrl = a.href.split('#')[0];
            if (cleanUrl.includes('customcert') || vSet.has(cleanUrl)) continue;
            const act = a.closest('li.activity');
            if (!act) continue;
            const txt = act.innerText.toLowerCase();
            const restricted = act.querySelector('.availabilityinfo, .isrestricted') !== null || txt.includes('not available unless');
            const done = act.querySelector('.badge-success, .btn-success') !== null;
            if (!restricted && !done) {
              list.push({ href: cleanUrl, title: (a.innerText || 'Lesson').trim().split('\n')[0] });
            }
          }
          return list;
        }, Array.from(visited)).catch(() => []);

        for (const t of targets) {
          visited.add(t.href);
          await updateStudent(student.id, { log_message: `${courseLabel} (S${sec}) - ${t.title.slice(0, 30)}` });
          await safeGoto(page, t.href);
          await sleep(500);

          // Feedback
          if (t.href.includes('/mod/feedback/')) {
            const ansLink = await page.$("a[href*='complete.php']").catch(() => null);
            if (ansLink) {
              await ansLink.click().catch(() => {});
              await page.waitForLoadState('domcontentloaded').catch(() => {});
              await page.evaluate(() => {
                document.querySelectorAll("input[type='radio']").forEach((r, i) => { if (i % 5 === 0) r.click(); });
                document.querySelectorAll('select').forEach(s => { if (s.options.length > 1) s.selectedIndex = 1; });
                document.querySelectorAll('textarea, input[type="text"]').forEach(x => { if (!x.value) x.value = 'Good course'; });
              }).catch(() => {});
              const sub = await page.$("input[type='submit'][name='savevalues'], button[type='submit']").catch(() => null);
              if (sub) { await sub.click().catch(() => {}); await page.waitForLoadState('domcontentloaded').catch(() => {}); }
            }
            continue;
          }

          // ተራ ትምህርት
          if (!t.href.includes('/mod/quiz/')) {
            await page.evaluate(() => {
              const btn = document.querySelector("button[data-action='toggle-manual-completion']");
              if (btn && btn.innerText.toLowerCase().includes('mark as done')) btn.click();
            }).catch(() => {});
            await sleep(400);
            continue;
          }

          // ፈተና (Quiz)
          const started = await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll("button, input[type='submit']")).find(el => {
              const s = (el.innerText || el.value || '').toLowerCase();
              return s.includes('attempt quiz') || s.includes('continue your attempt') || s.includes('re-attempt quiz');
            });
            if (btn) { btn.click(); return true; }
            return false;
          }).catch(() => false);

          if (!started) continue;
          await sleep(1000);
          await page.evaluate(() => {
            const m = Array.from(document.querySelectorAll("button, input[type='submit']")).find(el =>
              (el.innerText || el.value || '').toLowerCase().includes('start attempt')
            );
            if (m) m.click();
          }).catch(() => {});
          await page.waitForLoadState('domcontentloaded').catch(() => {});
          await sleep(700);

          while (page.url().includes('/mod/quiz/attempt.php')) {
            const formText = await page.innerText('#responseform').catch(() => '');
            if (!formText) break;
            const prompt = 'You are an expert Digital Literacy instructor. Return ONLY a JSON array of strings containing the exact answer option text (without "a." or "b."), in order:\n' + formText;
            const answers = await askGemini(prompt, t.title.toLowerCase().includes('final'));
            await page.evaluate((ansList) => {
              const clean = (s) => String(s).replace(/^[a-z]\.\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
              document.querySelectorAll('.que').forEach((q, idx) => {
                const ans = ansList[idx];
                if (!ans) return;
                const ts = Array.isArray(ans) ? ans.map(clean) : [clean(ans)];
                q.querySelectorAll('.answer .r0, .answer .r1, .answer > div').forEach(row => {
                  const rt = clean(row.innerText);
                  if (rt && ts.some(x => rt === x || rt.includes(x) || x.includes(rt))) {
                    const inp = row.querySelector("input[type='radio'], input[type='checkbox']");
                    if (inp && !inp.checked) inp.click();
                  }
                });
              });
            }, answers).catch(() => {});
            await sleep(400);
            await Promise.all([
              page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
              page.click("input[name='next'], button[name='next']").catch(() => {})
            ]);
            await sleep(400);
          }

          if (page.url().includes('/mod/quiz/summary.php')) {
            await page.evaluate(() => {
              const b = Array.from(document.querySelectorAll('button')).find(x => x.innerText.trim().includes('Submit all and finish'));
              if (b) b.click();
            }).catch(() => {});
            await sleep(800);
            await Promise.all([
              page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
              page.evaluate(() => {
                const ms = Array.from(document.querySelectorAll('.modal button, [role="dialog"] button')).filter(x => x.innerText.trim().includes('Submit all and finish'));
                if (ms.length > 0) ms[ms.length - 1].click();
              }).catch(() => {})
            ]);
          }
        }
      }

      if (!certUnlocked) {
        failedCourses.push(`${courseLabel}: ተፈትሿል (${visited.size} ትምህርቶች ተሰርተዋል)`);
      }
    }

    if (failedCourses.length === 0) {
      await updateStudent(student.id, { status: 'completed', progress: '100%', log_message: '🎉 ተጠናቋል! ሰርተፍኬቶች ተከፍተዋል።' });
    } else {
      await updateStudent(student.id, { status: 'failed', log_message: `⚠️ ${failedCourses.join(' | ')}` });
    }
  } catch (err) {
    await updateStudent(student.id, { status: 'failed', log_message: `ስህተት: ${err.message}` });
  } finally {
    await context.close();
  }
}

async function main() {
  console.log('🚀 Cloud Automation Worker ተጀምሯል...');
  const browser = await chromium.launch({ headless: true });
  while (true) {
    try {
      const pendingStudents = await getPendingStudents(CONCURRENCY);
      if (!pendingStudents || pendingStudents.length === 0) {
        await sleep(10000);
        continue;
      }
      await Promise.all(pendingStudents.map(st => processStudent(browser, st)));
    } catch (err) {
      console.error('Loop Error:', err.message);
      await sleep(5000);
    }
  }
}

main();
