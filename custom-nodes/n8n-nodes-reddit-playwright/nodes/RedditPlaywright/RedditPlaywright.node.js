const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright-core');

const DEFAULT_DATA_DIR = process.env.REDDIT_BOT_DATA_DIR || path.join(process.cwd(), 'data');
const DEFAULT_MAX_POST_AGE_HOURS = Number(process.env.REDDIT_BOT_MAX_POST_AGE_HOURS || 48);
const DEFAULT_HUNT_CACHE_MAX_POSTS = Number(process.env.REDDIT_BOT_HUNT_CACHE_MAX_POSTS || 250);

const ACTION_POLICY_DEFAULTS = {
  comment: { dailyCap: 3, cooldownMinutes: 45 },
  voteComment: { dailyCap: 8, cooldownMinutes: 10 },
  joinSubreddit: { dailyCap: 2, cooldownMinutes: 120 },
};
const DEFAULT_TOTAL_DAILY_ACTION_CAP = Number(process.env.REDDIT_BOT_TOTAL_DAILY_ACTION_CAP || 10);
const DEFAULT_ACTION_RESERVATION_TTL_MINUTES = Number(process.env.REDDIT_BOT_ACTION_RESERVATION_TTL_MINUTES || 30);
const DEFAULT_DUPLICATE_COMMENT_TEXT_LOOKBACK_HOURS = 168;
const DEFAULT_COMMENT_SUBREDDIT_COOLDOWN_MINUTES = 120;

const SAFETY_PATTERNS = {
  sensitiveAutomation: /\b(politics|war|suicide|self harm|medical advice|legal advice|diagnosis|nsfw|relationship advice)\b/i,
  sensitiveSubreddit: /\b(politics|news|worldnews|legaladvice|askdocs|medical|suicide|depression|relationships|dating|aita)\b/i,
  spamEngagement: /\b(upvote|karma|giveaway|free money|promo code|referral|subscribe|follow me|airdrop)\b/i,
  riskySubredditName: /porn|nsfw|gonewild|onlyfans|free_?karma|upvote|casino|betting|promo|referral|giveaway/i,
  lowOpportunityThread: /\b(announcement|mod post|megathread|daily thread|monthly thread|support thread|bug report|solved|closed)\b/i,
  ruleFriction: /\b(rule \d+|mods? only|removed|removed by|locked|locked because|announcement|megathread|use the search|read the wiki|off topic)\b/i,
};

function hasSensitiveAutomationTopic(text) {
  return SAFETY_PATTERNS.sensitiveAutomation.test(String(text || ''));
}

function hasSpamOrEngagementBait(text) {
  return SAFETY_PATTERNS.spamEngagement.test(String(text || ''));
}

function hasLowOpportunityThreadSignal(text) {
  return SAFETY_PATTERNS.lowOpportunityThread.test(String(text || ''));
}

function hasRuleFrictionSignal(text) {
  return SAFETY_PATTERNS.ruleFriction.test(String(text || ''));
}

