const { chromium } = require('playwright-core');

async function main() {
  const browser = await chromium.connectOverCDP(process.env.REDDIT_BOT_BROWSER_CDP_URL || 'http://browser:9223');
  const context = browser.contexts()[0] || await browser.newContext();
  const page = context.pages().find((candidate) => candidate.url().includes('reddit.com')) || await context.newPage();

  await page.goto('https://www.reddit.com/r/LocalLLaMA/new/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);

  const posts = await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/comments/"]'))
    .map((anchor) => ({
      text: (anchor.getAttribute('aria-label') || anchor.textContent || '').trim(),
      href: anchor.href,
    }))
    .filter((post) => post.text && post.href)
    .slice(0, 10));

  console.log(JSON.stringify({ listingUrl: page.url(), listingTitle: await page.title(), posts }, null, 2));

  if (!posts[0]) return;

  await page.goto(posts[0].href, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);

  const data = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    editables: Array.from(document.querySelectorAll('textarea,input,[contenteditable="true"],shreddit-composer,faceplate-textarea-input,div[role="textbox"]')).map((element, index) => ({
      index,
      tag: element.tagName,
      role: element.getAttribute('role'),
      aria: element.getAttribute('aria-label'),
      placeholder: element.getAttribute('placeholder'),
      text: (element.innerText || element.value || '').slice(0, 100),
      visible: !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length),
    })),
    buttons: Array.from(document.querySelectorAll('button')).map((element, index) => ({
      index,
      text: (element.innerText || element.getAttribute('aria-label') || '').trim(),
      disabled: element.disabled,
    })).filter((button) => button.text).slice(0, 100),
    body: document.body.innerText.slice(0, 1800),
  }));

  console.log(JSON.stringify(data, null, 2));
}

main().then(() => setTimeout(() => process.exit(0), 100)).catch((error) => {
  console.error(error);
  process.exit(1);
});
