// Repl snippet run by the bridge (see server.js answerSession). Answers a waiting session the way the owner would in Aside: opens the session's task page in its own tab, clicks the
// buttons of the waiting card (approval, action confirmation or question) and checks that Aside took the answer.
// The id passed ID_RE, acct is the account number, want is JSON built by the bridge:
// { suspensionId, action: 'allow'|'always'|'deny'|'confirm'|'cancel'|'answer', answers: [{ labels: [..], text }], text }
const id = '__ID__', acct = __ACCT__, want = __WANT__;
const result = await (async () => {
  const before = aside.sessions.get(id);
  const sus = before.status === 'suspended' ? before.suspension : null;
  if (!sus || !sus.id) return { ok: false, code: 'not-waiting' };
  if (want.suspensionId && want.suspensionId !== sus.id) return { ok: false, code: 'changed', kind: sus.kind };
  let tab = await openTab('chrome://newtab/');
  try {
    // Aside's new tab page is its extension page; its origin is where the task pages live
    let origin = '';
    for (let i = 0; i < 20 && !origin.startsWith('chrome-extension://'); i++) {
      origin = await tab.evaluate(() => location.origin).catch(() => '');
      if (!origin.startsWith('chrome-extension://')) await sleep(150);
    }
    if (!origin.startsWith('chrome-extension://')) return { ok: false, code: 'no-aside-ui' };
    await tab.goto(origin + '/main.html#/u/' + acct + '/tasks/' + id);
    const FORM = '[data-chat-input-form]';
    // the labels of the buttons the card shows right now (the composer's own buttons have no text)
    const labels = () => tab.evaluate((sel) => [...document.querySelectorAll(sel + ' button')]
      .map((b) => (b.querySelector('span.min-w-0') || b).innerText.replace(/\s+/g, ' ').trim()).filter(Boolean), FORM);
    const ready = async (re) => {
      for (let i = 0; i < 40; i++) {
        const l = await labels().catch(() => []);
        if (l.some((x) => re.test(x))) return l;
        await sleep(250);
      }
      return labels().catch(() => []);
    };
    const click = async (label) => {
      const n = await tab.evaluate(({ sel, label }) => {
        const all = [...document.querySelectorAll(sel + ' button')];
        const i = all.findIndex((b) => (b.querySelector('span.min-w-0') || b).innerText.replace(/\s+/g, ' ').trim() === label);
        all.forEach((b) => b.removeAttribute('data-pocket-target'));
        if (i >= 0) all[i].setAttribute('data-pocket-target', '');
        return i;
      }, { sel: FORM, label });
      if (n < 0) return false;
      await tab.locator('[data-pocket-target]').click();
      return true;
    };
    const type = async (text) => {
      const box = tab.locator(FORM + ' [data-testid="chat-input"]').first();
      await box.click();
      await tab.keyboard.press('Meta+a');
      await tab.keyboard.press('Backspace');
      await tab.keyboard.insertText(text);
    };
    const wanted = (kind) => {
      if (kind === 'approval') return { allow: [/^Allow$/, /^Allow for this task$/], always: [/^Always allow$/], deny: [/^Deny$/] }
      return { confirm: [/^Confirm$/], cancel: [/^Cancel$/] }
    };

    if (sus.kind === 'approval' || sus.kind === 'action-confirmation') {
      const shown = await ready(sus.kind === 'approval' ? /^(Allow|Deny)/ : /^(Confirm|Cancel)$/);
      let action = want.action;
      if (sus.kind === 'approval' && action === 'confirm') action = 'allow';
      if (sus.kind === 'approval' && action === 'cancel') action = 'deny';
      if (sus.kind !== 'approval' && (action === 'allow' || action === 'always')) action = 'confirm';
      if (sus.kind !== 'approval' && action === 'deny') action = 'cancel';
      if (sus.kind === 'action-confirmation' && want.text && action === 'confirm') {
        await type(want.text);
        if (!(await click('Send instructions'))) return { ok: false, code: 'no-button', shown };
      } else {
        const res = (wanted(sus.kind)[action] || [])
        const label = shown.find((l) => res.some((r) => r.test(l)));
        if (!label || !(await click(label))) return { ok: false, code: 'no-button', shown, kind: sus.kind };
      }
    } else if (sus.kind === 'ask-user-question') {
      const questions = sus.request?.questions || [];
      if (want.action === 'cancel') {
        await ready(/^Cancel$/);
        if (!(await click('Cancel'))) return { ok: false, code: 'no-button' };
      } else {
        for (let q = 0; q < questions.length; q++) {
          const a = (want.answers || [])[q] || {};
          const shown = await ready(/^(Submit|Continue)$/);
          if (a.text) await type(a.text);
          else {
            for (const l of a.labels || []) if (!(await click(l))) return { ok: false, code: 'no-option', option: l, shown };
          }
          const next = shown.includes('Continue') && q < questions.length - 1 ? 'Continue' : 'Submit';
          if (!(await click(next)) && !(await click('Continue'))) return { ok: false, code: 'no-button', shown };
          await sleep(400);
        }
      }
    } else {
      return { ok: false, code: 'unknown-kind', kind: sus.kind };
    }
    // Aside took it when the suspension is gone or replaced by a new one
    for (let i = 0; i < 40; i++) {
      const now = aside.sessions.get(id);
      if (!(now.status === 'suspended' && now.suspension?.id === sus.id)) return { ok: true, kind: sus.kind, status: now.status };
      await sleep(250);
    }
    return { ok: false, code: 'not-taken', kind: sus.kind };
  } finally {
    // a task page leaves the agent tab group, so closeTab() would only detach it: the page closes its own tab
    await tab.evaluate(() => new Promise((r) => chrome.tabs.getCurrent((t) => (t ? chrome.tabs.remove(t.id, r) : r())))).catch(() => {});
    await closeTab(tab).catch(() => {});
  }
})();
console.log(JSON.stringify(result));
