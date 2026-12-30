const { chromium } = require('playwright-core');

const CDP_URL = process.env.REDDIT_BOT_BROWSER_CDP_URL || 'http://browser:9223';
const SUBREDDIT_URL = 'https://old.reddit.com/r/LocalLLaMA/new/';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickComment(title) {
  const text = title.toLowerCase();

  if (text.includes('benchmark') || text.includes('eval')) {
    return 'Nice, this is the kind of comparison that actually helps. Curious if the results stay similar on longer prompts.';
  }

  if (text.includes('vlm') || text.includes('vision')) {
    return 'For VLMs this is exactly the kind of detail that matters. Setup and use case tell way more than a raw benchmark score.';
  }

  if (text.includes('model') || text.includes('llama') || text.includes('qwen') || text.includes('mistral')) {
    return 'This looks pretty interesting. I’d be curious how it feels in day to day use, not just the first few tests.';
  }

  if (text.includes('gpu') || text.includes('vram') || text.includes('memory')) {
    return 'That setup sounds practical. Always nice seeing what people can actually run locally without overcomplicating it.';
  }

  if (text.includes('agent') || text.includes('tool')) {
    return 'I like this direction. Small reliable tools around local models feel way more useful than huge overbuilt agent setups.';
  }

  return 'This is a solid point. I’m still figuring out what works best locally, so posts like this are useful.';
}

async function getCandidatePosts(page) {
  await page.goto(SUBREDDIT_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);

  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, 900 + Math.floor(Math.random() * 500));
    await page.waitForTimeout(1000 + Math.floor(Math.random() * 800));
  }

  return page.evaluate(() => {
    const seen = new Set();
    const anchors = Array.from(document.querySelectorAll('a.comments[href*="/comments/"], a.title[href*="/comments/"], a[href*="/comments/"]'));
    return anchors
      .map((anchor) => {
        const url = anchor.href;
        if (!url || seen.has(url)) return null;
        seen.add(url);

        const post = anchor.closest('.thing, shreddit-post, article, div[data-testid="post-container"]') || anchor.parentElement;
        const title = (
          post?.querySelector('a.title')?.textContent ||
          anchor.getAttribute('aria-label') ||
          anchor.textContent ||
          post?.querySelector('h1, h2, h3, [slot="title"]')?.textContent ||
          ''
        ).trim();

        const combinedText = `${title} ${post?.textContent || ''}`.toLowerCase();
        if (!title || title.length < 20) return null;
        if (combinedText.includes('megathread')) return null;

        return { title, url };
      })
      .filter(Boolean)
      .slice(0, 20);
  });
}

async function ensureLoggedIn(page) {
  const username = process.env.REDDIT_USERNAME;
  const password = process.env.REDDIT_PASSWORD;

  if (!username || !password) {
    return { attempted: false, loggedIn: false, reason: 'Missing REDDIT_USERNAME or REDDIT_PASSWORD' };
  }

  await page.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  const initialBody = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  if (initialBody.includes('Expand user menu') || initialBody.includes('Open inbox')) {
    return { attempted: false, loggedIn: true };
  }

  const loggedIn = await page
    .locator('button[aria-label="Expand user menu"], button:has-text("Open inbox"), form.logout, a:has-text("logout"), a[href*="/logout"]')
    .first()
    .isVisible({ timeout: 4000 })
    .catch(() => false);

  if (loggedIn) {
    return { attempted: false, loggedIn: true };
  }

  await page.goto('https://www.reddit.com/login/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  const usernameInput = page.locator('input[name="user"], input[name="username"], input[autocomplete="username"], input#login-username').first();
  const passwordInput = page.locator('input[name="passwd"], input[name="password"], input[type="password"], input#login-password').first();

  await usernameInput.fill(username, { timeout: 15000 });
  await page.waitForTimeout(500 + Math.floor(Math.random() * 700));
  await passwordInput.fill(password, { timeout: 15000 });
  await page.waitForTimeout(800 + Math.floor(Math.random() * 900));

  await page.locator('button[type="submit"], button:has-text("Log In"), button:has-text("Log in"), input[type="submit"]').first().click();
  await page.waitForTimeout(10000);

  await page.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const finalBody = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  if (finalBody.includes('Expand user menu') || finalBody.includes('Open inbox')) {
    return { attempted: true, loggedIn: true, currentUrl: page.url() };
  }

  const loggedInAfter = await page
    .locator('button[aria-label="Expand user menu"], button:has-text("Open inbox"), form.logout, a:has-text("logout"), a[href*="/logout"]')
    .first()
    .isVisible({ timeout: 4000 })
    .catch(() => false);

  return { attempted: true, loggedIn: loggedInAfter, currentUrl: page.url() };
}

async function openCommentEditor(page) {
  const faceplateInput = page.locator('faceplate-textarea-input[placeholder="Join the conversation"], faceplate-textarea-input').filter({ hasText: '' }).first();
  if (await faceplateInput.isVisible({ timeout: 3000 }).catch(() => false)) {
    await faceplateInput.click();
    await page.waitForTimeout(700);
    return true;
  }

  const oldTextarea = page.locator('textarea[name="text"]').first();
  if (await oldTextarea.isVisible({ timeout: 3000 }).catch(() => false)) {
    await oldTextarea.click();
    return true;
  }

  const selectors = [
    'button:has-text("Add a comment")',
    'textarea[placeholder*="comment" i]',
    '[contenteditable="true"]',
    'shreddit-composer',
  ];

  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible({ timeout: 3000 }).catch(() => false)) {
      await locator.click({ timeout: 5000 });
      await page.waitForTimeout(1000);
      return true;
    }
  }

  return false;
}

