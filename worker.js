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

// ሰርቨር ሲዘገይ ወዲያውኑ FAILED ከማለት እስከ 3 ጊዜ ራሱ እንዲደግም (Auto-Retry)
async function safeGoto(page, url, retries = 3) {
  for (let i = 1; i <= retries; i++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
      return;
    } catch (err) {
      if (i === retries) throw err;
      await sleep(10000); // ሰርቨሩ እስኪቀል 10 ሰከንድ ይጠብቃል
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

async function askGroqFallback(promptText) {
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) return null;

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${groqKey}`
      },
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
    if (!match) return null;
    return JSON.parse(match[0]);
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
      if (attempt < 6) {
        await sleep(2000);
        continue;
      }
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

    // 3ቱንም ኮርስ ('all') ወይም የተመረጠውን አንድ ኮርስ መስራት
    const courseIds = String(student.course_id || 'all').toLowerCase() === 'all'
      ? ['2', '3', '4']
      : [String(student.course_id)];

    const failedCourses = [];

    for (const cid of courseIds) {
      const courseUrl = `https://digitalamhara.et/dl/course/view.php?id=${cid}`;
      const courseLabel = cid === '2' ? 'Course 1' : cid === '3' ? 'Course 2' : 'Course 3';
      const visited = new Set();
      const quizAttempts = {};
      let courseDone = false;

      await updateStudent(student.id, { log_message: `▶️ ${courseLabel} ተከፍቷል፣ ስራ ተጀምሯል...` });

      let loops = 0;
      while (loops < 250) {
        loops++;
        await safeGoto(page, courseUrl);
       // የጎን ሜኑው (Course Index) ዝግ ከሆነ እንዲከፈት ማድረግ
        await page.evaluate(() => {
          const drawerBtn = document.querySelector("[data-toggler='drawers'][data-action='toggle']");
          if (drawerBtn && drawerBtn.getAttribute('aria-expanded') === 'false') drawerBtn.click();
        }).catch(() => {});
        await sleep(1500);

        const bodyText = await page.innerText('body').catch(() => '');
        if (/500 Internal Server Error|502 Bad Gateway/i.test(bodyText)) {
          await updateStudent(student.id, { log_message: `${courseLabel}: ሰርቨር ተጨናንቋል (500/502) — በመጠበቅ ላይ...` });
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
        }).catch(() => ({ status: 'locked', reason: '' }));

        if (certCheck.status === 'unlocked') {
          await updateStudent(student.id, { log_message: `✅ ${courseLabel} ተጠናቋል! ወደ ቀጣዩ በመሄድ ላይ...` });
          courseDone = true;
          break;
        }

        // "Mark as done" ቁልፎችን መጫን
        await page.evaluate(async () => {
          const btns = document.querySelectorAll("button[data-action='toggle-manual-completion']");
          for (const b of btns) {
            if (b.innerText.toLowerCase().includes('mark as done')) b.click();
          }
        }).catch(() => {});
        await sleep(800);

        // ቀጣዩን ያልተጠናቀቀና ያልተቆለፈ ትምህርት ወይም ፈተና በቅደም ተከተል መፈለግ
let nextTarget = await page.evaluate((visitedArr) => {
          const vSet = new Set(visitedArr);
          // በዋናው ገጽም ሆነ በCourse Index (ጎን ሜኑ) ውስጥ ያሉትን ሁሉንም /mod/ ሊንኮች መሰብሰብ
          const links = Array.from(document.querySelectorAll("a[href*='/mod/page/view.php'], a[href*='/mod/quiz/view.php'], a[href*='/mod/feedback/view.php'], a[href*='/mod/resource/view.php'], a[href*='/mod/url/view.php'], a[href*='/mod/lesson/view.php']"));
          for (const link of links) {
            const cleanUrl = link.href.split('#')[0];
            if (cleanUrl.includes('customcert') || vSet.has(cleanUrl)) continue;

            const container = link.closest('li.activity, .courseindex-item') || link.parentElement;
            const txt = (container ? container.innerText : link.innerText).toLowerCase();
            const restricted = (container && container.querySelector('.fa-lock, .icon-lock, .availabilityinfo, .isrestricted')) !== null || txt.includes('not available unless');
            const done = container && container.querySelector('.badge-success, .btn-success, .completion_complete, .text-success') !== null;

            if (!done && !restricted) {
              return { href: cleanUrl, title: (link.innerText || 'Lesson').trim().split('\n')[0], forceRetake: false };
            }
          }
          return null;
        }, Array.from(visited)).catch(() => null);
        // ያልተጠናቀቁ ትምህርቶች እያሉ ወደተቆለፈ Final Assessment (id=2093) እንዳይዘል ተደርጓል
       let debugInfo = await page.evaluate(() => {
          const acts = document.querySelectorAll('li.activity');
          let doneCount = 0, lockedCount = 0, noLinkCount = 0;
          for (const act of acts) {
            const txt = act.innerText.toLowerCase();
            const link = act.querySelector("a.aalink, a[href*='/mod/']");
            if (!link || link.href.includes('customcert')) { noLinkCount++; continue; }
            const restricted = act.querySelector('.availabilityinfo, .isrestricted') !== null || txt.includes('not available unless');
            const done = act.querySelector('.badge-success, .btn-success, [data-region="completion-info"] .badge-success') !== null;
            if (restricted) lockedCount++;
            if (done) doneCount++;
          }
          return `Total:${acts.length} | Locked:${lockedCount} | Done:${doneCount} | NoLink:${noLinkCount}`;
        }).catch(() => 'debug_err');

        if (!nextTarget) {
          failedCourses.push(`${courseLabel}: ${debugInfo} | ${certCheck.reason.slice(0, 40)}`);
          break;
        }

        const attemptCount = (quizAttempts[nextTarget.href] || 0);
        if (nextTarget.forceRetake && attemptCount >= 1) {
          failedCourses.push(`${courseLabel}: ${nextTarget.title} 1 ጊዜ ተሞክሮ አልሞላም`);
          break;
        }

        await updateStudent(student.id, {
          log_message: nextTarget.forceRetake
            ? `${courseLabel} 🔄 ነጥብ ለማሻሻል (${attemptCount + 1}/1): ${nextTarget.title.slice(0, 25)}`
            : `${courseLabel} - በመስራት ላይ: ${nextTarget.title.slice(0, 30)}`
        });
        await safeGoto(page, nextTarget.href);
        await sleep(600);

        // 1. Feedback / Survey
        if (nextTarget.href.includes('/mod/feedback/')) {
          visited.add(nextTarget.href);
          const answerLink = await page.$("a[href*='complete.php']").catch(() => null);
          if (answerLink) {
            await answerLink.click().catch(() => {});
            await page.waitForLoadState('domcontentloaded').catch(() => {});
            await page.evaluate(() => {
              document.querySelectorAll("input[type='radio']").forEach((r, i) => { if (i % 5 === 0) r.click(); });
              document.querySelectorAll('select').forEach(s => { if (s.options.length > 1) s.selectedIndex = 1; });
              document.querySelectorAll('textarea, input[type="text"]').forEach(t => { if (!t.value) t.value = 'Good course'; });
            }).catch(() => {});
            const submitFb = await page.$("input[type='submit'][name='savevalues'], button[type='submit']").catch(() => null);
            if (submitFb) {
              await submitFb.click().catch(() => {});
              await page.waitForLoadState('domcontentloaded').catch(() => {});
            }
          }
          continue;
        }

        // 2. ተራ ትምህርት (Quiz ያልሆነ)
        if (!nextTarget.href.includes('/mod/quiz/')) {
          visited.add(nextTarget.href);
          await page.evaluate(() => {
            const btn = document.querySelector("button[data-action='toggle-manual-completion']");
            if (btn && btn.innerText.toLowerCase().includes('mark as done')) btn.click();
          }).catch(() => {});
          await sleep(600);
          continue;
        }

        // 3. ፈተና (Quiz)
        quizAttempts[nextTarget.href] = attemptCount + 1;
        if (!nextTarget.forceRetake && quizAttempts[nextTarget.href] >= 2) {
          visited.add(nextTarget.href);
          continue;
        }

        const quizState = await page.evaluate(() => {
          const txt = document.body.innerText.toLowerCase();
          const failed = document.querySelector('.gradedattempt .cell.c3, .quizattemptsummary .fail, .text-danger, .badge-danger') !== null || txt.includes('not passed') || txt.includes('fail');
          const passed = !failed && (txt.includes('passed') || document.querySelector('.badge-success, .btn-success') !== null);
          const finished = (txt.includes('finished') || txt.includes('re-attempt')) && !txt.includes('continue your attempt');
          return { failed, passed, finished };
        }).catch(() => ({ failed: false, passed: false, finished: false }));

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
        }).catch(() => false);

        if (!started) {
          visited.add(nextTarget.href);
          continue;
        }

        await sleep(1200);
        await page.evaluate(() => {
          const modalBtn = Array.from(document.querySelectorAll("button, input[type='submit']")).find(el =>
            (el.innerText || el.value || '').toLowerCase().includes('start attempt')
          );
          if (modalBtn) modalBtn.click();
        }).catch(() => {});
        await page.waitForLoadState('domcontentloaded').catch(() => {});
        await sleep(800);

        while (page.url().includes('/mod/quiz/attempt.php')) {
          const formText = await page.innerText('#responseform').catch(() => '');
          if (!formText) break;

          const prompt = 'You are an expert Digital Literacy instructor. Carefully analyze each Moodle question and select the accurate answer(s). Return ONLY a JSON array of strings containing the exact answer option text (without "a." or "b."), in order:\n' + formText;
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
          }, answers).catch(() => {});

          await sleep(500);
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
            page.click("input[name='next'], button[name='next']").catch(() => {})
          ]);
          await sleep(500);
        }

        if (page.url().includes('/mod/quiz/summary.php')) {
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim().includes('Submit all and finish'));
            if (btn) btn.click();
          }).catch(() => {});
          await sleep(1000);
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
            page.evaluate(() => {
              const modals = Array.from(document.querySelectorAll('.modal button, [role="dialog"] button')).filter(b => b.innerText.trim().includes('Submit all and finish'));
              if (modals.length > 0) modals[modals.length - 1].click();
            }).catch(() => {})
          ]);
          await sleep(800);
        }
      }

      if (!courseDone && !failedCourses.some(f => f.startsWith(courseLabel))) {
        failedCourses.push(`${courseLabel}: ያልተጠናቀቀ`);
      }
    }

    if (failedCourses.length === 0) {
      await updateStudent(student.id, {
        status: 'completed',
        progress: '100%',
        log_message: '🎉 ተጠናቋል! የተመረጡት ኮርሶች በሙሉ ሰርተፍኬታቸው ተከፍቷል።'
      });
    } else {
      await updateStudent(student.id, {
        status: 'failed',
        log_message: `⚠️ ${failedCourses.join(' | ')}`
      });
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
