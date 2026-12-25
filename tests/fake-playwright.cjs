// Stands in for the Playwright module in ui-check.test.mjs. A "browser" fetches the page and acts on
// markers in its text: `error:<message>`, `wide:<pixels>` and `hangs`. FAKE_LOG gets one line for each
// browser that starts and ends.
const fs = require('node:fs');

const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, `${line}\n`);

const newPage = async () => {
  let text = '';
  let onError = () => {};
  return {
    on: (event, listener) => { if (event === 'pageerror') onError = listener; },
    goto: async (url) => {
      const response = await fetch(url);
      text = await response.text();
      if (text.includes('hangs')) throw Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
      const error = text.match(/error:(.*)/);
      if (error) onError(new Error(error[1]));
      return { status: () => response.status };
    },
    waitForLoadState: async () => {},
    evaluate: async () => Number(text.match(/wide:(\d+)/)?.[1] ?? 0),
    screenshot: async ({ path }) => fs.writeFileSync(path, 'png'),
  };
};

const browser = (name) => ({
  launch: async (options) => {
    if (process.env.FAKE_BROKEN === name) throw new Error('Host system is missing dependencies to run browsers.');
    log(`start ${name} ${JSON.stringify(options)} ${process.env.PLAYWRIGHT_BROWSERS_PATH}`);
    let open = true;
    return {
      isConnected: () => open,
      newContext: async ({ viewport }) => {
        log(`open ${name} ${viewport.width}x${viewport.height}`);
        return { newPage, close: async () => {} };
      },
      close: async () => { if (open) log(`end ${name}`); open = false; },
    };
  },
});

module.exports = { chromium: browser('chromium'), firefox: browser('firefox'), webkit: browser('webkit') };