async function typeComment(page, comment) {
  const faceplateInput = page.locator('faceplate-textarea-input[placeholder="Join the conversation"], faceplate-textarea-input').first();
  if (await faceplateInput.isVisible({ timeout: 3000 }).catch(() => false)) {
    await faceplateInput.click();
    await page.keyboard.type(comment, { delay: 35 + Math.floor(Math.random() * 25) });
    return true;
  }

  const oldTextarea = page.locator('textarea[name="text"]').first();
  if (await oldTextarea.isVisible({ timeout: 3000 }).catch(() => false)) {
    await oldTextarea.fill(comment);
    return true;
  }

  const editable = page.locator('[contenteditable="true"]').first();
  if (await editable.isVisible({ timeout: 3000 }).catch(() => false)) {
    await editable.click();
    await page.keyboard.type(comment, { delay: 35 + Math.floor(Math.random() * 25) });
    return true;
  }

  const textarea = page.locator('textarea[placeholder*="comment" i], textarea').first();
  if (await textarea.isVisible({ timeout: 3000 }).catch(() => false)) {
    await textarea.fill(comment);
    return true;
  }

  return false;
}

async function submitComment(page) {
  const oldSubmit = page.locator('button:has-text("save"), button:has-text("Save"), .usertext-buttons button.save').first();
  if (await oldSubmit.isVisible({ timeout: 3000 }).catch(() => false)) {
    const disabled = await oldSubmit.isDisabled().catch(() => false);
    if (!disabled) {
      await oldSubmit.click();
      return true;
    }
  }

  const candidates = [
    'button:has-text("Comment")',
    'button:has-text("Reply")',
    'button[type="submit"]',
  ];

  for (const selector of candidates) {
    const buttons = await page.locator(selector).all();
    for (const button of buttons.reverse()) {
      if (await button.isVisible().catch(() => false)) {
        const disabled = await button.isDisabled().catch(() => true);
        if (!disabled) {
          await button.click();
          return true;
        }
      }
    }
  }

  return false;
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0] || await browser.newContext();
  const page = context.pages().find((candidate) => candidate.url().includes('reddit.com')) || await context.newPage();

  const login = await ensureLoggedIn(page);
  if (login.attempted && !login.loggedIn) {
    throw new Error(`Login was attempted but did not complete. Current URL: ${login.currentUrl}`);
  }

  const posts = await getCandidatePosts(page);
  if (posts.length === 0) throw new Error('No candidate posts found.');

  const post = posts[Math.floor(Math.random() * posts.length)];
  const comment = pickComment(post.title);

  await page.goto(post.url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  await page.mouse.wheel(0, 300 + Math.floor(Math.random() * 300));
  await sleep(900 + Math.floor(Math.random() * 800));

  if (!await openCommentEditor(page)) throw new Error('Could not open the comment editor.');
  if (!await typeComment(page, comment)) throw new Error('Could not type into the comment editor.');

  await sleep(1200 + Math.floor(Math.random() * 1800));

  if (!await submitComment(page)) {
    throw new Error('Comment was typed, but no enabled submit button was found.');
  }

  await page.waitForTimeout(5000);

  console.log(JSON.stringify({ postTitle: post.title, postUrl: post.url, comment, login }, null, 2));
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
