// Signs in with a test account from environment variables, and keeps its values out of what the script writes.

const STEP_MS = 30000;
const LOCAL = ['localhost', '127.0.0.1'];
const HIDDEN = '[hidden]';

const HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
// As CSS.escape does it, which axe uses in the selectors it reports.
const cssEscaped = (value) => value.replace(/[^\w\u0080-\uFFFF-]/g, '\\$&').replace(/^\d/, (digit) => `\\3${digit} `);
// A value can come back in a URL, in JSON, in HTML or in a selector.
const formsOf = (value) => [
  value, encodeURI(value.toWellFormed()), encodeURIComponent(value.toWellFormed()),
  new URLSearchParams({ v: value }).toString().slice(2), JSON.stringify(value).slice(1, -1),
  value.replace(/[&<>"']/g, (char) => HTML[char]), cssEscaped(value),
];

/**
 * Takes the values out of the environment, so that nothing this script starts gets them: not the
 * app, the build, the tests or the browsers. `mask` replaces them in a text, and `longest` is the
 * length of the longest form it knows.
 */
export const takeSecrets = (config) => {
  const names = [...new Set((config.signIn?.fields ?? []).map(({ env }) => env))];
  const values = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) {
    if (!values.get(name)) throw new Error(`the environment variable ${name}, which "signIn" names, is not set`);
  }
  for (const name of names) delete process.env[name];
  // The longest first: one value can be a part of another.
  const forms = [...new Set([...values.values()].flatMap(formsOf))].sort((a, b) => b.length - a.length);
  const all = forms.length ? new RegExp(forms.map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|'), 'gi') : null;
  return {
    values,
    mask: (text) => (all ? String(text).replace(all, HIDDEN) : String(text)),
    longest: forms[0]?.length ?? 0,
  };
};

/** Signs in, and gives the session for the contexts of the pages that need it. Takes no screenshot and no trace. */
export const signIn = async (run, { browser, config, base }) => {
  const { path, fields, submit, done } = config.signIn;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_MS);
    await page.goto(base + path, { waitUntil: 'load' });
    for (const { selector, env } of fields) {
      await page.waitForSelector(selector);
      const { hostname } = new URL(page.url());
      if (!LOCAL.includes(hostname)) throw new Error(`the page moved to ${hostname}, and a sign-in works on this machine only`);
      await page.fill(selector, run.secrets.values.get(env));
    }
    if (await page.locator(done).count()) throw new Error(`"done" (${done}) is on the page before the sign-in, so it cannot show that it worked`);
    await page.click(submit);
    await page.waitForSelector(done, { state: 'attached' })
      .catch((error) => { throw new Error(`"done" (${done}) did not appear: ${error.message}`); });
    // The app may still be storing its session.
    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
    return await context.storageState({ indexedDB: true });
  } finally {
    await context.close().catch(() => {});
  }
};
