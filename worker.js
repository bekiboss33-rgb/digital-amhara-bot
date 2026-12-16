const { chromium } = require('playwright');

const SUPABASE_URL = 'https://yfrypxmighxwmwgudtes.supabase.co';
const SUPABASE_KEY = (process.env.SUPABASE_KEY || 'sb_publishable_jDN-Yg7WjkmRCAT01mGWyQ_TdqhK1vL').trim();
const GEMINI_KEYS = (process.env.GEMINI_API_KEYS || '').split(',').map(k => k.trim()).filter(Boolean);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '8', 10);

let keyIndex = 0;
function getNextGeminiKey() {
  if (GEMINI_KEYS.length === 0) throw new Error('ምንም GEMINI_API_KEYS አልገባም!');
  const key = GEMINI_KEYS[keyIndex % GEMINI_KEYS.length];
  keyIndex++;
  return key;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`Supabase Fetch Error (${res.status}): ${errTxt}`);
  }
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

async function askGemini(promptText, useProModel = false) {
  const model = useProModel ? 'gemini-2.5-flash' : 'gemini-2.5-flash-lite';
  for (let attempt = 1; attempt <= 10; attempt++) {
    const apiKey = getNextGeminiKey();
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
      if (attempt < 10) {
        await sleep(3000);
        continue;
      }
      throw err;
    }
  }
}

