// Stands in for the Playwright module in ui-check.test.mjs. A "browser" fetches the page and acts on
// markers in its text: `error:<message>`, `wide:<pixels>`, `hangs` and `axe:<rule>=<impact>,...`.
// A sign-in posts what was filled in, and the session is the cookie that the answer sets. FAKE_LOG gets
// one line for each browser that starts and ends, and for each screenshot. The file is also the
// stand-in for @axe-core/playwright, and for Lighthouse: that takes its numbers from
// `speed:<score>/<lcp>/<tbt>,...`, one entry per load, and acts on `noscore` and `stray`.
const fs = require('node:fs');

const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, `${line}\n`);

const newPage = (context) => async () => {
  let text = '';
  let at = '';
  const filled = {};
  let onError = () => {};
  return {
    on: (event, listener) => { if (event === 'pageerror') onError = listener; },
    goto: async (url) => {
      at = url;
      const response = await fetch(url, { headers: context.cookie ? { cookie: context.cookie } : {} });
      at = response.url;
      text = await response.text();
      if (text.includes('hangs')) throw Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
      const error = text.match(/error:(.*)/);
      if (error) onError(new Error(error[1]));
      return { status: () => response.status };
    },
    waitForLoadState: async () => {},
    setDefaultTimeout: () => {},
    url: () => at,
    text: () => text,
    waitForSelector: async (selector) => {
      if (!text.includes(selector)) throw new Error(`page.waitForSelector: Timeout 30000ms exceeded, after ${JSON.stringify(filled)}`);
    },
    fill: async (selector, value) => { filled[selector] = value; },
    click: async () => {
      const response = await fetch(at, { method: 'POST', body: JSON.stringify(filled) });
      context.cookie = response.headers.get('set-cookie');
      text = await response.text();
    },
    locator: (selector) => ({ selector, count: async () => (text.includes(selector) ? 1 : 0) }),
    getByText: (value) => ({ value }),
    evaluate: async () => Number(text.match(/wide:(\d+)/)?.[1] ?? 0),
    screenshot: async ({ path, mask }) => { fs.writeFileSync(path, 'png'); log(`photo ${at} ${JSON.stringify(mask)}`); },
  };
};

const browser = (name) => ({
  launch: async (options) => {
    if (process.env.FAKE_BROKEN === name) throw new Error('Host system is missing dependencies to run browsers.');
    log(`start ${name} ${JSON.stringify(options)} ${process.env.PLAYWRIGHT_BROWSERS_PATH}`);
    let open = true;
    return {
      isConnected: () => open,
      newContext: async ({ viewport, storageState }) => {
        log(viewport ? `open ${name} ${viewport.width}x${viewport.height}` : `sign-in ${name}`);
        const context = { cookie: storageState?.cookie };
        return { newPage: newPage(context), storageState: async () => ({ cookie: context.cookie }), close: async () => {} };
      },
      close: async () => { if (open) log(`end ${name}`); open = false; },
    };
  },
});

class AxeBuilder {
  constructor({ page }) { this.page = page; }

  async analyze() {
    const found = this.page.text().match(/axe:(\S+)/)?.[1].split(',') ?? [];
    return { violations: found.map((one) => one.split('=')).map(([id, impact]) => ({ id, impact, help: `about ${id}`, helpUrl: '', nodes: [{ target: ['main', 'img'] }] })) };
  }
}

const loads = {};
const lighthouse = async (url, { port, onlyCategories }) => {
  const { port: app, pathname } = new URL(url);
  log(`speed ${app} ${pathname} ${process.pid} ${onlyCategories}`);
  const response = await fetch(url);
  const text = await response.text();
  if (!response.ok) return { lhr: { runtimeError: { code: 'ERRORED_DOCUMENT_REQUEST', message: `The page did not load. (Status code: ${response.status})` } } };
  if (text.includes('stray')) { setTimeout(() => { throw new Error('a stray error'); }); await new Promise(() => {}); }
  await new Promise((resolve) => { setTimeout(resolve, Number(process.env.FAKE_SPEED_MS ?? 0)); });
  loads[url] = (loads[url] ?? 0) + 1;
  const all = (text.match(/speed:(\S+)/)?.[1] ?? '100/800/0').split(',');
  const [score, lcp, tbt] = all[(loads[url] - 1) % all.length].split('/').map(Number);
  log(`measured ${process.pid} ${Boolean(port)}`);
  return { lhr: { categories: { performance: { score: text.includes('noscore') ? null : score / 100 } },
    audits: { 'largest-contentful-paint': { numericValue: lcp }, 'total-blocking-time': { numericValue: tbt } } } };
};

module.exports = Object.assign(lighthouse, { AxeBuilder, chromium: browser('chromium'), firefox: browser('firefox'), webkit: browser('webkit') });