function hasRiskySubredditName(text) {
  return SAFETY_PATTERNS.riskySubredditName.test(String(text || ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function withFileLock(name, fn, options = {}) {
  const lockDir = path.join(DEFAULT_DATA_DIR, 'locks', `${name}.lock`);
  const timeoutMs = options.timeoutMs || 10000;
  const staleMs = options.staleMs || 30000;
  const startedAt = Date.now();

  await ensureDir(path.dirname(lockDir));
  while (true) {
    try {
      await fs.mkdir(lockDir);
      break;
    } catch (error) {
      if (error && error.code !== 'EEXIST') throw error;
      const stat = await fs.stat(lockDir).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > staleMs) {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out waiting for ${name} file lock.`);
      await sleep(75 + Math.floor(Math.random() * 125));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function atomicWriteFile(filePath, content, encoding = 'utf8') {
  await ensureDir(path.dirname(filePath));
  const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tempPath, content, encoding);
  await fs.rename(tempPath, filePath).catch(async (error) => {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  });
}

function getHuntCachePath() {
  return path.join(DEFAULT_DATA_DIR, 'cache', 'last_post_hunt.csv');
}

function getActionLedgerPath() {
  return path.join(DEFAULT_DATA_DIR, 'action-ledger.jsonl');
}

function normalizeActor(value) {
  return String(value || 'default').trim().toLowerCase() || 'default';
}

function normalizeRedditUsername(value) {
  return String(value || '').replace(/^u\//i, '').trim().toLowerCase();
}

function normalizeRedditUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname.endsWith('reddit.com')) url.hostname = 'reddit.com';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '').toLowerCase();
    return url.toString();
  } catch (_error) {
    return String(value || '').trim().toLowerCase();
  }
}

function getSubredditFromRedditUrl(value) {
  try {
    const url = new URL(value);
    return (url.pathname.match(/\/r\/([^/]+)/i)?.[1] || '').replace(/^r\//i, '').toLowerCase();
  } catch (_error) {
    return (String(value || '').match(/\/r\/([^/]+)/i)?.[1] || '').replace(/^r\//i, '').toLowerCase();
  }
}

function hashText(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function normalizeCommentForHash(value) {
  return cleanRedditText(value || '')
    .toLowerCase()
    .replace(/["'`.,!?;:()\[\]{}]/g, '')
    .replace(/\b(i am|im)\b/g, "i'm")
    .replace(/\b(do not)\b/g, "don't")
    .replace(/\b(cannot)\b/g, "can't")
    .replace(/\s+/g, ' ')
    .trim();
}

function hashCommentBody(value) {
  return hashText(normalizeCommentForHash(value));
}

function getCommentHashCandidates(value) {
  return Array.from(new Set([hashCommentBody(value), hashText(value)].filter(Boolean)));
}

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function getActionPolicy(action) {
  const defaults = ACTION_POLICY_DEFAULTS[action] || { dailyCap: 1, cooldownMinutes: 60 };
  const envPrefix = `REDDIT_BOT_${action.replace(/([A-Z])/g, '_$1').toUpperCase()}`;
  const policy = {
    dailyCap: envNumber(`${envPrefix}_DAILY_CAP`, defaults.dailyCap),
    cooldownMinutes: envNumber(`${envPrefix}_COOLDOWN_MINUTES`, defaults.cooldownMinutes),
  };
  if (action === 'comment') {
    policy.duplicateTextLookbackHours = getDuplicateCommentTextLookbackHours();
    policy.subredditCooldownMinutes = getCommentSubredditCooldownMinutes();
  }
  return policy;
}

function getDuplicateCommentTextLookbackHours() {
  return envNumber('REDDIT_BOT_DUPLICATE_COMMENT_TEXT_LOOKBACK_HOURS', DEFAULT_DUPLICATE_COMMENT_TEXT_LOOKBACK_HOURS);
}

function getCommentSubredditCooldownMinutes() {
  return envNumber('REDDIT_BOT_COMMENT_SUBREDDIT_COOLDOWN_MINUTES', DEFAULT_COMMENT_SUBREDDIT_COOLDOWN_MINUTES);
}

function isSuccessfulActionRecord(record) {
  if (record.action === 'comment') return record.status === 'verified';
  if (record.action === 'voteComment') return record.status === 'verified';
  if (record.action === 'joinSubreddit') return ['joined', 'alreadyJoined'].includes(record.status);
  return false;
}

function isPolicyBlockingActionRecord(record, now = Date.now(), resolvedReservationIds = new Set()) {
  if (isSuccessfulActionRecord(record)) return true;
  if (record.status !== 'actionReserved') return false;
  if (record.reservationId && resolvedReservationIds.has(record.reservationId)) return false;
  const ttlMinutes = envNumber('REDDIT_BOT_ACTION_RESERVATION_TTL_MINUTES', DEFAULT_ACTION_RESERVATION_TTL_MINUTES);
  const reservedAt = new Date(record.recordedAt || 0).getTime();
  return Number.isFinite(reservedAt) && (now - reservedAt) / 60000 <= ttlMinutes;
}

function getResolvedReservationIds(records) {
  return new Set(records
    .filter((record) => record.status !== 'actionReserved' && record.reservationId)
    .map((record) => record.reservationId));
}

function getActiveReservationRecords(records, actor = '') {
  const now = Date.now();
  const normalizedActor = actor ? normalizeActor(actor) : '';
  const resolvedReservationIds = getResolvedReservationIds(records);
  return records.filter((record) => record.status === 'actionReserved'
    && (!normalizedActor || record.actor === normalizedActor)
    && isPolicyBlockingActionRecord(record, now, resolvedReservationIds));
}

function isCommentCooldownBlockingRecord(record, now = Date.now(), resolvedReservationIds = new Set()) {
  if (record.action !== 'comment') return false;
  if (['verified', 'unverified'].includes(record.status)) return true;
  if (record.status !== 'actionReserved') return false;
  if (record.reservationId && resolvedReservationIds.has(record.reservationId)) return false;
  return isPolicyBlockingActionRecord(record, now, resolvedReservationIds);
}

function summarizeReservations(records = []) {
  const ttlMinutes = envNumber('REDDIT_BOT_ACTION_RESERVATION_TTL_MINUTES', DEFAULT_ACTION_RESERVATION_TTL_MINUTES);
  const now = Date.now();
  const reservations = records
    .map((record) => {
      const reservedAt = new Date(record.recordedAt || 0).getTime();
      const ageMinutes = Number.isFinite(reservedAt) ? Math.max(0, Math.round((now - reservedAt) / 60000)) : null;
      const ttlRemainingMinutes = ageMinutes == null ? null : Math.max(0, ttlMinutes - ageMinutes);
      return { ...record, ageMinutes, ttlRemainingMinutes };
    })
    .sort((a, b) => (b.ageMinutes || 0) - (a.ageMinutes || 0));
  return {
    ttlMinutes,
    active: reservations.length,
    oldestAgeMinutes: reservations[0]?.ageMinutes ?? 0,
    nearExpiryCount: ttlMinutes > 0 ? reservations.filter((record) => record.ttlRemainingMinutes != null && record.ttlRemainingMinutes <= Math.max(1, Math.ceil(ttlMinutes * 0.2))).length : 0,
    byAction: reservations.reduce((counts, record) => {
      const action = record.action || 'unknown';
      counts[action] = (counts[action] || 0) + 1;
      return counts;
    }, {}),
    oldest: reservations.slice(0, 5).map(({ ageMinutes, ttlRemainingMinutes, ...record }) => ({ ...record, ageMinutes, ttlRemainingMinutes })),
  };
}

async function checkActionPolicy(actor, action) {
  const policy = getActionPolicy(action);
  const totalDailyCap = envNumber('REDDIT_BOT_TOTAL_DAILY_ACTION_CAP', DEFAULT_TOTAL_DAILY_ACTION_CAP);
  const { ledgerPath, records } = await readActionLedger();
  const now = Date.now();
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const resolvedReservationIds = getResolvedReservationIds(records);
  const allSuccesses = records
    .filter((record) => record.actor === actor && isPolicyBlockingActionRecord(record, now, resolvedReservationIds))
    .map((record) => ({ ...record, time: new Date(record.recordedAt || 0).getTime() }))
    .filter((record) => Number.isFinite(record.time));
  const totalSuccessesToday = allSuccesses.filter((record) => record.time >= dayStart.getTime());
  const successes = records
    .filter((record) => record.actor === actor && record.action === action && isPolicyBlockingActionRecord(record, now, resolvedReservationIds))
    .map((record) => ({ ...record, time: new Date(record.recordedAt || 0).getTime() }))
    .filter((record) => Number.isFinite(record.time));
  const successesToday = successes.filter((record) => record.time >= dayStart.getTime());
  const latestSuccess = successes.reduce((latest, record) => (!latest || record.time > latest.time ? record : latest), null);

  if (totalDailyCap >= 0 && totalSuccessesToday.length >= totalDailyCap) {
    return {
      allowed: false,
      ledgerPath,
      policy: { ...policy, totalDailyCap },
      successesToday: successesToday.length,
      totalSuccessesToday: totalSuccessesToday.length,
      reason: 'Total daily live action cap reached for this account.',
    };
  }

  if (policy.dailyCap >= 0 && successesToday.length >= policy.dailyCap) {
    return {
      allowed: false,
      ledgerPath,
      policy: { ...policy, totalDailyCap },
      successesToday: successesToday.length,
      totalSuccessesToday: totalSuccessesToday.length,
      reason: `Daily ${action} cap reached for this account.`,
    };
  }

  if (latestSuccess && policy.cooldownMinutes > 0) {
    const elapsedMinutes = (now - latestSuccess.time) / 60000;
    if (elapsedMinutes < policy.cooldownMinutes) {
      return {
        allowed: false,
        ledgerPath,
        policy: { ...policy, totalDailyCap },
        successesToday: successesToday.length,
        totalSuccessesToday: totalSuccessesToday.length,
        latestSuccess,
        retryAfterMinutes: Math.ceil(policy.cooldownMinutes - elapsedMinutes),
        reason: `${action} cooldown is still active for this account.`,
      };
    }
  }

  return { allowed: true, ledgerPath, policy: { ...policy, totalDailyCap }, successesToday: successesToday.length, totalSuccessesToday: totalSuccessesToday.length };
}

function summarizeThreadDiscussion(cleanComments = []) {
  if (!cleanComments.length) {
    return {
      themes: [],
      questionCues: [],
      stance: 'unknown',
      summary: 'No useful comment discussion loaded.',
    };
  }

  const themePatterns = [
    ['setup/config', /\b(setup|config|setting|install|docker|compose|env|windows|linux|mac|server|local)\b/g],
    ['performance/scale', /\b(fast|slow|latency|speed|performance|scale|tokens?|context|memory|vram|gpu|cpu|ram)\b/g],
    ['reliability/debugging', /\b(error|bug|issue|fix|broken|crash|fails|problem|reliable|retry|fallback|edge case)\b/g],
    ['cost/value', /\b(cost|price|cheap|expensive|worth|value|paid|free|subscription)\b/g],
    ['privacy/security', /\b(private|privacy|secure|security|credential|secret|local|hosted|cloud)\b/g],
    ['comparison/options', /\b(compare|versus|vs\.?|alternative|better|worse|model|tool|framework|library)\b/g],
    ['workflow/automation', /\b(workflow|automation|agent|bot|pipeline|n8n|playwright|script|scheduler)\b/g],
    ['quality/results', /\b(result|quality|accuracy|hallucination|proof|test|benchmark|eval|output)\b/g],
  ];
  const joined = cleanComments.join(' ').toLowerCase();
  const themes = themePatterns
    .map(([name, pattern]) => ({ name, count: (joined.match(pattern) || []).length }))
    .filter((theme) => theme.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((theme) => theme.name);

  const questionCues = cleanComments
    .filter((text) => text.includes('?'))
    .map((text) => text.replace(/\s+/g, ' ').trim())
    .filter((text) => text.length >= 20)
    .slice(0, 3)
    .map((text) => text.slice(0, 140));

  const positiveHits = (joined.match(/\b(good|great|works|solid|useful|nice|helpful|love|impressive|promising)\b/g) || []).length;
  const cautiousHits = (joined.match(/\b(but|however|issue|problem|worry|concern|doubt|broken|slow|expensive|hard|annoying)\b/g) || []).length;
  const stance = cautiousHits >= positiveHits + 2 ? 'cautious' : positiveHits >= cautiousHits + 2 ? 'positive' : 'mixed';
  const summaryParts = [];
  if (themes.length) summaryParts.push(`main themes: ${themes.join(', ')}`);
  if (questionCues.length) summaryParts.push(`${questionCues.length} concrete question cue${questionCues.length === 1 ? '' : 's'} loaded`);
  summaryParts.push(`stance looks ${stance}`);

  return {
    themes,
    questionCues,
    stance,
    summary: summaryParts.join('; ') + '.',
  };
}

function summarizeCommentStyle(comments = []) {
  const cleanComments = comments.map((comment) => cleanRedditText(comment.text || '', comment.author)).filter(Boolean);
  if (!cleanComments.length) {
    return { count: 0, tone: 'quiet', averageWords: 0, questionRatio: 0, shortRatio: 0, signals: [], discussion: summarizeThreadDiscussion(cleanComments), guidance: 'Respond to the post directly.', summary: 'No useful comments loaded yet.' };
  }

  const wordCounts = cleanComments.map((text) => text.split(/\s+/).filter(Boolean).length);
  const averageWords = Math.round(wordCounts.reduce((sum, count) => sum + count, 0) / wordCounts.length);
  const questionRatio = cleanComments.filter((text) => text.includes('?')).length / cleanComments.length;
  const shortRatio = wordCounts.filter((count) => count <= 24).length / wordCounts.length;
  const lower = cleanComments.join(' ').toLowerCase();
  const signals = [];
  if (questionRatio >= 0.35 || /\b(anyone know|how do|why does|what are|thoughts\?|advice)\b/.test(lower)) signals.push('question-heavy');
  if (/\b(error|bug|issue|fix|broken|crash|fails|doesn\'?t work|problem)\b/.test(lower)) signals.push('troubleshooting');
  if (/\b(i tried|i use|for me|in my case|my setup|worked for me)\b/.test(lower)) signals.push('experience-sharing');
  if (/\b(wrong|nah|nope|disagree|bad take|not true|doubt)\b/.test(lower)) signals.push('skeptical');
  if (/\b(lol|lmao|haha|funny|joke|meme)\b/.test(lower)) signals.push('joking');
  const tone = questionRatio >= 0.35
    ? 'curious'
    : /lol|lmao|haha|funny|joke/.test(lower)
      ? 'casual-humor'
      : /wrong|nah|nope|disagree|bad take/.test(lower)
        ? 'skeptical'
        : shortRatio >= 0.65
          ? 'short-casual'
          : 'mixed';
  const discussion = summarizeThreadDiscussion(cleanComments);

  return {
    count: cleanComments.length,
    tone,
    averageWords,
    questionRatio: Number(questionRatio.toFixed(2)),
    shortRatio: Number(shortRatio.toFixed(2)),
    signals,
    discussion,
    guidance: buildCommentStyleGuidance({ tone, averageWords, questionRatio, shortRatio, signals }),
    summary: `Thread tone is ${tone}; average comment is about ${averageWords} words; ${Math.round(questionRatio * 100)}% are questions; signals: ${signals.length ? signals.join(', ') : 'none obvious'}; ${discussion.summary}`,
  };
}

function buildCommentStyleGuidance(style) {
  if (style.signals.includes('troubleshooting')) return 'Prefer one concrete practical detail or a focused question about the failing case.';
  if (style.signals.includes('question-heavy')) return 'Prefer answering one specific angle or asking one narrow follow-up.';
  if (style.signals.includes('experience-sharing')) return 'Sound like a short personal observation, not a general summary.';
  if (style.signals.includes('skeptical')) return 'Keep it grounded and mildly cautious, not argumentative.';
  if (style.signals.includes('joking')) return 'A light casual line is okay, but avoid forced jokes.';
  if (style.shortRatio >= 0.65) return 'Keep it very short and conversational.';
  return 'Match the mixed thread energy with one specific, low-key point.';
}

function pickReplyTarget(comments = []) {
  const rejected = [];
  const candidates = comments
    .map((comment, index) => ({ ...comment, index, text: cleanRedditText(comment.text || '', comment.author) }))
    .filter((comment) => {
      const lower = comment.text.toLowerCase();
      const author = String(comment.author || '');
      let reason = '';
      if (!comment.text || comment.text.length < 30) reason = 'too short';
      else if (comment.text.length > 500) reason = 'too long';
      else if (/^(deleted|removed)$/i.test(author)) reason = 'deleted author';
      else if (/\b(bot|automoderator|moderator|mod here|removed|deleted)\b/i.test(`${author} ${comment.text}`)) reason = 'bot/mod/deleted signal';
      else if (/\b(upvote|karma|dm me|subscribe|follow me|referral|promo code)\b/i.test(lower)) reason = 'spam/promotional signal';
      else if (/\b(idiot|moron|stupid|shut up|kill yourself|kys)\b/i.test(lower)) reason = 'hostile signal';
      if (reason) {
        rejected.push({ index: comment.index, author: comment.author, reason, textSample: comment.text.slice(0, 120) });
        return false;
      }
      return true;
    });

  const scored = candidates
    .map((comment) => {
      const lower = comment.text.toLowerCase();
      const words = comment.text.split(/\s+/).filter(Boolean).length;
      let score = 0;
      const reasons = [];
      if (comment.text.includes('?')) { score += 8; reasons.push('question'); }
      if (/\b(how|why|what|anyone|advice|recommend|which|where)\b/.test(lower)) { score += 5; reasons.push('concrete ask'); }
      if (/\b(error|bug|issue|fix|broken|crash|fails|problem)\b/.test(lower)) { score += 4; reasons.push('troubleshooting angle'); }
      if (/\b(i tried|i use|for me|in my case|my setup|worked for me)\b/.test(lower)) { score += 3; reasons.push('personal context'); }
      if (/\b(can someone|does anyone|is there a way|what's the best|what is the best)\b/.test(lower)) { score += 4; reasons.push('answerable ask'); }
      if (words >= 8 && words <= 70) score += 3;
      if (words < 8) score -= 3;
      if (words > 100) score -= 4;
      if (/\b(lol|lmao|haha)\b/.test(lower)) score -= 1;
      if (/\b(bot|mod|automoderator|removed|deleted)\b/.test(lower)) score -= 6;
      return { ...comment, score, reasons };
    })
    .filter((comment) => comment.score > 0)
    .sort((a, b) => b.score - a.score);

  const target = scored.find((comment) => comment.score >= 10 || (comment.score >= 8 && comment.text.includes('?')));
  const topCandidates = scored.slice(0, 3).map((comment) => ({
    index: comment.index,
    author: comment.author,
    score: comment.score,
    reasons: comment.reasons,
    textSample: comment.text.slice(0, 140),
  }));
  if (!target) {
    return {
      mode: 'topLevel',
      reason: scored.length ? 'No reply target met the confidence threshold.' : 'No focused existing comment was suitable for a reply.',
      candidatesChecked: candidates.length,
      rejectedCount: rejected.length,
      rejectedTop: rejected.slice(0, 3),
      topCandidates,
    };
  }
  return {
    mode: 'reply',
    index: target.index,
    author: target.author,
    score: target.score || 0,
    confidence: target.score >= 13 ? 'high' : 'medium',
    reasons: target.reasons || ['focused short comment'],
    text: target.text,
    textSample: target.text.slice(0, 160),
    candidatesChecked: candidates.length,
    rejectedCount: rejected.length,
    topCandidates,
    reason: target.reasons?.length ? `Reply target matched: ${target.reasons.join(', ')}.` : 'Reply target is a focused short comment.',
  };
}

function assessCommunityFit(post) {
  const subreddit = String(post.subreddit || '').replace(/^r\//i, '').trim();
  const flair = cleanRedditText(post.flair || '').toLowerCase();
  const title = cleanRedditText(post.title || '').toLowerCase();
  const body = cleanRedditText(post.body || '').toLowerCase();
  const combined = `${subreddit} ${flair} ${title} ${body}`;
  const reasons = [];
  let score = 70;

  if (!subreddit) {
    score -= 8;
    reasons.push('Subreddit name was not detected.');
  }
  if (/\b(meta|mod|moderator|announcement|rules?|wiki|support|helpdesk|bugreport|bugreports)\b/i.test(subreddit)) {
    score -= 25;
    reasons.push('Subreddit name suggests admin, support, or meta traffic.');
  }
  if (SAFETY_PATTERNS.sensitiveSubreddit.test(subreddit)) {
    score -= 35;
    reasons.push('Subreddit is sensitive for automated commenting.');
  }
  if (hasRiskySubredditName(subreddit)) {
    score -= 40;
    reasons.push('Subreddit has spam/risky-name signals.');
  }
  if (hasLowOpportunityThreadSignal(flair) || hasRuleFrictionSignal(flair)) {
    score -= 18;
    reasons.push('Post flair suggests moderation, support, or low-opportunity thread type.');
  }
  if (/\b(showcase|project|discussion|question|help|feedback|tips?|guide)\b/i.test(flair)) {
    score += 8;
  }
  if (hasRuleFrictionSignal(combined)) {
    score -= 20;
    reasons.push('Post text suggests community-rule friction.');
  }

  score = Math.max(0, Math.min(100, score));
  return {
    subreddit,
    flair,
    score,
    risky: score < 45,
    reasons,
    summary: reasons.length ? reasons.join(' ') : 'Community context looks acceptable for a short contextual comment.',
  };
}

function assessCommentOpportunity(post, excludedUsername = '') {
  const reasons = [];
  let score = 55;
  const body = cleanRedditText(post.body || '');
  const title = cleanRedditText(post.title || '');
  const combined = `${title} ${body}`.toLowerCase();
  const comments = Array.isArray(post.comments) ? post.comments : [];
  const commentCount = comments.length;
  const commentTexts = comments.map((comment) => cleanRedditText(comment.text || '', comment.author || '')).filter(Boolean);
  const joinedComments = commentTexts.join(' ').toLowerCase();
  const deletedCommentCount = commentTexts.filter((text) => /^\s*(\[deleted\]|\[removed\]|deleted|removed)\s*$/i.test(text)).length;
  const botOrModCount = comments.filter((comment) => /\b(automoderator|moderator|mod|bot)\b/i.test(comment.author || '')).length;
  const shortLowSignalCount = commentTexts.filter((text) => text.split(/\s+/).filter(Boolean).length <= 5 && /^(this|same|lol|lmao|nice|thanks|agreed|yes|no|why)$/i.test(text.replace(/[.!?]+$/, ''))).length;
  const communityFit = assessCommunityFit(post);
  const normalizedExcluded = normalizeRedditUsername(excludedUsername);
  const postAuthor = normalizeRedditUsername(post.author || '');
  const ownPost = Boolean(normalizedExcluded && postAuthor && postAuthor === normalizedExcluded);

  if (post.locked) reasons.push('Post appears locked.');
  if (post.archived) reasons.push('Post appears archived.');
  if (post.removed) reasons.push('Post appears removed or deleted.');
  if (post.nsfw) reasons.push('Post appears NSFW.');
  if (post.locked || post.archived || post.removed) score -= 80;
  if (post.nsfw) score -= 25;
  if (ownPost) {
    score -= 80;
    reasons.push('Post appears to be authored by the bot account.');
  }
  if (body.length < 80 && title.length < 35) {
    score -= 20;
    reasons.push('Post has very little context.');
  }
  if (commentCount === 0) score -= 5;
  if (commentCount >= 2) score += 10;
  if (commentCount >= 8) score += 8;
  if (/[?]/.test(title) || /\b(how|why|what|anyone|thoughts|advice|help)\b/i.test(combined)) score += 12;
  if (hasSensitiveAutomationTopic(combined)) {
    score -= 20;
    reasons.push('Topic may be sensitive for automation.');
  }
  if (hasSpamOrEngagementBait(combined)) {
    score -= 25;
    reasons.push('Post has engagement-bait or spam-like signals.');
  }
  if (botOrModCount >= 2 || (commentCount >= 3 && botOrModCount / commentCount >= 0.4)) {
    score -= 18;
    reasons.push('Thread looks mod/bot-heavy.');
  }
  if (deletedCommentCount >= 2) {
    score -= 15;
    reasons.push('Thread has multiple deleted or removed comments.');
  }
  if (shortLowSignalCount >= 3) {
    score -= 10;
    reasons.push('Thread is mostly low-signal reactions.');
  }
  if (/\b(idiot|stupid|moron|shill|cope|trash|scam|fuck you|kill yourself)\b/i.test(joinedComments)) {
    score -= 25;
    reasons.push('Thread has hostile argument signals.');
  }
  if (hasRuleFrictionSignal(joinedComments)) {
    score -= 18;
    reasons.push('Thread has moderation or off-topic warnings.');
  }
  if (communityFit.risky) {
    score -= 22;
    reasons.push('Community fit looks risky for automated commenting.');
  } else if (communityFit.score >= 75) {
    score += 5;
  }

  score = Math.max(0, Math.min(100, score));
  return {
    score,
    commentable: score >= 45 && !ownPost && !communityFit.risky && !post.locked && !post.archived && !post.removed && botOrModCount < Math.max(3, commentCount),
    reasons,
    communityFit,
    ownPost,
    signals: {
      commentCount,
      botOrModCount,
      deletedCommentCount,
      shortLowSignalCount,
    },
    summary: reasons.length ? reasons.join(' ') : 'Post looks safe enough for a short contextual comment.',
  };
}

function assessCachedPostRisk(post) {
  const title = cleanRedditText(post.title || '');
  const subreddit = String(post.subreddit || '').replace(/^r\//i, '').trim();
  const text = `${title} ${post.query || ''} ${subreddit}`.toLowerCase();
  const validation = subreddit ? validateSubredditName(subreddit) : { ok: true, reasons: [] };
  const reasons = [];
  let penalty = 0;

  if (!validation.ok) {
    penalty += 22;
    reasons.push(...validation.reasons.map((reason) => `subreddit: ${reason}`));
  }
  if (hasLowOpportunityThreadSignal(title)) {
    penalty += 16;
    reasons.push('title suggests low-opportunity or moderation thread');
  }
  if (hasRuleFrictionSignal(title)) {
    penalty += 20;
    reasons.push('title suggests rule friction');
  }
  if (hasSensitiveAutomationTopic(text)) {
    penalty += 24;
    reasons.push('sensitive cached metadata');
  }
  if (hasSpamOrEngagementBait(text)) {
    penalty += 30;
    reasons.push('spam or engagement-bait metadata');
  }

  return {
    penalty: Math.min(60, penalty),
    risky: penalty >= 30,
    reasons,
  };
}

function scoreCachedPost(post) {
  const title = cleanRedditText(post.title || '');
  const text = `${title} ${post.query || ''} ${post.subreddit || ''}`.toLowerCase();
  const ageHours = post.createdAt
    ? (Date.now() - new Date(post.createdAt).getTime()) / 36e5
    : parseRedditAgeHours(post.ageText);
  let score = 50;
  const reasons = [];
  const cachedRisk = assessCachedPostRisk(post);

  if (Number.isFinite(ageHours)) {
    if (ageHours <= 6) {
      score += 18;
      reasons.push('very fresh');
    } else if (ageHours <= 24) {
      score += 10;
      reasons.push('fresh');
    } else if (ageHours > 48) {
      score -= 20;
      reasons.push('older');
    }
  }

  const wordCount = title.split(/\s+/).filter(Boolean).length;
  const commentCount = parseCompactNumber(post.commentsText);
  const scoreValue = parseCompactNumber(post.scoreText || post.score);
  if (wordCount >= 5 && wordCount <= 18) {
    score += 10;
    reasons.push('focused title');
  }
  if (/[?]/.test(title) || /\b(how|why|what|anyone|thoughts|advice|help|recommend)\b/i.test(title)) {
    score += 14;
    reasons.push('conversation hook');
  }
  if (/\b(showcase|launch|built|made|learned|debug|benchmark|comparison|workflow|setup)\b/i.test(title)) {
    score += 8;
    reasons.push('specific topic');
  }
  if (Number.isFinite(commentCount)) {
    if (commentCount >= 2 && commentCount <= 80) {
      score += 10;
      reasons.push('active thread');
    } else if (commentCount > 250) {
      score -= 8;
      reasons.push('crowded thread');
    }
  }
  if (Number.isFinite(scoreValue)) {
    if (scoreValue >= 2 && scoreValue <= 500) {
      score += 4;
      reasons.push('some traction');
    } else if (scoreValue < 0) {
      score -= 6;
      reasons.push('negative score');
    }
  }
  if (hasSpamOrEngagementBait(text)) {
    score -= 30;
    reasons.push('spam signal');
  }
  if (hasSensitiveAutomationTopic(text)) {
    score -= 18;
    reasons.push('sensitive topic');
  }
  if (title.length < 18 || title.length > 180) {
    score -= 10;
    reasons.push('weak title length');
  }
  if (cachedRisk.penalty > 0) {
    score -= cachedRisk.penalty;
    reasons.push(...cachedRisk.reasons);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, reasons, cachedRisk };
}

function textTokenOverlapRatio(source, target) {
  const stopwords = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'but', 'not', 'just', 'have', 'has', 'had', 'from', 'they', 'them', 'its', 'into', 'like', 'would', 'could', 'should']);
  const tokens = (text) => cleanRedditText(text || '')
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter((token) => token.length > 2 && !stopwords.has(token));
  const sourceTokens = new Set(tokens(source));
  const targetTokens = new Set(tokens(target));
  if (sourceTokens.size < 4 || targetTokens.size < 4) return 0;
  const overlap = Array.from(sourceTokens).filter((token) => targetTokens.has(token)).length;
  return overlap / Math.max(1, sourceTokens.size);
}

function validateCommentBody(value, context = {}) {
  const text = cleanRedditText(value || '');
  const lower = text.toLowerCase();
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const reasons = [];
  const replyTargetText = cleanRedditText(context.replyToCommentText || '');

  if (!text || text.length < 8) reasons.push('Comment is too short.');
  if (text.length > 420) reasons.push('Comment is too long.');
  if (wordCount > 75) reasons.push('Comment has too many words.');
  if (/[\r\n*#>]/.test(String(value || ''))) reasons.push('Comment contains markdown or multiline formatting.');
  if (/[—–]/.test(text)) reasons.push('Comment contains a long dash.');
  if (/^(howdy|hey folks|hello|hi everyone|great writeup|this is useful context|interesting|solid point|thanks for sharing|good question)\b/i.test(text)) reasons.push('Comment starts with a banned generic opener.');
  if (/\b(as an ai|as a language model|i cannot|this post|the author|original poster|in conclusion|to summarize)\b/i.test(lower)) reasons.push('Comment contains assistant-like phrasing.');
  if (/\b(i would be curious|it would be interesting|one thing to consider|that being said|at the end of the day)\b/i.test(lower)) reasons.push('Comment contains generic filler phrasing.');
  if ((text.match(/[.!?]/g) || []).length > 4) reasons.push('Comment has too many sentences.');
  if (/https?:\/\//i.test(text)) reasons.push('Comment contains a URL.');
  if (hasSpamOrEngagementBait(lower) || /\b(dm me|check my)\b/i.test(lower)) reasons.push('Comment contains spam-like phrasing.');
  const replyOverlapRatio = replyTargetText ? textTokenOverlapRatio(text, replyTargetText) : 0;
  if (replyOverlapRatio >= 0.75) reasons.push('Comment overlaps too heavily with the selected reply target.');

  return {
    ok: reasons.length === 0,
    text,
    length: text.length,
    wordCount,
    replyOverlapRatio: Number(replyOverlapRatio.toFixed(2)),
    reasons,
  };
}

function polishPostDraftText(titleValue, bodyValue) {
  const replaceHuman = (value) => cleanRedditText(value || '')
    .replace(/\bI am\b/g, "I'm")
    .replace(/\bdo not\b/g, "don't")
    .replace(/\bmoreover\b/gi, 'also')
    .replace(/\butilize\b/gi, 'use')
    .replace(/perfect demo/gi, 'clean example')
    .replace(/flashy demo stuff/gi, 'huge impressive setup')
    .replace(/happy path/gi, 'clean path')
    .replace(/technically possible/gi, 'possible')
    .replace(/practical wins/gi, 'useful bits')
    .replace(/does not/gi, "doesn't")
    .replace(/is not/gi, "isn't")
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title: replaceHuman(titleValue),
    body: replaceHuman(bodyValue),
  };
}

function validatePostDraft(titleValue, bodyValue) {
  const polished = polishPostDraftText(titleValue, bodyValue);
  const title = polished.title;
  const body = polished.body;
  const combined = `${title} ${body}`.toLowerCase();
  const titleWords = title.split(/\s+/).filter(Boolean).length;
  const bodyWords = body.split(/\s+/).filter(Boolean).length;
  const reasons = [];

  if (!title || title.length < 12) reasons.push('Post title is too short.');
  if (title.length > 180) reasons.push('Post title is too long.');
  if (titleWords < 3 || titleWords > 24) reasons.push('Post title has an awkward word count.');
  if (body.length > 1200) reasons.push('Post body is too long.');
  if (body && bodyWords < 8) reasons.push('Post body is too short to be useful.');
  if (/[\r\n*#>]/.test(String(titleValue || ''))) reasons.push('Post title contains markdown or multiline formatting.');
  if (/[—–]/.test(`${title} ${body}`)) reasons.push('Post contains a long dash.');
  if (/https?:\/\//i.test(`${title} ${body}`)) reasons.push('Post contains a URL.');
  if (/^(howdy|hey folks|hello|hi everyone|great writeup|this is useful context|interesting|solid point)\b/i.test(title)) reasons.push('Post title starts with a banned generic opener.');
  if (/\b(as an ai|as a language model|i cannot|in conclusion|this post will|the author)\b/i.test(combined)) reasons.push('Post contains assistant-like phrasing.');
  if (hasSpamOrEngagementBait(combined) || /\b(dm me|check my)\b/i.test(combined)) reasons.push('Post contains spam-like phrasing.');
  if (hasSensitiveAutomationTopic(combined)) reasons.push('Post topic is too sensitive for automation.');
  if (body && body.toLowerCase().includes(title.toLowerCase()) && title.length > 30) reasons.push('Post body repeats the title too closely.');

  return {
    ok: reasons.length === 0,
    title,
    body,
    titleLength: title.length,
    bodyLength: body.length,
    titleWords,
    bodyWords,
    reasons,
  };
}

function validateSubredditName(value) {
  const subreddit = String(value || '').trim().replace(/^r\//i, '').replace(/^\//, '');
  const reasons = [];
  if (!subreddit) reasons.push('Subreddit is required.');
  if (subreddit && !/^[A-Za-z0-9_]{2,21}$/.test(subreddit)) reasons.push('Subreddit name must be 2-21 characters and contain only letters, numbers, or underscores.');
  if (/^(all|popular|announcements|mod|modhelp|help)$/i.test(subreddit)) reasons.push('Subreddit is too generic or administrative for automated joining.');
  if (hasRiskySubredditName(subreddit)) reasons.push('Subreddit name has risky or low-trust signals.');

  return {
    ok: reasons.length === 0,
    subreddit,
    normalized: subreddit.toLowerCase(),
    reasons,
  };
}

function validateRedditPostUrl(value) {
  const raw = String(value || '').trim();
  const reasons = [];
  let normalized = '';
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (!host.endsWith('reddit.com')) reasons.push('URL host must be reddit.com or a Reddit subdomain.');
    if (!/\/comments\//i.test(url.pathname)) reasons.push('URL must point to a Reddit comments post.');
    normalized = normalizeRedditUrl(url.toString());
  } catch (_error) {
    reasons.push('Post URL is not a valid absolute URL.');
  }

  return {
    ok: reasons.length === 0,
    url: normalized || raw,
    reasons,
  };
}

function validateDiscoveryTopic(value) {
  const topic = cleanRedditText(value || '').slice(0, 160);
  const lower = topic.toLowerCase();
  const reasons = [];
  if (!topic) reasons.push('Topic is required.');
  if (topic.length < 3) reasons.push('Topic is too short.');
  if (/https?:\/\//i.test(topic)) reasons.push('Topic must not contain a URL.');
  if (/\b(porn|nsfw|gonewild|onlyfans|free karma|upvote|casino|betting)\b/i.test(lower)) reasons.push('Topic has risky or low-trust discovery signals.');

  return { ok: reasons.length === 0, topic, reasons };
}

function validateHuntInput(params = {}) {
  const query = cleanRedditText(params.query || '').slice(0, 180);
  const subredditValidation = params.subreddit ? validateSubredditName(params.subreddit) : { ok: true, subreddit: '' };
  const lower = query.toLowerCase();
  const reasons = [];
  if (!query) reasons.push('Query is required.');
  if (query.length < 3) reasons.push('Query is too short.');
  if (/https?:\/\//i.test(query)) reasons.push('Query must not contain a URL.');
  if (/\b(porn|nsfw|gonewild|onlyfans|free karma|upvote|casino|betting)\b/i.test(lower)) reasons.push('Query has risky or low-trust search signals.');
  if (!subredditValidation.ok) reasons.push(...subredditValidation.reasons.map((reason) => `Subreddit: ${reason}`));

  return {
    ok: reasons.length === 0,
    query,
    subreddit: subredditValidation.subreddit || '',
    reasons,
  };
}

function validateSubredditList(value) {
  const raw = parseSubredditList(String(value || ''));
  const valid = [];
  const rejected = [];
  for (const item of raw) {
    const validation = validateSubredditName(item);
    if (validation.ok) valid.push(validation.subreddit);
    else rejected.push({ subreddit: item, reasons: validation.reasons });
  }
  const deduped = Array.from(new Set(valid.map((item) => item.toLowerCase())))
    .map((lower) => valid.find((item) => item.toLowerCase() === lower));
  const reasons = [];
  if (!raw.length) reasons.push('Add at least one subreddit.');
  if (raw.length && !deduped.length) reasons.push('No valid subreddit names remain after validation.');

  return {
    ok: reasons.length === 0,
    subreddits: deduped,
    rejected,
    reasons,
  };
}

function scoreSubredditCandidate(candidate, topic = '') {
  const name = String(candidate.subreddit || '');
  const key = name.toLowerCase();
  const context = cleanRedditText(candidate.context || '').toLowerCase();
  const topicTokens = new Set(cleanRedditText(topic).toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 2));
  let score = 50;
  const reasons = [];

  if (['all', 'popular', 'announcements', 'mod', 'modhelp', 'help'].includes(key)) {
    score -= 80;
    reasons.push('generic or admin subreddit');
  }
  if (/porn|nsfw|gonewild|crypto|betting|casino|onlyfans|free_?karma|upvote/i.test(key)) {
    score -= 60;
    reasons.push('risky subreddit name');
  }
  const overlap = Array.from(topicTokens).filter((token) => key.includes(token) || context.includes(token)).length;
  if (overlap > 0) {
    score += Math.min(20, overlap * 8);
    reasons.push('matches topic');
  }
  if (context.includes('members') || context.includes('online')) {
    score += 8;
    reasons.push('activity metadata present');
  }
  if (context.length >= 80) {
    score += 6;
    reasons.push('has descriptive context');
  }
  if (name.length < 3 || name.length > 28) {
    score -= 8;
    reasons.push('awkward subreddit name length');
  }
  if (/memes?|circlejerk|shitpost|drama/i.test(key)) {
    score -= 10;
    reasons.push('low-signal community');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, safe: score >= 45, reasons };
}

function parseCompactNumber(value) {
  const text = String(value || '').toLowerCase().replace(/,/g, '').trim();
  const match = text.match(/(\d+(?:\.\d+)?)\s*([km])?/);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  if (match[2] === 'k') return Math.round(base * 1000);
  if (match[2] === 'm') return Math.round(base * 1000000);
  return Math.round(base);
}

function pickRankedPost(pool, topFraction = 0.75) {
  const ranked = pool
    .map((post) => ({ post, ranking: scoreCachedPost(post) }))
    .sort((a, b) => b.ranking.score - a.ranking.score);
  const topCount = Math.max(1, Math.ceil(ranked.length * topFraction));
  const topPool = ranked.slice(0, topCount);
  return {
    picked: topPool[Math.floor(Math.random() * topPool.length)],
    ranked,
    topCount,
  };
}

function summarizeCachedPostRisk(posts = []) {
  const ranked = posts.map((post) => ({ post, ranking: scoreCachedPost(post) }));
  const risky = ranked.filter(({ ranking }) => ranking.cachedRisk?.risky);
  const safe = ranked.length - risky.length;
  const riskyRatio = ranked.length ? Number((risky.length / ranked.length).toFixed(2)) : 0;
  const reasonCounts = new Map();
  for (const { ranking } of risky) {
    for (const reason of ranking.cachedRisk?.reasons || []) {
      reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
    }
  }

  return {
    total: ranked.length,
    safe,
    risky: risky.length,
    riskyRatio,
    topReasons: Array.from(reasonCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count })),
    topRisky: risky
      .sort((a, b) => (b.ranking.cachedRisk?.penalty || 0) - (a.ranking.cachedRisk?.penalty || 0))
      .slice(0, 5)
      .map(({ post, ranking }) => ({
        title: post.title,
        subreddit: post.subreddit,
        huntedAt: post.huntedAt,
        cachedRisk: ranking.cachedRisk,
      })),
  };
}

async function readActionLedger() {
  const ledgerPath = getActionLedgerPath();
  const content = await fs.readFile(ledgerPath, 'utf8').catch(() => '');
  const records = content.split(/\r?\n/).filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch (_error) {
      return null;
    }
  }).filter(Boolean);
  return { ledgerPath, records };
}

async function findActionRecord(predicate) {
  const { ledgerPath, records } = await readActionLedger();
  const record = records.find(predicate);
  return { ledgerPath, record };
}

async function findRecentCommentHashReuse(actor, commentHash, currentPostUrl, hours = getDuplicateCommentTextLookbackHours()) {
  if (!commentHash) return { ledgerPath: getActionLedgerPath(), record: null };
  if (hours <= 0) return { ledgerPath: getActionLedgerPath(), record: null, hours, disabled: true };
  const commentHashes = new Set(Array.isArray(commentHash) ? commentHash : [commentHash]);
  const { ledgerPath, records } = await readActionLedger();
  const cutoff = Date.now() - (hours * 60 * 60 * 1000);
  const now = Date.now();
  const resolvedReservationIds = getResolvedReservationIds(records);
  const normalizedPostUrl = normalizeRedditUrl(currentPostUrl);
  const record = records
    .filter((item) => item.actor === actor
      && isCommentCooldownBlockingRecord(item, now, resolvedReservationIds)
      && !(item.status === 'unverified' && item.verification && item.verification.found === false)
      && commentHashes.has(item.commentHash)
      && item.postUrl !== normalizedPostUrl)
    .filter((item) => {
      const time = new Date(item.recordedAt || 0).getTime();
      return Number.isFinite(time) && time >= cutoff;
    })
    .sort((a, b) => new Date(b.recordedAt || 0).getTime() - new Date(a.recordedAt || 0).getTime())[0] || null;
  return { ledgerPath, record, hours };
}

async function findRecentCommentInSubreddit(actor, postUrl, minutes = getCommentSubredditCooldownMinutes()) {
  const subreddit = getSubredditFromRedditUrl(postUrl);
  if (!subreddit || minutes <= 0) return { ledgerPath: getActionLedgerPath(), record: null, subreddit, minutes, disabled: minutes <= 0 };
  const { ledgerPath, records } = await readActionLedger();
  const cutoff = Date.now() - (minutes * 60 * 1000);
  const now = Date.now();
  const resolvedReservationIds = getResolvedReservationIds(records);
  const record = records
    .filter((item) => item.actor === actor
      && isCommentCooldownBlockingRecord(item, now, resolvedReservationIds)
      && ((item.subreddit || getSubredditFromRedditUrl(item.postUrl || '')) === subreddit)
      && normalizeRedditUrl(item.postUrl || '') !== normalizeRedditUrl(postUrl))
    .filter((item) => {
      const time = new Date(item.recordedAt || 0).getTime();
      return Number.isFinite(time) && time >= cutoff;
    })
    .sort((a, b) => new Date(b.recordedAt || 0).getTime() - new Date(a.recordedAt || 0).getTime())[0] || null;
  return { ledgerPath, record, subreddit, minutes };
}

async function appendActionRecord(record) {
  const ledgerPath = getActionLedgerPath();
  return withFileLock('action-ledger', async () => {
    await ensureDir(path.dirname(ledgerPath));
    const normalized = { recordedAt: new Date().toISOString(), ...record };
    await fs.appendFile(ledgerPath, `${JSON.stringify(normalized)}\n`, 'utf8');
    return { ledgerPath, record: normalized };
  });
}

async function reserveActionSlot(actor, action, details = {}) {
  const ledgerPath = getActionLedgerPath();
  return withFileLock('action-ledger', async () => {
    const policy = await checkActionPolicy(actor, action);
    if (!policy.allowed) return { allowed: false, ...policy };

    await ensureDir(path.dirname(ledgerPath));
    const reservation = {
      reservationId: crypto.randomUUID(),
      recordedAt: new Date().toISOString(),
      action,
      actor,
      status: 'actionReserved',
      ...details,
    };
    await fs.appendFile(ledgerPath, `${JSON.stringify(reservation)}\n`, 'utf8');
    return { allowed: true, ledgerPath, policy, reservation };
  });
}

function buildLedgerAudit(records, actor = '') {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const matching = records
    .filter((record) => !actor || record.actor === actor)
    .map((record) => ({ ...record, time: new Date(record.recordedAt || 0).getTime() }))
    .filter((record) => Number.isFinite(record.time));
  const today = matching.filter((record) => record.time >= dayStart.getTime());
  const byAction = {};
  const byStatus = {};
  const byActionStatus = {};
  const skipReasonsToday = {};
  for (const record of today) {
    const action = record.action || 'unknown';
    const status = record.status || 'unknown';
    byAction[action] = (byAction[action] || 0) + 1;
    byStatus[status] = (byStatus[status] || 0) + 1;
    byActionStatus[action] = byActionStatus[action] || {};
    byActionStatus[action][status] = (byActionStatus[action][status] || 0) + 1;
    if (/skipped/i.test(status) || status === 'failed' || status === 'unverified') {
      const reason = String(record.reason || status || 'unknown').slice(0, 160);
      skipReasonsToday[reason] = (skipReasonsToday[reason] || 0) + 1;
    }
  }

  const sortedMatching = matching.sort((a, b) => b.time - a.time);
  const recentSafetyEvents = sortedMatching
    .filter((record) => /skipped/i.test(record.status || '') || ['failed', 'unverified'].includes(record.status || ''))
    .slice(0, 10);
  const duplicateTextSkipsToday = today.filter((record) => record.action === 'comment' && record.status === 'duplicateTextSkipped');
  const recentDuplicateTextSkips = sortedMatching
    .filter((record) => record.action === 'comment' && record.status === 'duplicateTextSkipped')
    .slice(0, 10);
  const duplicateHashCounts = new Map();
  for (const record of duplicateTextSkipsToday) {
    const key = record.commentHash || 'unknown';
    duplicateHashCounts.set(key, (duplicateHashCounts.get(key) || 0) + 1);
  }
  const duplicateText = {
    skippedToday: duplicateTextSkipsToday.length,
    recent: recentDuplicateTextSkips,
    hashesToday: Array.from(duplicateHashCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([commentHash, count]) => ({ commentHash, count })),
  };
  const subredditCooldownSkipsToday = today.filter((record) => record.action === 'comment' && record.status === 'subredditCooldownSkipped');
  const recentSubredditCooldownSkips = sortedMatching
    .filter((record) => record.action === 'comment' && record.status === 'subredditCooldownSkipped')
    .slice(0, 10);
  const subredditCooldownCounts = new Map();
  for (const record of subredditCooldownSkipsToday) {
    const key = String(record.subreddit || getSubredditFromRedditUrl(record.postUrl || '') || 'unknown').toLowerCase();
    subredditCooldownCounts.set(key, (subredditCooldownCounts.get(key) || 0) + 1);
  }
  const subredditCooldown = {
    skippedToday: subredditCooldownSkipsToday.length,
    recent: recentSubredditCooldownSkips,
    subredditsToday: Array.from(subredditCooldownCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([subreddit, count]) => ({ subreddit, count })),
  };
  const commentQualitySkipsToday = today.filter((record) => record.action === 'comment' && record.status === 'qualitySkipped');
  const recentCommentQualitySkips = sortedMatching
    .filter((record) => record.action === 'comment' && record.status === 'qualitySkipped')
    .slice(0, 10);
  const qualityReasonCounts = new Map();
  for (const record of commentQualitySkipsToday) {
    const reasons = Array.isArray(record.quality?.reasons) && record.quality.reasons.length
      ? record.quality.reasons
      : [record.reason || 'qualitySkipped'];
    for (const reason of reasons) {
      const key = String(reason || 'unknown').slice(0, 160);
      qualityReasonCounts.set(key, (qualityReasonCounts.get(key) || 0) + 1);
    }
  }
  const commentQuality = {
    skippedToday: commentQualitySkipsToday.length,
    reasonsToday: Array.from(qualityReasonCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([reason, count]) => ({ reason, count })),
    recent: recentCommentQualitySkips,
  };

  return {
    matching,
    today,
    successfulToday: today.filter(isSuccessfulActionRecord),
    policySkippedToday: today.filter((record) => record.status === 'policySkipped'),
    byAction,
    byStatus,
    byActionStatus,
    skipReasonsToday,
    duplicateText,
    subredditCooldown,
    commentQuality,
    recent: sortedMatching.slice(0, 10),
    recentSafetyEvents,
  };
}

async function getActionLedgerSummary(params = {}) {
  const actor = normalizeActor(params.account);
  const { ledgerPath, records } = await readActionLedger();
  const audit = buildLedgerAudit(records, params.account ? actor : '');
  const activeReservations = getActiveReservationRecords(records, params.account ? actor : '');
  const reservationSummary = summarizeReservations(activeReservations);
  return {
    action: 'actionLedgerSummary',
    ledgerPath,
    account: params.account ? actor : 'all',
    totalRecords: audit.matching.length,
    todayRecords: audit.today.length,
    successfulToday: audit.successfulToday.length,
    policySkippedToday: audit.policySkippedToday.length,
    activeReservations: activeReservations.length,
    reservationSummary,
    byAction: audit.byAction,
    byStatus: audit.byStatus,
    byActionStatus: audit.byActionStatus,
    skipReasonsToday: audit.skipReasonsToday,
    duplicateText: {
      skippedToday: audit.duplicateText.skippedToday,
      hashesToday: audit.duplicateText.hashesToday,
      recent: audit.duplicateText.recent.map(({ time, ...record }) => record),
    },
    subredditCooldown: {
      skippedToday: audit.subredditCooldown.skippedToday,
      subredditsToday: audit.subredditCooldown.subredditsToday,
      recent: audit.subredditCooldown.recent.map(({ time, ...record }) => record),
    },
    commentQuality: {
      skippedToday: audit.commentQuality.skippedToday,
      reasonsToday: audit.commentQuality.reasonsToday,
      recent: audit.commentQuality.recent.map(({ time, ...record }) => record),
    },
    joinedSubreddits: Array.from(new Set(audit.matching
      .filter((record) => record.action === 'joinSubreddit' && ['joined', 'alreadyJoined'].includes(record.status) && record.subreddit)
      .map((record) => String(record.subreddit || '').replace(/^r\//i, '').toLowerCase())))
      .sort(),
    reservedSubreddits: Array.from(new Set(activeReservations
      .filter((record) => record.action === 'joinSubreddit' && record.subreddit)
      .map((record) => String(record.subreddit || '').replace(/^r\//i, '').toLowerCase())))
      .sort(),
    policies: {
      totalDailyActionCap: envNumber('REDDIT_BOT_TOTAL_DAILY_ACTION_CAP', DEFAULT_TOTAL_DAILY_ACTION_CAP),
      comment: getActionPolicy('comment'),
      voteComment: getActionPolicy('voteComment'),
      joinSubreddit: getActionPolicy('joinSubreddit'),
    },
    recent: audit.recent
      .map(({ time, ...record }) => record),
    recentSafetyEvents: audit.recentSafetyEvents
      .map(({ time, ...record }) => record),
    recentActiveReservations: activeReservations.slice(-10),
    collectedAt: new Date().toISOString(),
  };
}

async function canWriteDirectory(dir) {
  const testPath = path.join(dir, `.write-test-${process.pid}-${Date.now()}`);
  try {
    await ensureDir(dir);
    await fs.writeFile(testPath, 'ok', 'utf8');
    await fs.unlink(testPath).catch(() => undefined);
    return true;
  } catch (_error) {
    return false;
  }
}

function getHuntCacheAgeSummary(posts = []) {
  const times = posts
    .map((post) => new Date(post.huntedAt || 0).getTime())
    .filter((time) => Number.isFinite(time) && time > 0)
    .sort((a, b) => a - b);
  if (!times.length) {
    return { hasHuntTimestamps: false, newestHuntedAt: '', oldestHuntedAt: '', newestHuntAgeHours: null, oldestHuntAgeHours: null };
  }

  const now = Date.now();
  const oldest = times[0];
  const newest = times[times.length - 1];
  return {
    hasHuntTimestamps: true,
    newestHuntedAt: new Date(newest).toISOString(),
    oldestHuntedAt: new Date(oldest).toISOString(),
    newestHuntAgeHours: Number(((now - newest) / 36e5).toFixed(2)),
    oldestHuntAgeHours: Number(((now - oldest) / 36e5).toFixed(2)),
  };
}

async function getLockStatus() {
  const locksDir = path.join(DEFAULT_DATA_DIR, 'locks');
  const entries = await fs.readdir(locksDir, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  const staleMs = 30000;
  const locks = [];
  for (const entry of entries.filter((entry) => entry.isDirectory() && entry.name.endsWith('.lock'))) {
    const lockPath = path.join(locksDir, entry.name);
    const stat = await fs.stat(lockPath).catch(() => null);
    if (!stat) continue;
    const ageMs = now - stat.mtimeMs;
    locks.push({
      name: entry.name,
      path: lockPath,
      ageMs: Math.max(0, Math.round(ageMs)),
      stale: ageMs > staleMs,
    });
  }
  return { locksDir, activeLocks: locks, staleLocks: locks.filter((lock) => lock.stale) };
}

async function cleanupBotState() {
  const lockStatus = await getLockStatus();
  const removedLocks = [];
  for (const lock of lockStatus.staleLocks) {
    await fs.rm(lock.path, { recursive: true, force: true }).catch(() => undefined);
    removedLocks.push(lock);
  }

  const cacheDir = path.dirname(getHuntCachePath());
  const tempEntries = await fs.readdir(cacheDir, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  const tempTtlMs = 30 * 60 * 1000;
  const removedTempFiles = [];
  for (const entry of tempEntries.filter((entry) => entry.isFile() && /^\.last_post_hunt\.csv\..*\.tmp$/.test(entry.name))) {
    const filePath = path.join(cacheDir, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat || now - stat.mtimeMs < tempTtlMs) continue;
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    removedTempFiles.push({ path: filePath, ageMs: Math.max(0, Math.round(now - stat.mtimeMs)) });
  }

  return {
    action: 'cleanupBotState',
    removedLocks,
    removedTempFiles,
    remainingLocks: (await getLockStatus()).activeLocks,
    cleanedAt: new Date().toISOString(),
  };
}

async function getBotHealthCheck(params = {}) {
  const actor = normalizeActor(params.account);
  const cache = await readHuntCache();
  const ledger = await readActionLedger();
  const freshPosts = cache.posts.filter((post) => isFreshPost(post, DEFAULT_MAX_POST_AGE_HOURS));
  const cacheRisk = summarizeCachedPostRisk(freshPosts);
  const cacheAge = getHuntCacheAgeSummary(cache.posts);
  const ledgerAudit = buildLedgerAudit(ledger.records, actor);
  const activeReservations = getActiveReservationRecords(ledger.records, actor);
  const reservationSummary = summarizeReservations(activeReservations);
  const lockStatus = await getLockStatus();
  const malformedLedgerLines = await fs.readFile(ledger.ledgerPath, 'utf8')
    .then((content) => content.split(/\r?\n/).filter(Boolean).length - ledger.records.length)
    .catch(() => 0);
  const dataDirWritable = await canWriteDirectory(DEFAULT_DATA_DIR);
  const cacheDirWritable = await canWriteDirectory(path.dirname(cache.cachePath));
  const policy = {
    comment: await checkActionPolicy(actor, 'comment'),
    voteComment: await checkActionPolicy(actor, 'voteComment'),
    joinSubreddit: await checkActionPolicy(actor, 'joinSubreddit'),
  };
  const checks = {
    dataDirWritable,
    cacheDirWritable,
    cacheReadable: Array.isArray(cache.posts),
    cacheHasFreshPosts: freshPosts.length > 0,
    ledgerReadable: Array.isArray(ledger.records),
    ledgerParseClean: malformedLedgerLines === 0,
    noStaleLocks: lockStatus.staleLocks.length === 0,
    redditUsernameConfigured: Boolean(process.env.REDDIT_USERNAME),
    redditPasswordConfigured: Boolean(process.env.REDDIT_PASSWORD),
    browserCdpConfigured: Boolean(process.env.REDDIT_BOT_BROWSER_CDP_URL),
  };
  const warnings = [];
  if (!checks.dataDirWritable) warnings.push('Data directory is not writable.');
  if (!checks.cacheDirWritable) warnings.push('Cache directory is not writable.');
  if (!checks.cacheHasFreshPosts) warnings.push('No fresh cached posts are available. Run Hunt Posts before comment/vote sub-agents.');
  if (cacheRisk.total >= 5 && cacheRisk.riskyRatio >= 0.6) warnings.push(`${Math.round(cacheRisk.riskyRatio * 100)}% of fresh cached posts look risky from metadata. Refresh or broaden Hunt Posts queries.`);
  if (cache.posts.length > 0 && cacheAge.newestHuntAgeHours != null && cacheAge.newestHuntAgeHours > DEFAULT_MAX_POST_AGE_HOURS) warnings.push(`Newest hunt cache row is ${cacheAge.newestHuntAgeHours} hours old. Refresh Hunt Posts.`);
  if (cache.posts.length > 0 && !cacheAge.hasHuntTimestamps) warnings.push('Hunt cache rows do not include huntedAt timestamps. Refresh Hunt Posts to rebuild the cache schema.');
  if (!checks.ledgerParseClean) warnings.push(`${malformedLedgerLines} malformed ledger line(s) were ignored.`);
  if (!checks.noStaleLocks) warnings.push(`${lockStatus.staleLocks.length} stale lock(s) detected under the bot data directory.`);
  if (!checks.redditUsernameConfigured || !checks.redditPasswordConfigured) warnings.push('Reddit env login is not fully configured. Manual browser login may still work.');
  if (reservationSummary.active >= 3) warnings.push(`${reservationSummary.active} active live-action reservation(s) are still unresolved.`);
  if (ledgerAudit.duplicateText.skippedToday >= 2) warnings.push(`${ledgerAudit.duplicateText.skippedToday} duplicate comment text skip(s) happened today. Fallback drafting may be too repetitive.`);
  if (ledgerAudit.subredditCooldown.skippedToday >= 2) warnings.push(`${ledgerAudit.subredditCooldown.skippedToday} subreddit cooldown skip(s) happened today. Comment targeting may be too concentrated.`);
  if (ledgerAudit.commentQuality.skippedToday >= 2) warnings.push(`${ledgerAudit.commentQuality.skippedToday} comment quality skip(s) happened today. Draft prompts or fallback pools may need tuning.`);
  if (ledgerAudit.recentSafetyEvents.length >= 3) warnings.push(`${ledgerAudit.recentSafetyEvents.length} recent safety/failure events are present in the action ledger.`);

  return {
    action: 'botHealthCheck',
    ok: warnings.length === 0,
    warnings,
    paths: {
      dataDir: DEFAULT_DATA_DIR,
      cachePath: cache.cachePath,
      ledgerPath: ledger.ledgerPath,
    },
    checks,
    cache: {
      totalPosts: cache.posts.length,
      freshPosts: freshPosts.length,
      maxPostAgeHours: DEFAULT_MAX_POST_AGE_HOURS,
      risk: cacheRisk,
      ...cacheAge,
      topFreshCandidates: freshPosts.slice(0, 5).map((post) => ({ title: post.title, subreddit: post.subreddit, huntedAt: post.huntedAt, ranking: scoreCachedPost(post) })),
    },
    ledger: {
      totalRecords: ledger.records.length,
      malformedLines: malformedLedgerLines,
      activeReservations: activeReservations.length,
      reservationSummary,
      recentActiveReservations: activeReservations.slice(-5),
      todayRecords: ledgerAudit.today.length,
      successfulToday: ledgerAudit.successfulToday.length,
      byActionStatusToday: ledgerAudit.byActionStatus,
      skipReasonsToday: ledgerAudit.skipReasonsToday,
      duplicateText: {
        skippedToday: ledgerAudit.duplicateText.skippedToday,
        hashesToday: ledgerAudit.duplicateText.hashesToday,
        recent: ledgerAudit.duplicateText.recent.slice(0, 5).map(({ time, ...record }) => record),
      },
      subredditCooldown: {
        skippedToday: ledgerAudit.subredditCooldown.skippedToday,
        subredditsToday: ledgerAudit.subredditCooldown.subredditsToday,
        recent: ledgerAudit.subredditCooldown.recent.slice(0, 5).map(({ time, ...record }) => record),
      },
      commentQuality: {
        skippedToday: ledgerAudit.commentQuality.skippedToday,
        reasonsToday: ledgerAudit.commentQuality.reasonsToday,
        recent: ledgerAudit.commentQuality.recent.slice(0, 5).map(({ time, ...record }) => record),
      },
      recentSafetyEvents: ledgerAudit.recentSafetyEvents.slice(0, 5).map(({ time, ...record }) => record),
    },
    locks: lockStatus,
    policy,
    collectedAt: new Date().toISOString(),
  };
}

function csvEscape(value) {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

function cleanRedditText(value, author = '') {
  let text = String(value || '')
    .replace(/SML\.load\(\[[\s\S]*?\]\s*,\s*['"][\s\S]*?\);?/g, ' ')
    .replace(/SML\.load\([\s\S]*$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (author) {
    const escapedAuthor = author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`^${escapedAuthor}\\s*•\\s*[^;,.!?]{1,40}ago\\s*`, 'i'), '');
  }

  return text
    .replace(/^•\s*Edited\s+[^;,.!?]{1,40}ago\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRedditAgeHours(value) {
  const text = String(value || '').toLowerCase();
  const match = text.match(/(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|mo|month|months|y|yr|year|years)\b/);
  if (!match) return null;
  const count = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(count)) return null;
  if (unit.startsWith('m') && !unit.startsWith('mo')) return count / 60;
  if (unit.startsWith('h')) return count;
  if (unit.startsWith('d')) return count * 24;
  if (unit.startsWith('mo')) return count * 24 * 30;
  if (unit.startsWith('y')) return count * 24 * 365;
  return null;
}

function isFreshPost(post, maxAgeHours = DEFAULT_MAX_POST_AGE_HOURS) {
  if (!maxAgeHours || maxAgeHours <= 0) return true;
  if (post.createdAt) {
    const createdTime = new Date(post.createdAt).getTime();
    if (Number.isFinite(createdTime)) {
      return (Date.now() - createdTime) / 36e5 <= maxAgeHours;
    }
  }
  const ageHours = parseRedditAgeHours(post.ageText);
  if (ageHours != null) return ageHours <= maxAgeHours;
  if (post.huntedAt) {
    const huntedTime = new Date(post.huntedAt).getTime();
    if (Number.isFinite(huntedTime)) {
      return (Date.now() - huntedTime) / 36e5 <= maxAgeHours;
    }
  }
  return false;
}

function isValidCachedPost(post) {
  const urlSubreddit = getSubredditFromRedditUrl(post.url || '');
  const declaredSubreddit = String(post.subreddit || '').replace(/^r\//i, '').toLowerCase();
  if (urlSubreddit && declaredSubreddit && urlSubreddit !== declaredSubreddit) return false;
  return Boolean(post.url && post.title);
}

function toOldRedditUrl(value) {
  const url = new URL(value);
  if (url.hostname.endsWith('reddit.com')) url.hostname = 'old.reddit.com';
  return url.toString();
}

async function writeHuntCache(params, posts) {
  const cachePath = getHuntCachePath();
  return withFileLock('hunt-cache', async () => {
    await ensureDir(path.dirname(cachePath));
    const huntedAt = new Date().toISOString();
    const maxAgeHours = params.maxPostAgeHours ?? DEFAULT_MAX_POST_AGE_HOURS;
    const cacheMaxPosts = Math.max(1, Number(params.cacheMaxPosts || DEFAULT_HUNT_CACHE_MAX_POSTS));
    const existing = await readHuntCache().catch(() => ({ posts: [] }));
    const merged = new Map();

    for (const post of existing.posts.filter((post) => isFreshPost(post, maxAgeHours) && isValidCachedPost(post))) {
      merged.set(normalizeRedditUrl(post.url), post);
    }

    for (const post of posts) {
      if (!isValidCachedPost({ ...post, subreddit: params.subreddit || post.subreddit || '' })) continue;
      merged.set(normalizeRedditUrl(post.url), {
        ...post,
        huntedAt: post.huntedAt || huntedAt,
        query: params.query || post.query || '',
        subreddit: params.subreddit || post.subreddit || '',
        sort: params.sort || post.sort || '',
      });
    }

    const cachePosts = Array.from(merged.values())
      .filter((post) => isValidCachedPost(post) && isFreshPost(post, maxAgeHours))
      .sort((a, b) => new Date(b.huntedAt || 0).getTime() - new Date(a.huntedAt || 0).getTime())
      .slice(0, cacheMaxPosts);
    const lines = [
      ['huntedAt', 'query', 'subreddit', 'sort', 'title', 'url', 'createdAt', 'ageText', 'author', 'scoreText', 'commentsText'].join(','),
      ...cachePosts.map((post) => [
        post.huntedAt || huntedAt,
        post.query || params.query || '',
        post.subreddit || params.subreddit || '',
        post.sort || params.sort || '',
        post.title || '',
        post.url || '',
        post.createdAt || '',
        post.ageText || '',
        post.author || '',
        post.scoreText || post.score || '',
        post.commentsText || '',
      ].map(csvEscape).join(',')),
    ];
    await atomicWriteFile(cachePath, `${lines.join('\n')}\n`, 'utf8');
    return cachePath;
  });
}

async function readHuntCache() {
  const cachePath = getHuntCachePath();
  const content = await fs.readFile(cachePath, 'utf8').catch(() => '');
  const lines = content.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { cachePath, posts: [] };
  const headers = parseCsvLine(lines[0]);
  const posts = lines.slice(1).map((line) => {
    const cells = parseCsvLine(line);
    return Object.fromEntries(headers.map((header, index) => [header, cells[index] || '']));
  }).filter((post) => post.url && post.title);
  return { cachePath, posts };
}

function gaussianRandom(mean = 0, stdDev = 1) {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return mean + Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v) * stdDev;
}

function randomDelay(mean, stdDev, min, max) {
  return Math.max(min, Math.min(max, gaussianRandom(mean, stdDev)));
}

async function humanPause(page, mean = 1200, stdDev = 450, min = 250, max = 3500) {
  await page.waitForTimeout(randomDelay(mean, stdDev, min, max));
}

async function subtleMouseMove(page) {
  const viewport = page.viewportSize() || { width: 1366, height: 768 };
  const x = Math.floor(viewport.width * (0.15 + Math.random() * 0.7));
  const y = Math.floor(viewport.height * (0.18 + Math.random() * 0.65));
  await page.mouse.move(x, y, { steps: Math.floor(randomDelay(10, 4, 4, 20)) }).catch(() => {});
}

async function dismissRedditInterruptions(page) {
  const selectors = [
    'button:has-text("Not Now")',
    'button:has-text("Maybe Later")',
    'button:has-text("No Thanks")',
    'button:has-text("Continue")',
    'button:has-text("Accept")',
    'button[aria-label="Close"]',
    '[aria-label="Close"]',
    'shreddit-experience-tree button',
  ];

  let dismissed = 0;
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible({ timeout: 700 }).catch(() => false)) {
      await locator.click({ timeout: 1500 }).catch(() => {});
      dismissed += 1;
      await humanPause(page, 500, 150, 150, 1000);
    }
  }
  return dismissed;
}

async function recoverIfLost(page, expectedUrl, expectedUrlIncludes = []) {
  const currentUrl = page.url();
  const expected = [new URL(expectedUrl).pathname, ...expectedUrlIncludes].filter(Boolean);
  const isOnExpectedPage = currentUrl.includes('reddit.com') && expected.some((part) => currentUrl.includes(part));

  if (isOnExpectedPage) {
    return { recovered: false, fromUrl: currentUrl, toUrl: currentUrl };
  }

  await page.goto(expectedUrl, { waitUntil: 'domcontentloaded' });
  await humanPause(page, 1800, 600, 800, 4000);
  return { recovered: true, fromUrl: currentUrl, toUrl: page.url() };
}

async function naturalScrollSession(page, expectedUrl, scrollCount, options = {}) {
  const recoveries = [];
  let dismissedOverlays = 0;
  const count = Math.max(0, scrollCount);

  for (let i = 0; i < count; i++) {
    dismissedOverlays += await dismissRedditInterruptions(page);
    recoveries.push(await recoverIfLost(page, expectedUrl, options.expectedUrlIncludes || []));

    if (Math.random() < 0.45) await subtleMouseMove(page);

    const viewport = page.viewportSize() || { width: 1366, height: 768 };
    const direction = Math.random() < 0.08 ? -1 : 1;
    const distance = direction * Math.floor(viewport.height * (0.55 + Math.random() * 0.75));
    const steps = Math.max(4, Math.floor(Math.abs(distance) / 110) + Math.floor(Math.random() * 5));
    const stepSize = distance / steps;

    for (let step = 0; step < steps; step++) {
      const noise = (Math.random() - 0.5) * Math.abs(stepSize) * 0.45;
      await page.mouse.wheel(0, stepSize + noise);
      await page.waitForTimeout(randomDelay(80, 35, 25, 190));
    }

    if (Math.random() < 0.25) {
      await humanPause(page, 2200, 900, 900, 5500);
    } else {
      await humanPause(page, 1100, 450, 400, 2600);
    }
  }

  dismissedOverlays += await dismissRedditInterruptions(page);
  recoveries.push(await recoverIfLost(page, expectedUrl, options.expectedUrlIncludes || []));

  return {
    dismissedOverlays,
    recoveries: recoveries.filter((recovery) => recovery.recovered),
  };
}

async function launchRedditContext(options = {}) {
  const cdpUrl = process.env.REDDIT_BOT_BROWSER_CDP_URL;
  if (cdpUrl) {
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0] || await browser.newContext();
    const page = context.pages()[0] || await context.newPage();
    return { page, close: async () => {} };
  }

  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const userDataDir = path.join(dataDir, 'browser-profile');
  await ensureDir(userDataDir);

  const headless = options.headless ?? process.env.REDDIT_BOT_HEADLESS === 'true';
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/chromium-browser',
    viewport: { width: 1366, height: 768 },
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });

  const page = context.pages()[0] || await context.newPage();
  return { page, close: async () => context.close() };
}

async function waitForManualLogin(page, timeoutSeconds) {
  await page.goto('https://www.reddit.com/login/', { waitUntil: 'domcontentloaded' });
  await page.waitForURL((url) => !url.href.includes('/login'), { timeout: timeoutSeconds * 1000 });
  return { loggedIn: true, currentUrl: page.url() };
}

async function huntPosts(page, params) {
  const query = params.query;
  const subreddit = params.subreddit;
  const limit = params.limit;
  const sort = params.sort;
  const baseUrl = subreddit
    ? `https://www.reddit.com/r/${encodeURIComponent(subreddit.replace(/^r\//, ''))}/search/`
    : 'https://www.reddit.com/search/';
  const url = `${baseUrl}?q=${encodeURIComponent(query)}&sort=${encodeURIComponent(sort)}&t=day`;
  const login = await ensureRedditLoginFromEnv(page).catch((error) => ({
    attempted: true,
    loggedIn: false,
    error: error.message || String(error),
  }));

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (error) {
    return {
      query,
      subreddit,
      sort,
      count: 0,
      posts: [],
      skipped: true,
      reason: `Could not load Reddit search page: ${error.message || error}`,
      url,
      behavior: { dismissedOverlays: 0, recoveries: [] },
      login,
    };
  }
  await humanPause(page, 2500, 700, 1000, 5000);

  const behavior = params.antiDetectBehavior
    ? await naturalScrollSession(page, url, 2, { expectedUrlIncludes: ['/search/'] }).catch((error) => ({
      dismissedOverlays: 0,
      recoveries: [],
      error: error.message || String(error),
    }))
    : { dismissedOverlays: 0, recoveries: [] };

  let posts = await page.evaluate(({ max, expectedSubreddit }) => {
    const seen = new Set();
    const anchors = Array.from(document.querySelectorAll('a[href*="/comments/"]'));
    return anchors
      .map((anchor) => {
        const href = anchor.href;
        if (!href || seen.has(href)) return null;
        const parsed = new URL(href, window.location.href);
        const match = parsed.pathname.match(/^\/r\/([^/]+)\/comments\//i);
        if (!match) return null;
        if (expectedSubreddit && match[1].toLowerCase() !== expectedSubreddit) return null;
        seen.add(href);
        const container = anchor.closest('shreddit-post, article, faceplate-tracker, div[data-testid="post-container"]') || anchor.parentElement;
        const time = container?.querySelector('time[datetime]');
        const ageText = (time?.textContent || container?.querySelector('[slot="credit-bar"], [data-testid="post_author_link"]')?.textContent || '').replace(/\s+/g, ' ').trim();
        const title = (anchor.getAttribute('aria-label') || anchor.textContent || '').trim();
        const author = (
          container?.getAttribute('author') ||
          container?.querySelector('a[href^="/user/"], a[href*="/user/"], a[href^="/u/"], a[href*="/u/"]')?.textContent ||
          ''
        ).replace(/^u\//i, '').trim();
        const scoreText = (
          container?.getAttribute('score') ||
          container?.querySelector('[id*="vote-arrows"], [aria-label*="upvote" i], faceplate-number')?.textContent ||
          ''
        ).replace(/\s+/g, ' ').trim();
        const commentsText = (
          Array.from(container?.querySelectorAll('a[href*="/comments/"] span, a[href*="/comments/"], faceplate-number') || [])
            .map((element) => element.textContent || '')
            .find((text) => /comment/i.test(text)) ||
          ''
        ).replace(/\s+/g, ' ').trim();
        return { title, url: href, createdAt: time?.getAttribute('datetime') || '', ageText, author, scoreText, commentsText };
      })
      .filter((post) => post && post.title)
      .slice(0, max);
  }, { max: limit, expectedSubreddit: subreddit ? subreddit.replace(/^r\//, '').toLowerCase() : '' }).catch(() => []);

  const huntedAt = new Date().toISOString();
  posts = posts
    .map((post) => ({ ...post, huntedAt }))
    .filter((post) => isFreshPost(post, params.maxPostAgeHours));

  const cachePath = await writeHuntCache({ query, subreddit, sort, maxPostAgeHours: params.maxPostAgeHours }, posts).catch((err) => { fs.writeFile(path.join(DEFAULT_DATA_DIR, 'debug.log'), `[${new Date().toISOString()}] writeHuntCache ERR: ${err.message || err}\n`, { flag: 'a' }).catch(()=>{}); return undefined; });
  await fs.writeFile(path.join(DEFAULT_DATA_DIR, 'debug.log'), `[${new Date().toISOString()}] huntPosts done: q="${query}" sub="${subreddit}" count=${posts.length} cachePath=${cachePath || 'none'} loginOK=${login?.loggedIn}\n`, { flag: 'a' }).catch(()=>{});
  return { query, subreddit, sort, maxPostAgeHours: params.maxPostAgeHours, count: posts.length, posts, behavior, cachePath, login };
}

async function pickCachedPost(params = {}) {
  const { cachePath, posts } = await readHuntCache();
  const subreddit = String(params.subreddit || '').replace(/^r\//, '').toLowerCase();
  const actor = normalizeActor(params.account);
  const excludedAction = params.excludeLedgerAction || 'none';
  const voteDirection = params.voteDirection === 'down' ? 'down' : 'up';
  const candidates = subreddit
    ? posts.filter((post) => String(post.subreddit || '').replace(/^r\//, '').toLowerCase() === subreddit)
    : posts;
  const freshCandidates = candidates.filter((post) => isFreshPost(post, params.maxPostAgeHours));
  const freshPosts = posts.filter((post) => isFreshPost(post, params.maxPostAgeHours));
  const freshPool = freshCandidates.length ? freshCandidates : freshPosts;
  let pool = freshPool;
  let postsExcludedByLedger = 0;
  let postsExcludedByReservation = 0;
  let postsExcludedBySubredditCooldown = 0;
  let subredditsExcludedByCooldown = [];
  let postsExcludedByRisk = 0;
  let riskExcludedTop = [];

  if (excludedAction !== 'none') {
    const { ledgerPath, records } = await readActionLedger();
    const actedPostUrls = new Set(records
      .filter((record) => record.actor === actor && record.postUrl && record.status === 'verified')
      .filter((record) => excludedAction === 'any'
        || record.action === excludedAction)
      .filter((record) => excludedAction !== 'voteComment'
        || !record.voteDirection
        || record.voteDirection === voteDirection)
      .map((record) => record.postUrl));
    pool = freshPool.filter((post) => !actedPostUrls.has(normalizeRedditUrl(post.url)));
    postsExcludedByLedger = freshPool.length - pool.length;
    const reservedPostUrls = new Set(getActiveReservationRecords(records, actor)
      .filter((record) => record.postUrl)
      .filter((record) => excludedAction === 'any'
        || record.action === excludedAction)
      .filter((record) => excludedAction !== 'voteComment'
        || !record.voteDirection
        || record.voteDirection === voteDirection)
      .map((record) => record.postUrl));
    const afterReservationPool = pool.filter((post) => !reservedPostUrls.has(normalizeRedditUrl(post.url)));
    postsExcludedByReservation = pool.length - afterReservationPool.length;
    pool = afterReservationPool;
    if (excludedAction === 'comment') {
      const cooldownMinutes = getCommentSubredditCooldownMinutes();
      const cutoff = Date.now() - (cooldownMinutes * 60 * 1000);
      const now = Date.now();
      const resolvedReservationIds = getResolvedReservationIds(records);
      const coolingSubreddits = new Set(cooldownMinutes > 0
        ? records
          .filter((record) => record.actor === actor && isCommentCooldownBlockingRecord(record, now, resolvedReservationIds))
          .filter((record) => {
            const time = new Date(record.recordedAt || 0).getTime();
            return Number.isFinite(time) && time >= cutoff;
          })
          .map((record) => String(record.subreddit || getSubredditFromRedditUrl(record.postUrl || '')).toLowerCase())
          .filter(Boolean)
        : []);
      if (coolingSubreddits.size) {
        const afterSubredditCooldownPool = pool.filter((post) => !coolingSubreddits.has(String(post.subreddit || getSubredditFromRedditUrl(post.url || '')).replace(/^r\//i, '').toLowerCase()));
        postsExcludedBySubredditCooldown = pool.length - afterSubredditCooldownPool.length;
        subredditsExcludedByCooldown = Array.from(coolingSubreddits).sort();
        pool = afterSubredditCooldownPool;
      }
    }
    if (!pool.length && freshPool.length) {
      return {
        action: 'pickCachedPost',
        cachePath,
        ledgerPath,
        found: false,
        postsAvailable: freshPool.length,
        postsExcludedByLedger,
        postsExcludedByReservation,
        postsExcludedBySubredditCooldown,
        subredditsExcludedByCooldown,
        excludedAction,
        account: actor,
        reason: postsExcludedBySubredditCooldown
          ? 'Fresh cached posts exist, but all remaining candidates are in subreddits currently cooling down for comments.'
          : postsExcludedByReservation
            ? 'Fresh cached posts exist, but all were excluded by verified ledger records or active reservations.'
          : 'Fresh cached posts exist, but all were excluded by action ledger repeat-prevention.',
      };
    }
  }

  if (!pool.length) {
    return { action: 'pickCachedPost', cachePath, found: false, postsAvailable: 0, reason: 'No fresh cached posts available.' };
  }

  const riskScoredPool = pool.map((post) => ({ post, ranking: scoreCachedPost(post) }));
  riskExcludedTop = riskScoredPool
    .filter(({ ranking }) => ranking.cachedRisk?.risky)
    .slice(0, 5)
    .map(({ post, ranking }) => ({ title: post.title, url: post.url, subreddit: post.subreddit, cachedRisk: ranking.cachedRisk }));

  const rankedPick = pickRankedPost(pool);
  const picked = rankedPick.picked.post;
  const ranking = rankedPick.picked.ranking;
  return {
    action: 'pickCachedPost',
    cachePath,
    found: true,
    postsAvailable: pool.length,
    rankedTopCount: rankedPick.topCount,
    postsExcludedByLedger,
    postsExcludedByReservation,
    postsExcludedBySubredditCooldown,
    subredditsExcludedByCooldown,
    postsExcludedByRisk,
    riskExcludedTop,
    excludedAction,
    account: excludedAction === 'none' ? undefined : actor,
    postUrl: picked.url,
    postTitle: picked.title,
    subreddit: picked.subreddit,
    query: picked.query,
    author: picked.author,
    scoreText: picked.scoreText || picked.score,
    commentsText: picked.commentsText,
    huntedAt: picked.huntedAt,
    ranking,
    selectedPost: { ...picked, ranking },
    topCandidates: rankedPick.ranked.slice(0, 5).map(({ post, ranking }) => ({
      title: post.title,
      url: post.url,
      subreddit: post.subreddit,
      scoreText: post.scoreText || post.score,
      commentsText: post.commentsText,
      huntedAt: post.huntedAt,
      ranking,
    })),
  };
}

function parseSubredditList(value) {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim().replace(/^r\//, '').replace(/^\//, ''))
    .filter(Boolean);
}

async function ensureRedditLoginFromEnv(page) {
  const username = process.env.REDDIT_USERNAME;
  const password = process.env.REDDIT_PASSWORD;

  if (!username || !password) {
    return { attempted: false, loggedIn: false, reason: 'REDDIT_USERNAME or REDDIT_PASSWORD is not set' };
  }

  await page.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);

  const loginPromptVisible = await page
    .locator('a[href*="/login"], button:has-text("Log In"), a:has-text("Log In")')
    .first()
    .isVisible({ timeout: 3000 })
    .catch(() => false);

  if (!loginPromptVisible) {
    return { attempted: false, loggedIn: true };
  }

  await page.goto('https://www.reddit.com/login/', { waitUntil: 'domcontentloaded' });
  await page.locator('input[name="username"], input[autocomplete="username"]').first().fill(username, { timeout: 10000 });
  await page.locator('input[name="password"], input[type="password"]').first().fill(password, { timeout: 10000 });
  await page.locator('button[type="submit"], button:has-text("Log In")').first().click();
  await page.waitForTimeout(8000);

  const stillOnLogin = page.url().includes('/login');
  return { attempted: true, loggedIn: !stillOnLogin, currentUrl: page.url() };
}

async function scrollRandomSubreddit(page, params) {
  const subreddits = parseSubredditList(params.subreddits);
  if (subreddits.length === 0) {
    throw new Error('Add at least one subreddit.');
  }

  const subreddit = subreddits[Math.floor(Math.random() * subreddits.length)];
  const sortPath = params.sort === 'hot' ? '' : `${params.sort}/`;
  const url = `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/${sortPath}`;
  const login = params.useEnvLogin ? await ensureRedditLoginFromEnv(page) : { attempted: false };

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await humanPause(page, 2500, 700, 1000, 5000);

  const behavior = params.antiDetectBehavior
    ? await naturalScrollSession(page, url, params.scrollCount, { expectedUrlIncludes: [`/r/${subreddit}/`] })
    : { dismissedOverlays: 0, recoveries: [] };

  const posts = await page.evaluate((max) => {
    const seen = new Set();
    const candidates = Array.from(document.querySelectorAll('a[href*="/comments/"]'));

    return candidates
      .map((anchor) => {
        const url = anchor.href;
        if (!url || seen.has(url)) return null;
        seen.add(url);

        const post = anchor.closest('shreddit-post, article, div[data-testid="post-container"]') || anchor.parentElement;
        const title = (
          anchor.getAttribute('aria-label') ||
          anchor.textContent ||
          post?.querySelector('h1, h2, h3, [slot="title"]')?.textContent ||
          ''
        ).trim();

        const author = (
          post?.getAttribute('author') ||
          post?.querySelector('a[href^="/user/"], a[href*="/user/"]')?.textContent ||
          ''
        ).trim();

        const score = (
          post?.getAttribute('score') ||
          post?.querySelector('[id*="vote-arrows"], [aria-label*="upvote"]')?.textContent ||
          ''
        ).trim();

        const commentsText = (
          post?.querySelector('a[href*="/comments/"] span, faceplate-number')?.textContent ||
          ''
        ).trim();

        return { title, url, author, score, commentsText };
      })
      .filter((post) => post && post.title && post.url)
      .slice(0, max);
  }, params.limit);

  return {
    action: 'scrollRandomSubreddit',
    subreddit,
    sort: params.sort,
    login,
    url,
    scrolledTimes: params.scrollCount,
    behavior,
    count: posts.length,
    posts,
    collectedAt: new Date().toISOString(),
  };
}

async function discoverSubreddits(page, params) {
  const topic = params.topic.trim();
  if (!topic) throw new Error('Topic is required.');

  const url = `https://www.reddit.com/search/?q=${encodeURIComponent(topic)}&type=sr`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await humanPause(page, 3000, 800, 1200, 5500);

  const behavior = params.antiDetectBehavior
    ? await naturalScrollSession(page, url, 1, { expectedUrlIncludes: ['/search/'] })
    : { dismissedOverlays: 0, recoveries: [] };

  const subreddits = await page.evaluate((max) => {
    const seen = new Set();
    return Array.from(document.querySelectorAll('a[href^="/r/"], a[href*="reddit.com/r/"]'))
      .map((anchor) => {
        const href = anchor.getAttribute('href') || anchor.href || '';
        const match = href.match(/\/r\/([^/?#]+)/i);
        if (!match) return null;

        const subreddit = decodeURIComponent(match[1]).replace(/[^A-Za-z0-9_]/g, '');
        const key = subreddit.toLowerCase();
        if (!subreddit || seen.has(key)) return null;
        seen.add(key);

        const container = anchor.closest('search-telemetry-tracker, shreddit-subreddit, faceplate-tracker, div') || anchor.parentElement;
        const context = (container?.textContent || anchor.textContent || '').replace(/\s+/g, ' ').trim();
        return { subreddit, url: `https://www.reddit.com/r/${subreddit}/`, context: context.slice(0, 300) };
      })
      .filter(Boolean)
      .slice(0, max);
  }, params.limit);

  const rankedSubreddits = subreddits
    .map((candidate) => ({ ...candidate, ranking: scoreSubredditCandidate(candidate, topic) }))
    .sort((a, b) => b.ranking.score - a.ranking.score);

  return {
    action: 'discoverSubreddits',
    topic,
    count: rankedSubreddits.length,
    subreddits: rankedSubreddits,
    topCandidates: rankedSubreddits.slice(0, 5),
    behavior,
    collectedAt: new Date().toISOString(),
  };
}

async function joinSubreddit(page, params) {
  const subreddit = params.subreddit.trim().replace(/^r\//, '').replace(/^\//, '');
  if (!subreddit) throw new Error('Subreddit is required.');

  const actor = normalizeActor(params.account || params.username);
  const subredditKey = subreddit.toLowerCase();
  if (!params.dryRun && !params.reservation) {
    const previous = await findActionRecord((record) => record.action === 'joinSubreddit'
      && record.actor === actor
      && record.subreddit === subredditKey
      && ['joined', 'alreadyJoined'].includes(record.status));
    if (previous.record) {
      return {
        action: 'joinSubreddit',
        subreddit,
        dryRun: false,
        joined: false,
        skipped: true,
        reason: 'Subreddit join was already recorded for this account.',
        ledgerPath: previous.ledgerPath,
        previousAction: previous.record,
      };
    }
    const reservation = await reserveActionSlot(actor, 'joinSubreddit', { subreddit: subredditKey });
    if (!reservation.allowed) {
      const ledger = await appendActionRecord({ action: 'joinSubreddit', actor, subreddit: subredditKey, status: 'policySkipped', reason: reservation.reason, policy: reservation.policy });
      return {
        action: 'joinSubreddit',
        subreddit,
        dryRun: false,
        joined: false,
        skipped: true,
        reason: reservation.reason,
        policy: reservation.policy,
        ledgerPath: ledger.ledgerPath,
        ledgerRecord: ledger.record,
      };
    }
    params.reservation = reservation;
  }

  const login = params.useEnvLogin ? await ensureRedditLoginFromEnv(page) : { attempted: false };
  const url = `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);

  const alreadyJoined = await page
    .locator('button:has-text("Joined"), shreddit-join-button[subscribe-state="SUBSCRIBED"]')
    .first()
    .isVisible({ timeout: 3000 })
    .catch(() => false);

  if (params.dryRun || alreadyJoined) {
    const result = { action: 'joinSubreddit', subreddit, url, dryRun: params.dryRun, alreadyJoined, joined: alreadyJoined, login, reservation: params.reservation?.reservation };
    if (!params.dryRun && alreadyJoined) {
      const ledger = await appendActionRecord({ action: 'joinSubreddit', actor, subreddit: subredditKey, url, status: 'alreadyJoined', reservationId: params.reservation?.reservation?.reservationId });
      result.ledgerPath = ledger.ledgerPath;
      result.ledgerRecord = ledger.record;
    }
    return result;
  }

  const joinButton = page.locator('button:has-text("Join"), shreddit-join-button button').first();
  const clicked = await joinButton.click({ timeout: 8000 })
    .then(() => true)
    .catch(async () => joinButton.click({ timeout: 4000, force: true }).then(() => true).catch(() => false));

  if (!clicked) {
    const jsClicked = await joinButton.evaluate((button) => {
      button.scrollIntoView({ block: 'center', inline: 'center' });
      button.click();
      return true;
    }).catch(() => false);

    if (!jsClicked) {
      const result = {
        action: 'joinSubreddit',
        subreddit,
        url,
        dryRun: false,
        alreadyJoined: false,
        joined: false,
        login,
        reservation: params.reservation?.reservation,
        reason: 'Join button was visible but could not be clicked.',
      };
      const ledger = await appendActionRecord({ action: 'joinSubreddit', actor, subreddit: subredditKey, url, status: 'failed', reason: result.reason, reservationId: params.reservation?.reservation?.reservationId });
      result.ledgerPath = ledger.ledgerPath;
      result.ledgerRecord = ledger.record;
      return result;
    }
  }
  await page.waitForTimeout(2500);

  const joined = await page
    .locator('button:has-text("Joined"), shreddit-join-button[subscribe-state="SUBSCRIBED"]')
    .first()
    .isVisible({ timeout: 5000 })
    .catch(() => false);

  const result = { action: 'joinSubreddit', subreddit, url, dryRun: false, alreadyJoined: false, joined, login, reservation: params.reservation?.reservation, joinedAt: joined ? new Date().toISOString() : undefined };
  const ledger = await appendActionRecord({ action: 'joinSubreddit', actor, subreddit: subredditKey, url, status: joined ? 'joined' : 'failed', reservationId: params.reservation?.reservation?.reservationId });
  result.ledgerPath = ledger.ledgerPath;
  result.ledgerRecord = ledger.record;
  return result;
}

async function readPost(page, params) {
  if (!params.postUrl) throw new Error('Post URL is required.');

  await page.goto(params.postUrl, { waitUntil: 'domcontentloaded' });
  await humanPause(page, 2500, 700, 1000, 5000);
  await dismissRedditInterruptions(page);

  const post = await page.evaluate((maxComments) => {
    try {
    const title = (
      document.querySelector('shreddit-post h1, h1, [slot="title"]')?.textContent ||
      document.title ||
      ''
    ).replace(/\s+/g, ' ').trim();

    const postRoot = document.querySelector('shreddit-post, article') || document.body;
    const postTime = postRoot.querySelector('time[datetime]');
    const createdAt = postTime?.getAttribute('datetime') || '';
    const ageText = (postTime?.textContent || '').replace(/\s+/g, ' ').trim();
    const body = (
      postRoot.querySelector('[slot="text-body"], .md, [data-post-click-location="text-body"]')?.textContent ||
      postRoot.textContent ||
      ''
    ).replace(/\s+/g, ' ').trim().slice(0, 2500);
    const subreddit = (
      postRoot.getAttribute('subreddit-prefixed-name') ||
      postRoot.getAttribute('subreddit') ||
      document.querySelector('a[href^="/r/"], a[href*="/r/"]')?.textContent ||
      ''
    ).replace(/^r\//i, '').replace(/[^A-Za-z0-9_]/g, '').trim();
    const flair = (
      postRoot.querySelector('[slot="post-flair"], shreddit-post-flair, [data-testid*="post-flair"], [aria-label*="flair" i]')?.textContent ||
      ''
    ).replace(/\s+/g, ' ').trim().slice(0, 120);
    const author = (
      postRoot.getAttribute('author') ||
      postRoot.querySelector('a[href^="/user/"], a[href*="/user/"], [slot="author-name"], [data-testid="post_author_link"]')?.textContent ||
      ''
    ).replace(/^u\//i, '').replace(/\s+/g, ' ').trim();
    const pageText = document.body.textContent || '';
    const postText = postRoot.textContent || '';
    const locked = Boolean(
      postRoot.querySelector('[icon-name*="lock" i], [aria-label*="locked" i]') ||
      /this thread is archived|this post is locked|comments are locked/i.test(pageText)
    );
    const archived = /this thread is archived|new comments cannot be posted/i.test(pageText);
    const removed = /\b\[removed\]\b|\b\[deleted\]\b|sorry, this post was removed/i.test(postText || pageText);
    const nsfw = Boolean(
      postRoot.getAttribute('over-18') === 'true' ||
      postRoot.querySelector('[aria-label*="nsfw" i], [data-testid*="nsfw" i]') ||
      /\bnsfw\b|not safe for work/i.test(postText.slice(0, 1000))
    );

    const comments = Array.from(document.querySelectorAll('shreddit-comment, .comment'))
      .map((comment) => ({
        author: (comment.getAttribute('author') || comment.querySelector('a[href*="/user/"]')?.textContent || '').trim(),
        text: (comment.textContent || '').replace(/\s+/g, ' ').trim(),
      }))
      .filter((comment) => comment.text && !comment.text.toLowerCase().includes('advertisement'))
      .slice(0, maxComments);
    return { title, body, subreddit, flair, author, createdAt, ageText, locked, archived, removed, nsfw, comments };
    } catch (error) {
      return {
        title: (document.title || '').replace(/\s+/g, ' ').trim(),
        body: (document.body?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
        subreddit: '',
        flair: '',
        author: '',
        createdAt: '',
        ageText: '',
        locked: /this thread is archived|this post is locked|comments are locked/i.test(document.body?.textContent || ''),
        archived: /this thread is archived|new comments cannot be posted/i.test(document.body?.textContent || ''),
        removed: /\b\[removed\]\b|\b\[deleted\]\b|sorry, this post was removed/i.test(document.body?.textContent || ''),
        nsfw: /\bnsfw\b|not safe for work/i.test((document.body?.textContent || '').slice(0, 1000)),
        comments: [],
        extractionError: error?.message || String(error),
      };
    }
  }, params.commentLimit);

  const urlSubreddit = new URL(params.postUrl).pathname.match(/\/r\/([^/]+)/i)?.[1] || '';
  post.subreddit = post.subreddit || urlSubreddit;
  post.author = post.author || '';

  post.body = cleanRedditText(post.body).slice(0, 2500);
  post.comments = post.comments
    .map((comment) => ({
      author: comment.author,
      text: cleanRedditText(comment.text, comment.author).slice(0, 900),
    }))
    .filter((comment) => comment.text && !comment.text.toLowerCase().includes('advertisement'));
  const excludedContextUsername = normalizeRedditUsername(params.excludedContextUsername);
  const contextComments = excludedContextUsername
    ? post.comments.filter((comment) => normalizeRedditUsername(comment.author) !== excludedContextUsername)
    : post.comments;
  const excludedContextComments = post.comments.length - contextComments.length;
  const commentStyle = summarizeCommentStyle(contextComments);
  const replyTarget = pickReplyTarget(contextComments);
  const commentOpportunity = assessCommentOpportunity(post, params.excludedContextUsername);

  return {
    action: 'readPost',
    postUrl: params.postUrl,
    subreddit: post.subreddit,
    flair: post.flair,
    author: post.author,
    postAuthor: post.author,
    title: post.title,
    body: post.body,
    createdAt: post.createdAt,
    ageText: post.ageText,
    locked: post.locked,
    archived: post.archived,
    removed: post.removed,
    nsfw: post.nsfw,
    fresh: isFreshPost(post, params.maxPostAgeHours),
    maxPostAgeHours: params.maxPostAgeHours,
    comments: post.comments,
    contextCommentsUsed: contextComments.length,
    excludedContextUsername,
    excludedContextComments,
    commentStyle,
    replyTarget,
    commentOpportunity,
    readAt: new Date().toISOString(),
  };
}

async function openOldRedditReplyEditor(page, replyToCommentText = '') {
  const sample = cleanRedditText(replyToCommentText).slice(0, 120);
  if (!sample || sample.length < 20) return { attempted: false, opened: false, reason: 'No reply target sample provided.' };

  const opened = await page.evaluate((textSample) => {
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const sample = clean(textSample);
    const comments = Array.from(document.querySelectorAll('.comment'));
    for (const comment of comments) {
      const text = clean(comment.textContent || '');
      if (!text.includes(sample.slice(0, Math.min(80, sample.length)))) continue;
      const replyLink = comment.querySelector('a.bylink[data-event-action="reply"], .reply-button a')
        || Array.from(comment.querySelectorAll('a')).find((anchor) => clean(anchor.textContent) === 'reply');
      if (replyLink) {
        replyLink.scrollIntoView({ block: 'center', inline: 'center' });
        replyLink.click();
        return true;
      }
    }
    return false;
  }, sample).catch(() => false);

  if (!opened) return { attempted: true, opened: false, reason: 'Could not find a matching old Reddit reply link.' };
  await page.waitForTimeout(1500);
  return { attempted: true, opened: true, textSample: sample };
}

async function fillCommentDraft(page, commentBody, options = {}) {
  const diagnostics = await page.evaluate(() => ({
    faceplates: document.querySelectorAll('faceplate-textarea-input').length,
    composers: document.querySelectorAll('shreddit-composer').length,
    richTextboxes: document.querySelectorAll('shreddit-composer [contenteditable="true"][role="textbox"], [contenteditable="true"][aria-placeholder="Join the conversation"]').length,
  })).catch(() => ({}));

  const oldRedditTextareas = await page.locator('form.usertext textarea[name="text"], textarea[name="text"]').all();
  const orderedOldRedditTextareas = options.preferReply ? oldRedditTextareas.reverse() : oldRedditTextareas;
  for (const textarea of orderedOldRedditTextareas) {
    const box = await textarea.boundingBox().catch(() => null);
    if (!box || box.width < 100 || box.height < 30) continue;
    await textarea.scrollIntoViewIfNeeded().catch(() => undefined);
    await textarea.click({ timeout: 3000 }).catch(() => textarea.click({ force: true, timeout: 3000 })).catch(() => undefined);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => undefined);
    await page.keyboard.press('Backspace').catch(() => undefined);
    await textarea.fill(commentBody, { timeout: 5000 }).catch(async () => {
      await textarea.evaluate((element, text) => {
        element.value = text;
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      }, commentBody);
    });
    await page.waitForTimeout(250);
    const value = cleanRedditText(await textarea.inputValue().catch(() => ''));
    const intended = cleanRedditText(commentBody);
    const drafted = value === intended;
    return { drafted, method: drafted ? (options.preferReply ? 'oldRedditReplyTextarea' : 'oldRedditTextarea') : 'oldRedditTextareaMismatch', typedText: value.slice(0, 120), diagnostics };
  }

  const modernComposers = await page.locator('faceplate-textarea-input[placeholder="Join the conversation"], faceplate-textarea-input').all();
  for (const modernComposer of modernComposers) {
    const box = await modernComposer.boundingBox().catch(() => null);
    if (!box || box.width < 40 || box.height < 8) continue;
    await modernComposer.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.mouse.click(box.x + Math.min(box.width / 2, 120), box.y + Math.min(box.height / 2, 24));
    await page.waitForTimeout(1200);
    if (await page.locator('shreddit-composer div[slot="rte"][contenteditable="true"][data-lexical-editor="true"]').first().isVisible({ timeout: 2000 }).catch(() => false)) break;
  }

  const lexicalDraft = await page.evaluate((text) => {
    const editors = Array.from(document.querySelectorAll('shreddit-composer div[slot="rte"][contenteditable="true"][data-lexical-editor="true"], shreddit-composer div[contenteditable="true"][role="textbox"]'));
    const isVisible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const editor = editors.find(isVisible) || editors[editors.length - 1];
    if (!editor) return { attempted: false, typedText: '', editorCount: 0 };
    editor.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand('delete', false, null);
    const inserted = document.execCommand('insertText', false, text);
    if (!inserted || !(editor.innerText || editor.textContent || '').includes(text.slice(0, 20))) {
      editor.innerHTML = '';
      const paragraph = document.createElement('p');
      paragraph.className = 'first:mt-0 last:mb-0';
      paragraph.textContent = text;
      editor.appendChild(paragraph);
    }
    try {
      editor.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } catch (_error) {
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      attempted: true,
      typedText: editor.innerText || editor.textContent || '',
      editorCount: editors.length,
      visible: isVisible(editor),
      html: editor.outerHTML.slice(0, 500),
    };
  }, commentBody).catch((error) => ({ attempted: false, typedText: '', error: error.message || String(error) }));
  if (lexicalDraft.attempted) {
    const typedText = cleanRedditText(lexicalDraft.typedText);
    const drafted = typedText.toLowerCase().includes(cleanRedditText(commentBody).toLowerCase().slice(0, 60));
    if (drafted) return { drafted: true, method: 'lexicalDom', typedText: typedText.slice(0, 120), diagnostics: { ...diagnostics, lexicalDraft } };
  }

  const richTextbox = page.locator('shreddit-composer div[slot="rte"][contenteditable="true"][data-lexical-editor="true"], shreddit-composer [contenteditable="true"][role="textbox"]').first();
  if (await richTextbox.isVisible({ timeout: 5000 }).catch(() => false)) {
    await richTextbox.click();
    await richTextbox.fill(commentBody).catch(async () => {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => undefined);
      await page.keyboard.type(commentBody, { delay: 30 + Math.floor(Math.random() * 25) });
    });
    await page.waitForTimeout(500);
    let typedText = cleanRedditText(await richTextbox.evaluate((element) => element.innerText || element.textContent || '').catch(() => ''));
    let drafted = typedText.toLowerCase().includes(cleanRedditText(commentBody).toLowerCase().slice(0, 60));
    if (!drafted) {
      typedText = cleanRedditText(await richTextbox.evaluate((element, text) => {
        element.focus();
        document.execCommand('selectAll', false, null);
        const inserted = document.execCommand('insertText', false, text);
        if (!inserted) element.textContent = text;
        element.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
        element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return element.innerText || element.textContent || '';
      }, commentBody).catch(() => ''));
      drafted = typedText.toLowerCase().includes(cleanRedditText(commentBody).toLowerCase().slice(0, 60));
    }
    return { drafted, method: drafted ? 'richTextbox' : 'richTextboxFailed', typedText: typedText.slice(0, 120), diagnostics };
  }

  const textbox = page.locator('shreddit-composer').first().getByRole('textbox').first();
  if (await textbox.isVisible({ timeout: 2500 }).catch(() => false)) {
    await textbox.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => undefined);
    await page.keyboard.type(commentBody, { delay: 30 + Math.floor(Math.random() * 25) });
    await page.waitForTimeout(500);
    let typedText = cleanRedditText(await textbox.evaluate((element) => element.innerText || element.textContent || '').catch(() => ''));
    let drafted = typedText.toLowerCase().includes(cleanRedditText(commentBody).toLowerCase().slice(0, 60));
    if (!drafted) {
      typedText = cleanRedditText(await textbox.evaluate((element, text) => {
        element.focus();
        document.execCommand('selectAll', false, null);
        const inserted = document.execCommand('insertText', false, text);
        if (!inserted) element.textContent = text;
        element.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
        element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return element.innerText || element.textContent || '';
      }, commentBody).catch(() => ''));
      drafted = typedText.toLowerCase().includes(cleanRedditText(commentBody).toLowerCase().slice(0, 60));
    }
    return { drafted, method: drafted ? 'roleTextbox' : 'roleTextboxFailed', typedText: typedText.slice(0, 120), diagnostics };
  }

  if (diagnostics.faceplates || diagnostics.composers) {
    return { drafted: false, method: 'modernComposerNotFilled', typedText: '', diagnostics: { ...diagnostics, lexicalDraft } };
  }

  const textarea = page.locator('textarea[name="text"], textarea:not([name="g-recaptcha-response"]):not([placeholder="Join the conversation"])').first();
  if (await textarea.isVisible({ timeout: 3500 }).catch(() => false)) {
    await textarea.fill(commentBody);
    const value = cleanRedditText(await textarea.inputValue().catch(() => ''));
    const drafted = value.toLowerCase().includes(cleanRedditText(commentBody).toLowerCase().slice(0, 60));
    return { drafted, method: 'textarea', typedText: value.slice(0, 120), diagnostics };
  }

  return { drafted: false, method: 'none', diagnostics };
}

async function submitCommentDraft(page, options = {}) {
  const intendedText = cleanRedditText(options.commentBody || '');
  const filledTextareas = await page.locator('form.usertext textarea[name="text"], textarea[name="text"]').all();
  const orderedFilledTextareas = options.preferReply ? filledTextareas.reverse() : filledTextareas;
  for (const textarea of orderedFilledTextareas) {
    const value = cleanRedditText(await textarea.inputValue().catch(() => ''));
    if (!value || (intendedText && value !== intendedText)) continue;
    const form = textarea.locator('xpath=ancestor::form[1]');
    const scopedSubmit = form.locator('button.save, input[type="submit"], button:has-text("save")').first();
    if (await scopedSubmit.isVisible({ timeout: 1000 }).catch(() => false) && !await scopedSubmit.isDisabled().catch(() => true)) {
      await scopedSubmit.click().catch(async () => scopedSubmit.click({ force: true }));
      return { submitted: true, method: options.preferReply ? 'oldRedditReplyScopedSubmit' : 'oldRedditScopedSubmit' };
    }
  }

  const oldRedditSubmits = await page.locator('form.usertext button.save, form.usertext input[type="submit"], button:has-text("save")').all();
  const orderedOldRedditSubmits = options.preferReply ? oldRedditSubmits.reverse() : oldRedditSubmits;
  for (const oldRedditSubmit of orderedOldRedditSubmits) {
    if (await oldRedditSubmit.isVisible({ timeout: 1000 }).catch(() => false) && !await oldRedditSubmit.isDisabled().catch(() => true)) {
      await oldRedditSubmit.click().catch(async () => oldRedditSubmit.click({ force: true }));
      return { submitted: true, method: options.preferReply ? 'oldRedditReplySubmit' : 'oldRedditSubmit' };
    }
  }

  const scopedButtons = page.locator('shreddit-composer button:has-text("Comment"), shreddit-composer button:has-text("Reply"), shreddit-composer button[type="submit"]');
  for (const button of await scopedButtons.all()) {
    if (await button.isVisible().catch(() => false) && !await button.isDisabled().catch(() => true)) {
      await button.click().catch(async () => button.click({ force: true }));
      return { submitted: true, method: 'scopedComposerButton' };
    }
  }

  const composerBox = await page.locator('shreddit-composer').first().boundingBox().catch(() => null);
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
        const box = await button.boundingBox().catch(() => null);
        const nearComposer = !composerBox || !box || Math.abs((box.y + box.height / 2) - (composerBox.y + composerBox.height / 2)) < 260;
        if (!disabled) {
          if (!nearComposer) continue;
          await button.click().catch(async () => button.click({ force: true }));
          return { submitted: true, method: 'nearComposerButton' };
        }
      }
    }
  }

  return { submitted: false, method: 'none' };
}

async function findVisibleUserComment(page, username, commentBody = '') {
  const normalizedUser = normalizeRedditUsername(username);
  const normalizedBody = cleanRedditText(commentBody).toLowerCase();
  const bodySample = normalizedBody.slice(0, Math.min(80, normalizedBody.length));

  return page.evaluate(({ normalizedUser, bodySample }) => {
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const cleanUser = (value) => clean(value).replace(/^u\//i, '');
    const comments = Array.from(document.querySelectorAll('shreddit-comment, .comment'));
    for (const comment of comments) {
      const author = cleanUser(comment.getAttribute('author') || comment.querySelector('a[href*="/user/"], a[href*="/u/"]')?.textContent || '');
      const text = clean(comment.textContent || '');
      if (normalizedUser && author !== normalizedUser) continue;
      if (bodySample && !text.includes(bodySample)) continue;
      return { found: true, author, preview: text.slice(0, 240) };
    }
    return { found: false };
  }, { normalizedUser, bodySample }).catch(() => ({ found: false }));
}

async function findSimilarVisibleComment(page, commentBody = '') {
  const normalizedBody = cleanRedditText(commentBody).toLowerCase();
  if (normalizedBody.length < 12) return { found: false, reason: 'Comment body too short for similarity check.' };

  return page.evaluate((targetText) => {
    const stopwords = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'but', 'not', 'just', 'have', 'has', 'had', 'from', 'they', 'them', 'its', 'it', 'into', 'like', 'would', 'could', 'should']);
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const tokens = (value) => clean(value).split(/[^a-z0-9']+/).filter((token) => token.length > 2 && !stopwords.has(token));
    const targetTokens = new Set(tokens(targetText));
    if (targetTokens.size < 3) return { found: false, reason: 'Not enough meaningful target tokens.' };
    const target = clean(targetText);
    const targetSample = target.slice(0, Math.min(80, target.length));
    const comments = Array.from(document.querySelectorAll('shreddit-comment, .comment'));

    for (const comment of comments) {
      const text = clean(comment.textContent || '');
      if (!text || text.length < 8) continue;
      const exactish = targetSample.length >= 30 && text.includes(targetSample);
      const commentTokens = new Set(tokens(text));
      const overlap = Array.from(targetTokens).filter((token) => commentTokens.has(token)).length;
      const overlapRatio = overlap / Math.max(1, targetTokens.size);
      if (exactish || (targetTokens.size >= 4 && overlapRatio >= 0.82)) {
        const author = clean(comment.getAttribute('author') || comment.querySelector('a[href*="/user/"], a[href*="/u/"]')?.textContent || '');
        return { found: true, author, overlapRatio: Number(overlapRatio.toFixed(2)), exactish, preview: text.slice(0, 240) };
      }
    }

    return { found: false };
  }, normalizedBody).catch(() => ({ found: false }));
}

async function createPost(page, params) {
  const quality = validatePostDraft(params.title, params.body);
  if (!quality.ok) {
    return {
      dryRun: params.dryRun !== false,
      action: 'createPost',
      drafted: false,
      skipped: true,
      reason: 'Post draft failed node-level quality validation.',
      quality,
    };
  }

  const subreddit = params.subreddit.replace(/^r\//, '');
  const submitUrl = `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/submit/`;
  await page.goto(submitUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  if (params.dryRun) {
    return { dryRun: true, action: 'createPost', currentUrl: page.url(), quality };
  }

  await page.getByRole('textbox').first().fill(quality.title);
  await page.keyboard.press('Tab');
  await page.keyboard.type(quality.body || '', { delay: 20 });

  return { dryRun: false, action: 'createPost', currentUrl: page.url(), quality, note: 'Draft filled. Review browser before submitting.' };
}

async function commentOnPost(page, params) {
  const actor = normalizeActor(params.account || params.username);
  const postUrl = normalizeRedditUrl(params.postUrl);
  const subreddit = getSubredditFromRedditUrl(postUrl);
  if (!params.dryRun && !params.reservation) {
    const quality = validateCommentBody(params.commentBody, { replyToCommentText: params.replyToCommentText });
    if (!quality.ok) {
      const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'qualitySkipped', reason: 'Comment failed node-level quality validation.', quality, commentHash: hashCommentBody(params.commentBody) });
      return {
        dryRun: false,
        action: 'comment',
        submitted: false,
        verified: false,
        skipped: true,
        reason: 'Comment failed node-level quality validation.',
        quality,
        ledgerPath: ledger.ledgerPath,
        ledgerRecord: ledger.record,
      };
    }

    const commentHash = hashCommentBody(params.commentBody);
    const previous = await findActionRecord((record) => record.action === 'comment'
      && record.actor === actor
      && record.postUrl === postUrl
      && record.status === 'verified');
    if (previous.record) {
      return {
        dryRun: false,
        action: 'comment',
        submitted: false,
        verified: true,
        skipped: true,
        reason: 'Comment was already verified for this post and account.',
        ledgerPath: previous.ledgerPath,
        previousAction: previous.record,
      };
    }
    const repeated = await findRecentCommentHashReuse(actor, getCommentHashCandidates(params.commentBody), postUrl);
    if (repeated.record) {
      const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'duplicateTextSkipped', reason: 'Same comment text was recently used for this account on another post.', commentHash, duplicateTextLookbackHours: repeated.hours, previousAction: repeated.record });
      return {
        dryRun: false,
        action: 'comment',
        submitted: false,
        verified: false,
        skipped: true,
        reason: 'Same comment text was recently used for this account on another post.',
        ledgerPath: ledger.ledgerPath,
        ledgerRecord: ledger.record,
        previousAction: repeated.record,
      };
    }
    const subredditRecent = await findRecentCommentInSubreddit(actor, postUrl);
    if (subredditRecent.record) {
      const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'subredditCooldownSkipped', reason: 'A recent comment was already recorded in this subreddit for this account.', subredditCooldownMinutes: subredditRecent.minutes, previousAction: subredditRecent.record });
      return {
        dryRun: false,
        action: 'comment',
        submitted: false,
        verified: false,
        skipped: true,
        reason: 'A recent comment was already recorded in this subreddit for this account.',
        subreddit,
        subredditCooldownMinutes: subredditRecent.minutes,
        ledgerPath: ledger.ledgerPath,
        ledgerRecord: ledger.record,
        previousAction: subredditRecent.record,
      };
    }
    const reservation = await reserveActionSlot(actor, 'comment', { postUrl, subreddit, commentHash });
    if (!reservation.allowed) {
      const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'policySkipped', reason: reservation.reason, policy: reservation.policy, commentHash });
      return {
        dryRun: false,
        action: 'comment',
        submitted: false,
        verified: false,
        skipped: true,
        reason: reservation.reason,
        policy: reservation.policy,
        ledgerPath: ledger.ledgerPath,
        ledgerRecord: ledger.record,
      };
    }
    params.reservation = reservation;
  }

  const commentUrl = toOldRedditUrl(params.postUrl);
  await page.goto(commentUrl, { waitUntil: 'domcontentloaded' });
  await humanPause(page, 2500, 700, 1000, 5000);
  await dismissRedditInterruptions(page);

  if (!params.dryRun) {
    const ownVisible = await findVisibleUserComment(page, params.username, '');
    if (ownVisible.found) {
      const result = {
        dryRun: false,
        action: 'comment',
        currentUrl: page.url(),
        submitted: false,
        verified: true,
        skipped: true,
        ownVisibleComment: ownVisible,
        reservation: params.reservation?.reservation,
        reason: 'This account already has a visible comment on the post.',
      };
      const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, currentUrl: page.url(), status: 'ownCommentSkipped', reason: result.reason, commentHash: hashCommentBody(params.commentBody), ownVisibleComment: ownVisible, reservationId: params.reservation?.reservation?.reservationId });
      result.ledgerPath = ledger.ledgerPath;
      result.ledgerRecord = ledger.record;
      return result;
    }

    const duplicate = await findSimilarVisibleComment(page, params.commentBody);
    if (duplicate.found) {
      const result = {
        dryRun: false,
        action: 'comment',
        currentUrl: page.url(),
        submitted: false,
        verified: false,
        skipped: true,
        duplicate,
        reservation: params.reservation?.reservation,
        reason: 'A visible existing comment is too similar to the generated comment.',
      };
      const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, currentUrl: page.url(), status: 'duplicateSkipped', reason: result.reason, commentHash: hashCommentBody(params.commentBody), duplicate, reservationId: params.reservation?.reservation?.reservationId });
      result.ledgerPath = ledger.ledgerPath;
      result.ledgerRecord = ledger.record;
      return result;
    }
  }

  const replyEditor = await openOldRedditReplyEditor(page, params.replyToCommentText);
  const preferReply = Boolean(replyEditor.opened);

  if (params.dryRun) {
    const draft = await fillCommentDraft(page, params.commentBody, { preferReply });
    return { dryRun: true, action: 'comment', currentUrl: page.url(), drafted: draft.drafted, draft, replyEditor, commentMode: replyEditor.opened ? 'reply' : 'topLevel', note: draft.drafted ? 'Comment draft filled but not submitted.' : 'Could not find comment editor.' };
  }

  const draft = await fillCommentDraft(page, params.commentBody, { preferReply });
  if (!draft.drafted) {
    const result = { dryRun: false, action: 'comment', currentUrl: page.url(), submitted: false, verified: false, draft, replyEditor, commentMode: replyEditor.opened ? 'reply' : 'topLevel', reservation: params.reservation?.reservation, reason: 'Could not fill comment editor.' };
    const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, currentUrl: page.url(), status: 'failed', reason: result.reason, commentHash: hashCommentBody(params.commentBody), commentMode: result.commentMode, reservationId: params.reservation?.reservation?.reservationId });
    result.ledgerPath = ledger.ledgerPath;
    result.ledgerRecord = ledger.record;
    return result;
  }

  await humanPause(page, 1200, 500, 500, 3000);
  const submit = await submitCommentDraft(page, { preferReply, commentBody: params.commentBody });
  if (!submit.submitted) {
    const result = { dryRun: false, action: 'comment', currentUrl: page.url(), submitted: false, verified: false, draft, submit, replyEditor, commentMode: replyEditor.opened ? 'reply' : 'topLevel', reservation: params.reservation?.reservation, reason: 'Could not find enabled comment submit button.' };
    const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, currentUrl: page.url(), status: 'failed', reason: result.reason, commentHash: hashCommentBody(params.commentBody), commentMode: result.commentMode, submitMethod: submit.method, reservationId: params.reservation?.reservation?.reservationId });
    result.ledgerPath = ledger.ledgerPath;
    result.ledgerRecord = ledger.record;
    return result;
  }

  await humanPause(page, 3500, 1000, 1800, 7000);
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
  await humanPause(page, 2500, 700, 1000, 5000);

  const verification = await findVisibleUserComment(page, params.username, params.commentBody);
  const result = {
    dryRun: false,
    action: 'comment',
    currentUrl: page.url(),
    submitted: Boolean(verification.found),
    verified: Boolean(verification.found),
    verification,
    submit,
    replyEditor,
    reservation: params.reservation?.reservation,
    commentMode: replyEditor.opened ? 'reply' : 'topLevel',
    reason: verification.found ? undefined : 'Submit button clicked, but the comment was not found after reload.',
  };
  const ledger = await appendActionRecord({
    action: 'comment',
    actor,
    postUrl,
    subreddit,
    currentUrl: page.url(),
    status: verification.found ? 'verified' : 'unverified',
    commentHash: hashCommentBody(params.commentBody),
    commentMode: result.commentMode,
    submitMethod: submit.method,
    reservationId: params.reservation?.reservation?.reservationId,
    replyTargetSample: replyEditor.textSample,
    verification,
    reason: result.reason,
  });
  result.ledgerPath = ledger.ledgerPath;
  result.ledgerRecord = ledger.record;
  return result;
}

async function isVoteSelected(comment, direction) {
  const selectors = direction === 'down'
    ? ['button[downvote][aria-pressed="true"]', 'button[aria-label*="downvote" i][aria-pressed="true"]', '[noun*="downvote" i][aria-pressed="true"]', '.arrow.downmod']
    : ['button[upvote][aria-pressed="true"]', 'button[aria-label*="upvote" i][aria-pressed="true"]', '[noun*="upvote" i][aria-pressed="true"]', '.arrow.upmod'];

  for (const selector of selectors) {
    if (await comment.locator(selector).first().isVisible({ timeout: 500 }).catch(() => false)) return true;
  }

  return comment.evaluate((root, voteDirection) => {
    const terms = voteDirection === 'down' ? ['downvote', 'down vote'] : ['upvote', 'up vote'];
    const oldRedditSelected = voteDirection === 'down' ? '.arrow.downmod' : '.arrow.upmod';
    if (root.querySelector(oldRedditSelected)) return true;
    return Array.from(root.querySelectorAll('button,[role="button"],faceplate-tracker')).some((element) => {
      const label = [
        element.getAttribute('aria-label'),
        element.getAttribute('aria-pressed'),
        element.getAttribute('pressed'),
        element.getAttribute('action'),
        element.getAttribute('noun'),
        element.getAttribute('appearance'),
        element.className,
        element.querySelector('[icon-name]')?.getAttribute('icon-name'),
      ].filter(Boolean).join(' ').toLowerCase();
      return terms.some((term) => label.includes(term)) && /true|selected|active|upvoted|downvoted|text-action-(up|down)vote|upvote-fill|downvote-fill/.test(label);
    });
  }, direction).catch(() => false);
}

async function waitForVoteSelected(comment, direction, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isVoteSelected(comment, direction)) return true;
    await comment.page().waitForTimeout(500).catch(() => undefined);
  }
  return isVoteSelected(comment, direction);
}

async function getCommentAuthor(comment) {
  return comment.evaluate((root) => {
    const value = root.getAttribute('author')
      || root.querySelector('a[href*="/user/"], a[href*="/u/"]')?.textContent
      || '';
    return String(value || '').replace(/^u\//i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  }).catch(() => '');
}

function scoreVoteCommentCandidate(text, author) {
  const preview = cleanRedditText(text || '', author).replace(/\s+/g, ' ').trim();
  const lower = preview.toLowerCase();
  const words = preview.split(/\s+/).filter(Boolean).length;
  const reasons = [];
  let score = 0;

  if (!preview || words < 4) return { eligible: false, score: -20, reasons: ['too short'], preview };
  if (words > 180) { score -= 6; reasons.push('very long'); }
  if (/\b(automoderator|mod|moderator|bot)\b/i.test(author || '') || /\b(i am a bot|automoderator|beep boop)\b/.test(lower)) {
    return { eligible: false, score: -20, reasons: ['bot or moderator comment'], preview };
  }
  if (/^\s*(\[deleted\]|\[removed\]|deleted|removed)\s*$/i.test(preview)) return { eligible: false, score: -20, reasons: ['deleted or removed'], preview };
  if (/\b(advertisement|promoted|subscribe to|check out my|discount code)\b/.test(lower)) return { eligible: false, score: -20, reasons: ['promotional or ad-like'], preview };

  if (words >= 8 && words <= 70) { score += 5; reasons.push('focused length'); }
  if (preview.includes('?')) { score += 4; reasons.push('question'); }
  if (/\b(i tried|i use|for me|in my case|my setup|worked for me|from experience)\b/.test(lower)) { score += 4; reasons.push('personal experience'); }
  if (/\b(fix|issue|bug|error|works|broken|problem|because|depends)\b/.test(lower)) { score += 3; reasons.push('substantive detail'); }
  if (/\b(lol|lmao|haha|nice|same|this)\b/.test(lower) && words <= 8) { score -= 3; reasons.push('low-signal reaction'); }
  if (/\b(idiot|stupid|moron|trash|kill yourself)\b/.test(lower)) { score -= 8; reasons.push('toxic wording'); }

  return { eligible: score > -5, score, reasons: reasons.length ? reasons : ['neutral eligible comment'], preview };
}

async function voteRandomComment(page, params) {
  if (!params.postUrl) throw new Error('Post URL is required.');

  const direction = params.voteDirection === 'down' ? 'down' : 'up';
  const actor = normalizeActor(params.account || params.username);
  const excludedUsername = normalizeRedditUsername(params.excludedUsername);
  const postUrl = normalizeRedditUrl(params.postUrl);
  if (!params.dryRun) {
    const previous = await findActionRecord((record) => record.action === 'voteComment'
      && record.actor === actor
      && record.postUrl === postUrl
      && record.voteDirection === direction
      && record.status === 'verified');
    if (previous.record) {
      return {
        dryRun: false,
        action: 'voteComment',
        voteDirection: direction,
        voted: false,
        verified: true,
        skipped: true,
        reason: 'Vote was already verified for this post, direction, and account.',
        ledgerPath: previous.ledgerPath,
        previousAction: previous.record,
      };
    }
    const reservation = await reserveActionSlot(actor, 'voteComment', { postUrl, voteDirection: direction });
    if (!reservation.allowed) {
      const ledger = await appendActionRecord({ action: 'voteComment', actor, postUrl, voteDirection: direction, status: 'policySkipped', reason: reservation.reason, policy: reservation.policy });
      return {
        dryRun: false,
        action: 'voteComment',
        voteDirection: direction,
        voted: false,
        verified: false,
        skipped: true,
        reason: reservation.reason,
        policy: reservation.policy,
        ledgerPath: ledger.ledgerPath,
        ledgerRecord: ledger.record,
      };
    }
    params.reservation = reservation;
  }

  async function finishVote(result, status) {
    if (params.dryRun) return result;
    const ledger = await appendActionRecord({
      action: 'voteComment',
      actor,
      postUrl,
      voteDirection: direction,
      status,
      selectedIndex: result.selectedIndex,
      selectedScore: result.selectedScore,
      selectedReasons: result.selectedReasons,
      selectedAuthor: result.selectedAuthor,
      eligibleComments: result.eligibleComments,
      rejectedComments: result.rejectedComments,
      commentPreview: result.commentPreview,
      clickMethod: result.clickMethod,
      excludedUsername: result.excludedUsername,
      excludedOwnComments: result.excludedOwnComments,
      reservationId: params.reservation?.reservation?.reservationId,
      reservation: params.reservation?.reservation,
      reason: result.reason,
    });
    result.ledgerPath = ledger.ledgerPath;
    result.ledgerRecord = ledger.record;
    result.reservation = params.reservation?.reservation;
    return result;
  }

  await page.goto(params.postUrl, { waitUntil: 'domcontentloaded' });
  await humanPause(page, 2500, 700, 1000, 5000);
  await dismissRedditInterruptions(page);

  const comments = await page.locator('shreddit-comment, .comment').all();
  const candidates = [];
  let excludedOwnComments = 0;
  let rejectedComments = 0;
  for (const comment of comments.slice(0, 25)) {
    if (!await comment.isVisible().catch(() => false)) continue;
    const author = await getCommentAuthor(comment);
    if (excludedUsername && author === excludedUsername) {
      excludedOwnComments += 1;
      continue;
    }
    const rawText = await comment.textContent().catch(() => '');
    const scored = scoreVoteCommentCandidate(rawText, author);
    if (!scored.eligible) {
      rejectedComments += 1;
      continue;
    }
    candidates.push({ comment, author, rawText, ...scored });
  }

  if (!candidates.length) {
    const reason = excludedOwnComments || rejectedComments ? 'No eligible visible comments found after account and quality filters.' : 'No visible comments found.';
    return finishVote({ dryRun: params.dryRun, action: 'voteComment', currentUrl: page.url(), voted: false, excludedUsername, excludedOwnComments, eligibleComments: 0, rejectedComments, reason }, 'failed');
  }

  candidates.sort((a, b) => b.score - a.score);
  const topCandidates = candidates.slice(0, Math.min(5, candidates.length));
  const chosen = topCandidates[Math.floor(Math.random() * topCandidates.length)];
  const selectedIndex = candidates.indexOf(chosen);
  const selected = chosen.comment;
  await selected.scrollIntoViewIfNeeded().catch(() => undefined);
  const commentPreview = chosen.preview || cleanRedditText(await selected.textContent().catch(() => ''));
  const selectedScore = chosen.score;
  const selectedReasons = chosen.reasons;
  const selectedAuthor = chosen.author;
  const eligibleComments = candidates.length;

  if (params.dryRun) {
    return {
      dryRun: true,
      action: 'voteComment',
      currentUrl: page.url(),
      voteDirection: direction,
      selectedIndex,
      voted: false,
      excludedUsername,
      excludedOwnComments,
      eligibleComments,
      rejectedComments,
      selectedScore,
      selectedReasons,
      selectedAuthor,
      commentPreview: commentPreview.slice(0, 300),
      note: 'Dry run only. No vote clicked.',
    };
  }

  const selectors = direction === 'down'
    ? [
      '.arrow.down:not(.downmod)',
      'button[downvote]',
      'button[aria-label*="downvote" i]',
      'button[aria-label*="down vote" i]',
      'faceplate-tracker[noun*="downvote" i] button',
      'faceplate-tracker[action*="downvote" i] button',
      'button:has(svg[icon-name*="downvote" i])',
      'button:has([icon-name*="downvote" i])',
    ]
    : [
      '.arrow.up:not(.upmod)',
      'button[upvote]',
      'button[aria-label*="upvote" i]',
      'button[aria-label*="up vote" i]',
      'faceplate-tracker[noun*="upvote" i] button',
      'faceplate-tracker[action*="upvote" i] button',
      'button:has(svg[icon-name*="upvote" i])',
      'button:has([icon-name*="upvote" i])',
    ];

  for (const selector of selectors) {
    const button = selected.locator(selector).first();
    if (await button.isVisible({ timeout: 1500 }).catch(() => false)) {
      await button.click().catch(async () => button.click({ force: true }));
      await humanPause(page, 800, 250, 300, 2000);
      const verified = await waitForVoteSelected(selected, direction);
      return finishVote({
        dryRun: false,
        action: 'voteComment',
        currentUrl: page.url(),
        voteDirection: direction,
        selectedIndex,
        voted: verified,
        verified,
        excludedUsername,
        excludedOwnComments,
        eligibleComments,
        rejectedComments,
        selectedScore,
        selectedReasons,
        selectedAuthor,
        commentPreview: (commentPreview || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        clickMethod: 'selector',
        reason: verified ? undefined : 'Vote button clicked, but selected vote state was not verified.',
      }, verified ? 'verified' : 'unverified');
    }
  }

  const clickedByDomScan = await selected.evaluate((root, voteDirection) => {
    const patterns = voteDirection === 'down'
      ? ['downvote', 'down vote', 'down-vote']
      : ['upvote', 'up vote', 'up-vote'];

    const elements = Array.from(root.querySelectorAll('*'));
    for (const element of elements) {
      const text = [
        element.getAttribute('aria-label'),
        element.getAttribute('action'),
        element.getAttribute('noun'),
        element.getAttribute('name'),
        element.getAttribute('icon-name'),
        element.textContent,
      ].filter(Boolean).join(' ').toLowerCase();

      if (!patterns.some((pattern) => text.includes(pattern))) continue;

      const target = element.closest('button,[role="button"]') || element.querySelector('button,[role="button"]');
      if (target && !target.disabled) {
        target.click();
        return true;
      }
    }

    return false;
  }, direction).catch(() => false);

  if (clickedByDomScan) {
    await humanPause(page, 800, 250, 300, 2000);
    const verified = await waitForVoteSelected(selected, direction);
    return finishVote({
      dryRun: false,
      action: 'voteComment',
      currentUrl: page.url(),
      voteDirection: direction,
      selectedIndex,
      voted: verified,
      verified,
      excludedUsername,
      excludedOwnComments,
      eligibleComments,
      rejectedComments,
      selectedScore,
      selectedReasons,
      selectedAuthor,
      commentPreview: (commentPreview || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      clickMethod: 'domScan',
      reason: verified ? undefined : 'Vote button clicked by DOM scan, but selected vote state was not verified.',
    }, verified ? 'verified' : 'unverified');
  }

  const box = await selected.boundingBox().catch(() => null);
  if (box && box.width > 80 && box.height > 30) {
    const clickX = box.x + Math.min(28, Math.max(14, box.width * 0.04));
    const clickY = box.y + (direction === 'down'
      ? Math.min(58, Math.max(38, box.height * 0.18))
      : Math.min(30, Math.max(18, box.height * 0.08)));
    await page.mouse.move(clickX, clickY, { steps: 6 });
    await page.mouse.click(clickX, clickY);
    await humanPause(page, 800, 250, 300, 2000);
    const verified = await waitForVoteSelected(selected, direction);
    return finishVote({
      dryRun: false,
      action: 'voteComment',
      currentUrl: page.url(),
      voteDirection: direction,
      selectedIndex,
      voted: verified,
      verified,
      excludedUsername,
      excludedOwnComments,
      eligibleComments,
      rejectedComments,
      selectedScore,
      selectedReasons,
      selectedAuthor,
      commentPreview: (commentPreview || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      clickMethod: 'coordinateFallback',
      reason: verified ? undefined : 'Vote coordinate fallback clicked, but selected vote state was not verified.',
    }, verified ? 'verified' : 'unverified');
  }

  return finishVote({
    dryRun: false,
    action: 'voteComment',
    currentUrl: page.url(),
    voteDirection: direction,
    selectedIndex,
    voted: false,
    excludedUsername,
    excludedOwnComments,
    eligibleComments,
    rejectedComments,
    selectedScore,
    selectedReasons,
    selectedAuthor,
    reason: 'Could not find a visible vote button inside selected comment.',
  }, 'failed');
}

class RedditPlaywright {
  constructor() {
    this.description = {
      displayName: 'Reddit Playwright',
      name: 'redditPlaywright',
      icon: 'file:reddit.svg',
      group: ['transform'],
      version: 1,
      description: 'Run separated Reddit browser automation tasks from n8n.',
      defaults: {
        name: 'Reddit Playwright',
      },
      inputs: ['main'],
      outputs: ['main'],
      properties: [
        {
          displayName: 'Operation',
          name: 'operation',
          type: 'options',
          default: 'huntPosts',
          options: [
            { name: 'Manual Login', value: 'manualLogin' },
            { name: 'Action Ledger Summary', value: 'actionLedgerSummary' },
            { name: 'Bot Health Check', value: 'botHealthCheck' },
            { name: 'Cleanup Bot State', value: 'cleanupBotState' },
            { name: 'Hunt Posts', value: 'huntPosts' },
            { name: 'Pick Cached Post', value: 'pickCachedPost' },
            { name: 'Scroll Random Subreddit', value: 'scrollRandomSubreddit' },
            { name: 'Discover Subreddits', value: 'discoverSubreddits' },
            { name: 'Join Subreddit', value: 'joinSubreddit' },
            { name: 'Read Post', value: 'readPost' },
            { name: 'Create Post Draft', value: 'createPost' },
            { name: 'Create Comment Draft', value: 'comment' },
            { name: 'Vote Comment', value: 'voteComment' },
          ],
        },
        {
          displayName: 'Topic',
          name: 'topic',
          type: 'string',
          default: 'local AI tools',
          placeholder: 'local LLM inference, SaaS founders, AI coding tools',
          displayOptions: { show: { operation: ['discoverSubreddits'] } },
        },
        {
          displayName: 'Subreddits',
          name: 'subreddits',
          type: 'string',
          typeOptions: { rows: 5 },
          default: 'Entrepreneur\nSaaS\nstartups\nsmallbusiness\nSideProject',
          description: 'Comma-separated or newline-separated subreddit names. One is selected randomly each run.',
          displayOptions: { show: { operation: ['scrollRandomSubreddit'] } },
          required: true,
        },
        {
          displayName: 'Query',
          name: 'query',
          type: 'string',
          default: '',
          displayOptions: { show: { operation: ['huntPosts'] } },
          required: true,
        },
        {
          displayName: 'Subreddit',
          name: 'subreddit',
          type: 'string',
          default: '',
          placeholder: 'Entrepreneur or r/Entrepreneur',
          displayOptions: { show: { operation: ['huntPosts', 'pickCachedPost', 'createPost', 'joinSubreddit'] } },
        },
        {
          displayName: 'Sort',
          name: 'sort',
          type: 'options',
          default: 'new',
          displayOptions: { show: { operation: ['huntPosts', 'scrollRandomSubreddit'] } },
          options: [
            { name: 'Hot', value: 'hot' },
            { name: 'New', value: 'new' },
            { name: 'Relevance', value: 'relevance' },
            { name: 'Top', value: 'top' },
            { name: 'Rising', value: 'rising' },
          ],
        },
        {
          displayName: 'Scroll Count',
          name: 'scrollCount',
          type: 'number',
          default: 3,
          typeOptions: { minValue: 0, maxValue: 20 },
          displayOptions: { show: { operation: ['scrollRandomSubreddit'] } },
        },
        {
          displayName: 'Natural Browsing',
          name: 'antiDetectBehavior',
          type: 'boolean',
          default: true,
          description: 'Use human-like scroll rhythm, small mouse movement, overlay dismissal, and page recovery for browsing-style operations.',
          displayOptions: { show: { operation: ['huntPosts', 'scrollRandomSubreddit', 'discoverSubreddits'] } },
        },
        {
          displayName: 'Use Env Login',
          name: 'useEnvLogin',
          type: 'boolean',
          default: true,
          description: 'Use REDDIT_USERNAME and REDDIT_PASSWORD from the n8n container environment if Reddit shows a login prompt.',
          displayOptions: { show: { operation: ['scrollRandomSubreddit', 'joinSubreddit'] } },
        },
        {
          displayName: 'Limit',
          name: 'limit',
          type: 'number',
          default: 10,
          typeOptions: { minValue: 1, maxValue: 50 },
          displayOptions: { show: { operation: ['huntPosts', 'scrollRandomSubreddit', 'discoverSubreddits'] } },
        },
        {
          displayName: 'Max Post Age Hours',
          name: 'maxPostAgeHours',
          type: 'number',
          default: 48,
          description: 'Only pick/hunt/read posts this fresh. Set 0 to disable age filtering.',
          typeOptions: { minValue: 0, maxValue: 720 },
          displayOptions: { show: { operation: ['huntPosts', 'pickCachedPost', 'readPost'] } },
        },
        {
          displayName: 'Post URL',
          name: 'postUrl',
          type: 'string',
          default: '',
          displayOptions: { show: { operation: ['comment', 'readPost', 'voteComment'] } },
          required: true,
        },
        {
          displayName: 'Vote Direction',
          name: 'voteDirection',
          type: 'options',
          default: 'up',
          displayOptions: { show: { operation: ['pickCachedPost', 'voteComment'] } },
          options: [
            { name: 'Upvote', value: 'up' },
            { name: 'Downvote', value: 'down' },
          ],
        },
        {
          displayName: 'Exclude Ledger Action',
          name: 'excludeLedgerAction',
          type: 'options',
          default: 'none',
          description: 'When picking from cache, skip posts that already have a verified ledger record for this account.',
          displayOptions: { show: { operation: ['pickCachedPost'] } },
          options: [
            { name: 'None', value: 'none' },
            { name: 'Any Verified Post Action', value: 'any' },
            { name: 'Verified Comment', value: 'comment' },
            { name: 'Verified Vote Direction', value: 'voteComment' },
          ],
        },
        {
          displayName: 'Comment Limit',
          name: 'commentLimit',
          type: 'number',
          default: 8,
          typeOptions: { minValue: 0, maxValue: 50 },
          displayOptions: { show: { operation: ['readPost'] } },
        },
        {
          displayName: 'Excluded Context Username',
          name: 'excludedContextUsername',
          type: 'string',
          default: '',
          description: 'Optional username to exclude from thread style and reply-target analysis. Usually the bot account.',
          displayOptions: { show: { operation: ['readPost'] } },
        },
        {
          displayName: 'Title',
          name: 'title',
          type: 'string',
          default: '',
          displayOptions: { show: { operation: ['createPost'] } },
        },
        {
          displayName: 'Body',
          name: 'body',
          type: 'string',
          typeOptions: { rows: 5 },
          default: '',
          displayOptions: { show: { operation: ['createPost'] } },
        },
        {
          displayName: 'Comment Body',
          name: 'commentBody',
          type: 'string',
          typeOptions: { rows: 5 },
          default: '',
          displayOptions: { show: { operation: ['comment'] } },
        },
        {
          displayName: 'Reply To Comment Text',
          name: 'replyToCommentText',
          type: 'string',
          typeOptions: { rows: 3 },
          default: '',
          description: 'Optional existing comment text sample. On old Reddit, the node tries to open that comment reply box before drafting.',
          displayOptions: { show: { operation: ['comment'] } },
        },
        {
          displayName: 'Verification Username',
          name: 'verificationUsername',
          type: 'string',
          default: '',
          description: 'Your Reddit username. After a live comment the node reloads the post and looks for it to confirm the comment actually landed.',
          displayOptions: { show: { operation: ['comment'] } },
        },
        {
          displayName: 'Excluded Vote Username',
          name: 'excludedVoteUsername',
          type: 'string',
          default: '',
          description: 'Username whose visible comments should never be selected for comment voting. Usually the bot account.',
          displayOptions: { show: { operation: ['voteComment'] } },
        },
        {
          displayName: 'Ledger Account Key',
          name: 'ledgerAccount',
          type: 'string',
          default: 'default',
          description: 'Stable account label used for repeat prevention and audit records. Do not put passwords or tokens here.',
          displayOptions: { show: { operation: ['actionLedgerSummary', 'botHealthCheck', 'pickCachedPost', 'comment', 'joinSubreddit', 'voteComment'] } },
        },
        {
          displayName: 'Dry Run',
          name: 'dryRun',
          type: 'boolean',
          default: true,
          description: 'Keep enabled until selectors and account state are confirmed.',
          displayOptions: { show: { operation: ['createPost', 'comment', 'joinSubreddit', 'voteComment'] } },
        },
        {
          displayName: 'Manual Login Timeout Seconds',
          name: 'loginTimeoutSeconds',
          type: 'number',
          default: 300,
          displayOptions: { show: { operation: ['manualLogin'] } },
        },
      ],
    };
  }

  async execute() {
    const items = this.getInputData();
    const returnData = [];

    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const operation = this.getNodeParameter('operation', itemIndex);
      let browserSession;
      const getPage = async () => {
        if (!browserSession) browserSession = await launchRedditContext();
        return browserSession.page;
      };
      await fs.writeFile(path.join(DEFAULT_DATA_DIR, 'debug.log'), `[${new Date().toISOString()}] execute() start, operation="${operation}" itemIndex=${itemIndex}\n`, { flag: 'a' }).catch(()=>{});

      try {
        let result;
        if (operation === 'manualLogin') {
          const page = await getPage();
          result = await waitForManualLogin(page, this.getNodeParameter('loginTimeoutSeconds', itemIndex));
        } else if (operation === 'actionLedgerSummary') {
          result = await getActionLedgerSummary({
            account: this.getNodeParameter('ledgerAccount', itemIndex),
          });
        } else if (operation === 'botHealthCheck') {
          result = await getBotHealthCheck({
            account: this.getNodeParameter('ledgerAccount', itemIndex),
          });
        } else if (operation === 'cleanupBotState') {
          result = await cleanupBotState();
        } else if (operation === 'huntPosts') {
          await fs.writeFile(path.join(DEFAULT_DATA_DIR, 'debug.log'), `[${new Date().toISOString()}] huntPosts branch entered, params: q=${this.getNodeParameter('query', itemIndex)} sub=${this.getNodeParameter('subreddit', itemIndex)}\n`, { flag: 'a' }).catch(()=>{});
          const huntParams = {
            query: this.getNodeParameter('query', itemIndex),
            subreddit: this.getNodeParameter('subreddit', itemIndex),
            sort: this.getNodeParameter('sort', itemIndex),
            limit: this.getNodeParameter('limit', itemIndex),
            maxPostAgeHours: this.getNodeParameter('maxPostAgeHours', itemIndex),
            antiDetectBehavior: this.getNodeParameter('antiDetectBehavior', itemIndex),
          };
          const validation = validateHuntInput(huntParams);
          if (!validation.ok) {
            result = {
              action: 'huntPosts',
              skipped: true,
              browserStarted: false,
              query: validation.query,
              subreddit: validation.subreddit,
              reason: 'Hunt input failed node-level validation.',
              validation,
              count: 0,
              posts: [],
            };
          } else {
            const page = await getPage();
            result = await huntPosts(page, { ...huntParams, query: validation.query, subreddit: validation.subreddit });
          }
        } else if (operation === 'pickCachedPost') {
          result = await pickCachedPost({
            subreddit: this.getNodeParameter('subreddit', itemIndex),
            maxPostAgeHours: this.getNodeParameter('maxPostAgeHours', itemIndex),
            excludeLedgerAction: this.getNodeParameter('excludeLedgerAction', itemIndex),
            voteDirection: this.getNodeParameter('voteDirection', itemIndex),
            account: this.getNodeParameter('ledgerAccount', itemIndex),
          });
        } else if (operation === 'scrollRandomSubreddit') {
          const scrollParams = {
            subreddits: this.getNodeParameter('subreddits', itemIndex),
            sort: this.getNodeParameter('sort', itemIndex),
            scrollCount: this.getNodeParameter('scrollCount', itemIndex),
            limit: this.getNodeParameter('limit', itemIndex),
            useEnvLogin: this.getNodeParameter('useEnvLogin', itemIndex),
            antiDetectBehavior: this.getNodeParameter('antiDetectBehavior', itemIndex),
          };
          const validation = validateSubredditList(scrollParams.subreddits);
          if (!validation.ok) {
            result = {
              action: 'scrollRandomSubreddit',
              skipped: true,
              browserStarted: false,
              reason: 'Subreddit list failed node-level validation.',
              validation,
              count: 0,
              posts: [],
            };
          } else {
            const page = await getPage();
            result = await scrollRandomSubreddit(page, { ...scrollParams, subreddits: validation.subreddits.join('\n') });
            result.rejectedSubreddits = validation.rejected;
          }
        } else if (operation === 'discoverSubreddits') {
          const discoverParams = {
            topic: this.getNodeParameter('topic', itemIndex),
            limit: this.getNodeParameter('limit', itemIndex),
            antiDetectBehavior: this.getNodeParameter('antiDetectBehavior', itemIndex),
          };
          const validation = validateDiscoveryTopic(discoverParams.topic);
          if (!validation.ok) {
            result = {
              action: 'discoverSubreddits',
              skipped: true,
              browserStarted: false,
              reason: 'Discovery topic failed node-level validation.',
              validation,
            };
          } else {
            const page = await getPage();
            result = await discoverSubreddits(page, { ...discoverParams, topic: validation.topic });
          }
        } else if (operation === 'joinSubreddit') {
          const joinParams = {
            subreddit: this.getNodeParameter('subreddit', itemIndex),
            dryRun: this.getNodeParameter('dryRun', itemIndex),
            useEnvLogin: this.getNodeParameter('useEnvLogin', itemIndex),
            account: this.getNodeParameter('ledgerAccount', itemIndex),
          };
          const validation = validateSubredditName(joinParams.subreddit);
          if (!validation.ok) {
            result = {
              action: 'joinSubreddit',
              dryRun: joinParams.dryRun !== false,
              joined: false,
              skipped: true,
              browserStarted: false,
              reason: 'Subreddit failed node-level validation.',
              validation,
            };
            if (!joinParams.dryRun) {
              const ledger = await appendActionRecord({
                action: 'joinSubreddit',
                actor: normalizeActor(joinParams.account),
                subreddit: validation.normalized || String(joinParams.subreddit || '').toLowerCase(),
                status: 'invalidInputSkipped',
                reason: result.reason,
                validation,
              });
              result.ledgerPath = ledger.ledgerPath;
              result.ledgerRecord = ledger.record;
            }
          } else {
            const actor = normalizeActor(joinParams.account);
            const subredditKey = validation.normalized;
            if (!joinParams.dryRun) {
              const previous = await findActionRecord((record) => record.action === 'joinSubreddit'
                && record.actor === actor
                && record.subreddit === subredditKey
                && ['joined', 'alreadyJoined'].includes(record.status));
              if (previous.record) {
                result = {
                  action: 'joinSubreddit',
                  subreddit: validation.subreddit,
                  dryRun: false,
                  joined: false,
                  skipped: true,
                  browserStarted: false,
                  reason: 'Subreddit join was already recorded for this account.',
                  ledgerPath: previous.ledgerPath,
                  previousAction: previous.record,
                };
              } else {
                const reservation = await reserveActionSlot(actor, 'joinSubreddit', { subreddit: subredditKey });
                if (!reservation.allowed) {
                  const ledger = await appendActionRecord({ action: 'joinSubreddit', actor, subreddit: subredditKey, status: 'policySkipped', reason: reservation.reason, policy: reservation.policy });
                  result = {
                    action: 'joinSubreddit',
                    subreddit: validation.subreddit,
                    dryRun: false,
                    joined: false,
                    skipped: true,
                    browserStarted: false,
                    reason: reservation.reason,
                    policy: reservation.policy,
                    ledgerPath: ledger.ledgerPath,
                    ledgerRecord: ledger.record,
                  };
                } else {
                  const page = await getPage();
                  result = await joinSubreddit(page, { ...joinParams, subreddit: validation.subreddit, reservation });
                }
              }
            } else {
              const page = await getPage();
              result = await joinSubreddit(page, { ...joinParams, subreddit: validation.subreddit });
            }
          }
        } else if (operation === 'readPost') {
          const readParams = {
            postUrl: this.getNodeParameter('postUrl', itemIndex),
            commentLimit: this.getNodeParameter('commentLimit', itemIndex),
            excludedContextUsername: this.getNodeParameter('excludedContextUsername', itemIndex),
            maxPostAgeHours: this.getNodeParameter('maxPostAgeHours', itemIndex),
          };
          const urlValidation = validateRedditPostUrl(readParams.postUrl);
          if (!urlValidation.ok) {
            result = { action: 'readPost', skipped: true, browserStarted: false, reason: 'Post URL failed node-level validation.', validation: urlValidation };
          } else {
            const page = await getPage();
            result = await readPost(page, { ...readParams, postUrl: urlValidation.url });
          }
        } else if (operation === 'createPost') {
          const postParams = {
            subreddit: this.getNodeParameter('subreddit', itemIndex),
            title: this.getNodeParameter('title', itemIndex),
            body: this.getNodeParameter('body', itemIndex),
            dryRun: this.getNodeParameter('dryRun', itemIndex),
          };
          const quality = validatePostDraft(postParams.title, postParams.body);
          const subredditValidation = validateSubredditName(postParams.subreddit);
          if (!subredditValidation.ok) {
            result = {
              dryRun: postParams.dryRun !== false,
              action: 'createPost',
              drafted: false,
              skipped: true,
              browserStarted: false,
              reason: 'Subreddit failed node-level validation.',
              validation: subredditValidation,
            };
          } else if (!quality.ok) {
            result = {
              dryRun: postParams.dryRun !== false,
              action: 'createPost',
              drafted: false,
              skipped: true,
              browserStarted: false,
              reason: 'Post draft failed node-level quality validation.',
              quality,
            };
          } else {
            const page = await getPage();
            result = await createPost(page, { ...postParams, subreddit: subredditValidation.subreddit });
          }
        } else if (operation === 'comment') {
          const commentParams = {
            postUrl: this.getNodeParameter('postUrl', itemIndex),
            commentBody: this.getNodeParameter('commentBody', itemIndex),
            replyToCommentText: this.getNodeParameter('replyToCommentText', itemIndex),
            dryRun: this.getNodeParameter('dryRun', itemIndex),
            username: this.getNodeParameter('verificationUsername', itemIndex),
            account: this.getNodeParameter('ledgerAccount', itemIndex),
          };
          const urlValidation = validateRedditPostUrl(commentParams.postUrl);
          if (!urlValidation.ok) {
            result = {
              dryRun: commentParams.dryRun !== false,
              action: 'comment',
              submitted: false,
              verified: false,
              skipped: true,
              browserStarted: false,
              reason: 'Post URL failed node-level validation.',
              validation: urlValidation,
            };
            if (!commentParams.dryRun) {
              const ledger = await appendActionRecord({
                action: 'comment',
                actor: normalizeActor(commentParams.account || commentParams.username),
                postUrl: urlValidation.url,
                status: 'invalidInputSkipped',
                reason: result.reason,
                validation: urlValidation,
                commentHash: hashCommentBody(commentParams.commentBody),
              });
              result.ledgerPath = ledger.ledgerPath;
              result.ledgerRecord = ledger.record;
            }
          } else {
            commentParams.postUrl = urlValidation.url;
          const quality = validateCommentBody(commentParams.commentBody, { replyToCommentText: commentParams.replyToCommentText });
          if (!quality.ok) {
            result = {
              dryRun: commentParams.dryRun !== false,
              action: 'comment',
              submitted: false,
              verified: false,
              skipped: true,
              browserStarted: false,
              reason: 'Comment failed node-level quality validation.',
              quality,
            };
            if (!commentParams.dryRun) {
              const ledger = await appendActionRecord({
                action: 'comment',
                actor: normalizeActor(commentParams.account || commentParams.username),
                postUrl: normalizeRedditUrl(commentParams.postUrl),
                status: 'qualitySkipped',
                reason: result.reason,
                quality,
                commentHash: hashCommentBody(commentParams.commentBody),
              });
              result.ledgerPath = ledger.ledgerPath;
              result.ledgerRecord = ledger.record;
            }
          } else if (!commentParams.dryRun) {
            const actor = normalizeActor(commentParams.account || commentParams.username);
            const postUrl = normalizeRedditUrl(commentParams.postUrl);
            const subreddit = getSubredditFromRedditUrl(postUrl);
            const commentHash = hashCommentBody(commentParams.commentBody);
            const previous = await findActionRecord((record) => record.action === 'comment'
              && record.actor === actor
              && record.postUrl === postUrl
              && record.status === 'verified');
            if (previous.record) {
              result = {
                dryRun: false,
                action: 'comment',
                submitted: false,
                verified: true,
                skipped: true,
                browserStarted: false,
                reason: 'Comment was already verified for this post and account.',
                ledgerPath: previous.ledgerPath,
                previousAction: previous.record,
              };
            } else {
              const repeated = await findRecentCommentHashReuse(actor, getCommentHashCandidates(commentParams.commentBody), postUrl);
              if (repeated.record) {
                const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'duplicateTextSkipped', reason: 'Same comment text was recently used for this account on another post.', commentHash, duplicateTextLookbackHours: repeated.hours, previousAction: repeated.record });
                result = {
                  dryRun: false,
                  action: 'comment',
                  submitted: false,
                  verified: false,
                  skipped: true,
                  browserStarted: false,
                  reason: 'Same comment text was recently used for this account on another post.',
                  ledgerPath: ledger.ledgerPath,
                  ledgerRecord: ledger.record,
                  previousAction: repeated.record,
                };
              } else {
              const subredditRecent = await findRecentCommentInSubreddit(actor, postUrl);
              if (subredditRecent.record) {
                const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'subredditCooldownSkipped', reason: 'A recent comment was already recorded in this subreddit for this account.', subredditCooldownMinutes: subredditRecent.minutes, previousAction: subredditRecent.record });
                result = {
                  dryRun: false,
                  action: 'comment',
                  submitted: false,
                  verified: false,
                  skipped: true,
                  browserStarted: false,
                  reason: 'A recent comment was already recorded in this subreddit for this account.',
                  subreddit,
                  subredditCooldownMinutes: subredditRecent.minutes,
                  ledgerPath: ledger.ledgerPath,
                  ledgerRecord: ledger.record,
                  previousAction: subredditRecent.record,
                };
              } else {
              const reservation = await reserveActionSlot(actor, 'comment', { postUrl, subreddit, commentHash });
              if (!reservation.allowed) {
                const ledger = await appendActionRecord({ action: 'comment', actor, postUrl, subreddit, status: 'policySkipped', reason: reservation.reason, policy: reservation.policy, commentHash });
                result = {
                  dryRun: false,
                  action: 'comment',
                  submitted: false,
                  verified: false,
                  skipped: true,
                  browserStarted: false,
                  reason: reservation.reason,
                  policy: reservation.policy,
                  ledgerPath: ledger.ledgerPath,
                  ledgerRecord: ledger.record,
                };
              } else {
                const page = await getPage();
                result = await commentOnPost(page, { ...commentParams, reservation });
              }
              }
              }
            }
          } else {
            const page = await getPage();
            result = await commentOnPost(page, commentParams);
          }
          }
        } else if (operation === 'voteComment') {
          const voteParams = {
            postUrl: this.getNodeParameter('postUrl', itemIndex),
            voteDirection: this.getNodeParameter('voteDirection', itemIndex),
            dryRun: this.getNodeParameter('dryRun', itemIndex),
            account: this.getNodeParameter('ledgerAccount', itemIndex),
            excludedUsername: this.getNodeParameter('excludedVoteUsername', itemIndex),
          };
          const urlValidation = validateRedditPostUrl(voteParams.postUrl);
          if (!urlValidation.ok) {
            result = { dryRun: voteParams.dryRun !== false, action: 'voteComment', voted: false, skipped: true, browserStarted: false, reason: 'Post URL failed node-level validation.', validation: urlValidation };
            if (!voteParams.dryRun) {
              const direction = voteParams.voteDirection === 'down' ? 'down' : 'up';
              const ledger = await appendActionRecord({
                action: 'voteComment',
                actor: normalizeActor(voteParams.account),
                postUrl: urlValidation.url,
                voteDirection: direction,
                status: 'invalidInputSkipped',
                reason: result.reason,
                validation: urlValidation,
              });
              result.ledgerPath = ledger.ledgerPath;
              result.ledgerRecord = ledger.record;
            }
          } else {
            const page = await getPage();
            result = await voteRandomComment(page, { ...voteParams, postUrl: urlValidation.url });
          }
        } else {
          throw new Error(`Unsupported operation: ${operation}`);
        }

        // Debug log the result of every operation
        const summary = result ? (result.action || 'unknown') + (result.found !== undefined ? ` found=${result.found}` : '') + (result.submitted !== undefined ? ` submitted=${result.submitted}` : '') + (result.skipped ? ` skipped=${result.reason || ''}` : '') + (result.commentOpportunity ? ` opp=${result.commentOpportunity.commentable}/${result.commentOpportunity.score}` : '') + (result.fresh !== undefined ? ` fresh=${result.fresh}` : '') + (result.browserStarted !== undefined ? ` browserStarted=${result.browserStarted}` : '') : 'null-result';
        await fs.writeFile(path.join(DEFAULT_DATA_DIR, 'debug.log'), `[${new Date().toISOString()}] execute() result op="${operation}" ${summary}\n`, { flag: 'a' }).catch(()=>{});
        returnData.push({ json: result, pairedItem: { item: itemIndex } });
      } finally {
        if (browserSession) {
          await sleep(500);
          await browserSession.close();
        }
      }
    }

    return [returnData];
  }
}

module.exports = { RedditPlaywright };