async function processStudent(browser, student) {
  const context = await browser.newContext();
  await context.route('**/*.{png,jpg,jpeg,gif,svg,webp,woff,woff2,mp4,mp3}', route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(45000);

  const visited = new Set();
  const quizAttempts = {};

  try {
    await updateStudent(student.id, { status: 'running', log_message: 'ወደ Digital Amhara በመግባት ላይ...' });

    await page.goto('https://digitalamhara.et/dl/login/index.php', { waitUntil: 'domcontentloaded' });
    await page.fill('#username', student.username);
    await page.fill('#password', student.password);
    await page.click('#loginbtn');
    await page.waitForLoadState('domcontentloaded');

    if (page.url().includes('login/index.php')) {
      throw new Error('Username ወይም Password ተሳስቷል!');
    }

    const courseUrl = `https://digitalamhara.et/dl/course/view.php?id=${student.course_id || '2'}`;
    await updateStudent(student.id, { log_message: 'ኮርሱ ተከፍቷል፣ ስራ ተጀምሯል...' });

    let loops = 0;
    while (loops < 250) {
      loops++;
      await page.goto(courseUrl, { waitUntil: 'domcontentloaded' });

      const bodyText = await page.innerText('body');
      if (/500 Internal Server Error|502 Bad Gateway/i.test(bodyText)) {
        await updateStudent(student.id, { log_message: 'ሰርቨር ተጨናንቋል (500/502) — በመጠበቅ ላይ...' });
        await sleep(8000);
        continue;
      }

      // ሰርተፍኬቱ ክፍት መሆኑን እና የተቆለፈበትን ምክንያት ማረጋገጥ
      const certCheck = await page.evaluate(() => {
        const certAct = Array.from(document.querySelectorAll('li.activity')).find(a => a.innerHTML.includes('customcert'));
        if (!certAct) return { status: 'missing', reason: '' };
        const info = certAct.querySelector('.availabilityinfo, .isrestricted');
        const locked = info || certAct.innerText.toLowerCase().includes('not available unless');
        return {
          status: locked ? 'locked' : 'unlocked',
          reason: info ? info.innerText.replace(/\s+/g, ' ').trim() : ''
        };
      });

      if (certCheck.status === 'unlocked') {
        await updateStudent(student.id, {
          status: 'completed',
          progress: '100%',
          log_message: '🎉 ተጠናቋል! ሰርተፍኬቱ ተከፍቷል።'
        });
        return;
      }

      // "Mark as done" ቁልፎችን መጫን
      await page.evaluate(async () => {
        const btns = document.querySelectorAll("button[data-action='toggle-manual-completion']");
        for (const b of btns) {
          if (b.innerText.toLowerCase().includes('mark as done')) b.click();
        }
      });
      await sleep(500);

      // ቀጣዩን ያልተጠናቀቀ ትምህርት ወይም ፈተና መፈለግ
      let nextTarget = await page.evaluate((visitedArr) => {
        const vSet = new Set(visitedArr);
        const acts = document.querySelectorAll('li.activity:not(.dimmed)');
        for (const act of acts) {
          const txt = act.innerText.toLowerCase();
          const restricted = act.querySelector('.availabilityinfo, .isrestricted') || txt.includes('not available unless');
          const failedBadge = act.querySelector('.badge-danger, .text-danger') !== null || txt.includes('failed');
          const done = !failedBadge && ((txt.includes('done') && !txt.includes('mark as done')) || act.querySelector('.badge-success, .btn-success'));
          const link = act.querySelector("a.aalink, a[href*='/mod/']");
          if (link && !done && !restricted && !link.href.includes('customcert')) {
            const cleanUrl = link.href.split('#')[0];
            if (!vSet.has(cleanUrl) || cleanUrl.includes('/mod/quiz/') || cleanUrl.includes('/mod/feedback/')) {
              return { href: cleanUrl, title: act.innerText.split('\n')[0].trim(), forceRetake: false };
            }
          }
        }
        return null;
      }, Array.from(visited));

      // ሁሉም Done ብለው ሰርተፍኬቱ በፈተና ነጥብ ምክንያት ከቆለፈ፣ ያንን ፈተና ድጋሚ እንዲወስድ መምረጥ!
      if (!nextTarget && certCheck.reason.toLowerCase().includes('score in')) {
        const targetQuizName = certCheck.reason.split(/score in/i)[1]?.trim().toLowerCase() || 'final assessment';
        nextTarget = await page.evaluate((qName) => {
          const acts = document.querySelectorAll('li.activity:not(.dimmed)');
          for (const act of acts) {
            const link = act.querySelector("a.aalink[href*='/mod/quiz/'], a[href*='/mod/quiz/']");
            if (link && act.innerText.toLowerCase().includes(qName)) {
              return { href: link.href.split('#')[0], title: act.innerText.split('\n')[0].trim(), forceRetake: true };
            }
          }
          // ካልተገኘ የመጨረሻውን Quiz መውሰድ
          const quizzes = Array.from(document.querySelectorAll("li.activity:not(.dimmed) a[href*='/mod/quiz/']"));
          if (quizzes.length > 0) {
            const last = quizzes[quizzes.length - 1];
            return { href: last.href.split('#')[0], title: last.innerText.trim(), forceRetake: true };
          }
          return null;
        }, targetQuizName);
      }

      if (!nextTarget) {
        await updateStudent(student.id, {
          status: 'failed',
          log_message: `⚠️ ሰርተፍኬት ቆልፏል: ${certCheck.reason.slice(0, 140) || 'ምክንያቱ አልታወቀም'}`
        });
        return;
      }

      const attemptCount = (quizAttempts[nextTarget.href] || 0);
      if (nextTarget.forceRetake && attemptCount >= 5) {
        await updateStudent(student.id, {
          status: 'failed',
          log_message: `⚠️ ${nextTarget.title} 5 ጊዜ ተሞክሮ ማለፊያ ነጥብ አልሞላም (${certCheck.reason.slice(0, 80)})`
        });
        return;
      }

      await updateStudent(student.id, {
        log_message: nextTarget.forceRetake
          ? `🔄 ነጥብ ለማሻሻል ድጋሚ በመፈተን ላይ (${attemptCount + 1}/5): ${nextTarget.title.slice(0, 30)}`
          : `በመስራት ላይ: ${nextTarget.title.slice(0, 40)}`
      });
      await page.goto(nextTarget.href, { waitUntil: 'domcontentloaded' });

      // 1. Feedback / Survey ከሆነ መሙላት
      if (nextTarget.href.includes('/mod/feedback/')) {
        visited.add(nextTarget.href);
        const answerLink = await page.$("a[href*='complete.php']");
        if (answerLink) {
          await answerLink.click();
          await page.waitForLoadState('domcontentloaded');
          await page.evaluate(() => {
            document.querySelectorAll("input[type='radio']").forEach((r, i) => { if (i % 5 === 0) r.click(); });
            document.querySelectorAll('select').forEach(s => { if (s.options.length > 1) s.selectedIndex = 1; });
            document.querySelectorAll('textarea, input[type="text"]').forEach(t => { if (!t.value) t.value = 'Good course'; });
          });
          const submitFb = await page.$("input[type='submit'][name='savevalues'], button[type='submit']");
          if (submitFb) {
            await submitFb.click();
            await page.waitForLoadState('domcontentloaded').catch(() => {});
          }
        }
        continue;
      }

      // 2. ተራ ትምህርት ከሆነ (Quiz ያልሆነ)
      if (!nextTarget.href.includes('/mod/quiz/')) {
        visited.add(nextTarget.href);
        await page.evaluate(() => {
          const btn = document.querySelector("button[data-action='toggle-manual-completion']");
          if (btn && btn.innerText.toLowerCase().includes('mark as done')) btn.click();
        });
        await sleep(500);
        continue;
      }

      // 3. ፈተና ከሆነ (Quiz)
      quizAttempts[nextTarget.href] = attemptCount + 1;

      const quizState = await page.evaluate(() => {
        const txt = document.body.innerText.toLowerCase();
        const failed = document.querySelector('.gradedattempt .cell.c3, .quizattemptsummary .fail, .text-danger, .badge-danger') !== null || txt.includes('not passed') || txt.includes('fail');
        const passed = !failed && (txt.includes('passed') || document.querySelector('.badge-success, .btn-success') !== null);
        const finished = (txt.includes('finished') || txt.includes('re-attempt')) && !txt.includes('continue your attempt');
        return { failed, passed, finished };
      });

      if (!nextTarget.forceRetake && quizState.finished && quizState.passed) {
        visited.add(nextTarget.href);
        continue;
      }

      const started = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button, input[type='submit']")).find(el => {
          const t = (el.innerText || el.value || '').toLowerCase();
          return t.includes('attempt quiz') || t.includes('continue your attempt') || t.includes('re-attempt quiz');
        });
        if (btn) { btn.click(); return true; }
        return false;
      });

      if (!started) {
        visited.add(nextTarget.href);
        continue;
      }

      await sleep(1000);
      await page.evaluate(() => {
        const modalBtn = Array.from(document.querySelectorAll("button, input[type='submit']")).find(el =>
          (el.innerText || el.value || '').toLowerCase().includes('start attempt')
        );
        if (modalBtn) modalBtn.click();
      });
      await page.waitForLoadState('domcontentloaded');

      while (page.url().includes('/mod/quiz/attempt.php')) {
        const formText = await page.innerText('#responseform').catch(() => '');
        if (!formText) break;

        // Final Assessment ወይም forceRetake ከሆነ ይበልጥ ትክክለኛውን gemini-2.5-flash መጠቀም
        const prompt = 'You are an expert Digital Literacy instructor. Carefully analyze each Moodle question and select the 100% accurate answer(s). Return ONLY a JSON array of strings containing the exact answer option text (without "a." or "b."), in order:\n' + formText;
        const answers = await askGemini(prompt, nextTarget.forceRetake || nextTarget.title.toLowerCase().includes('final'));

        await page.evaluate((ansList) => {
          const clean = (s) => String(s).replace(/^[a-z]\.\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
          const questions = document.querySelectorAll('.que');
          questions.forEach((q, idx) => {
            const ans = ansList[idx];
            if (!ans) return;
            const targets = Array.isArray(ans) ? ans.map(clean) : [clean(ans)];
            const rows = q.querySelectorAll('.answer .r0, .answer .r1, .answer > div');
            rows.forEach(row => {
              const rowTxt = clean(row.innerText);
              if (rowTxt && targets.some(t => rowTxt === t || rowTxt.includes(t) || t.includes(rowTxt))) {
                const input = row.querySelector("input[type='radio'], input[type='checkbox']");
                if (input && !input.checked) input.click();
              }
            });
          });
        }, answers);

        await sleep(400);
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
          page.click("input[name='next'], button[name='next']")
        ]);
      }

      if (page.url().includes('/mod/quiz/summary.php')) {
        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim().includes('Submit all and finish'));
          if (btn) btn.click();
        });
        await sleep(800);
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
          page.evaluate(() => {
            const modals = Array.from(document.querySelectorAll('.modal button, [role="dialog"] button')).filter(b => b.innerText.trim().includes('Submit all and finish'));
            if (modals.length > 0) modals[modals.length - 1].click();
          })
        ]);
      }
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
        console.log('በመጠባበቅ ላይ ያለ ተማሪ የለም። በ10 ሰከንድ ውስጥ ድጋሚ ይፈተሻል...');
        await sleep(10000);
        continue;
      }

      console.log(`${pendingStudents.length} ተማሪዎችን በአንድ ጊዜ በመስራት ላይ...`);
      await Promise.all(pendingStudents.map(st => processStudent(browser, st)));
    } catch (err) {
      console.error('Loop Error:', err.message);
      await sleep(5000);
    }
  }
}

main();
