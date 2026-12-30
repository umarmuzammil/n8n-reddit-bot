# reddit-bot

Reddit automation on top of stock n8n. A custom Playwright node drives a real Chromium
container, and a handful of n8n workflows decide what to do and when. I built it mostly to
learn n8n: custom nodes, sub-workflow dispatch, the CLI import/publish flow. Reddit was the
excuse.

Nothing here forks or patches n8n. It is `n8nio/n8n:latest` plus a node folder that gets
copied into the container on startup.

## Status

Archived. The account I ran this on was restricted a few weeks in while the workflows kept
reporting success and Reddit quietly dropped the actions. Read **Lessons** before pointing any
of this at an account you care about.

## Stack

| service | image | ports |
| --- | --- | --- |
| n8n | `n8nio/n8n:latest` | 5678 |
| browser | built from `Dockerfile.browser` (Playwright + Xvfb + CDP proxy) | 9222 → 9223 inside |
| n8n-mcp | `ghcr.io/czlonkowski/n8n-mcp:latest` | 3000 |
| opencode | `ghcr.io/anomalyco/opencode:latest` | 4096 |

n8n talks to the browser over CDP at `http://browser:9223`. Port 9222 is exposed so you can
attach DevTools to the page and watch it work, which is how almost all the selector debugging
happened.

## Getting started

```sh
cp .env.example .env    # fill in N8N_ENCRYPTION_KEY, keep it stable
docker compose up --build
```

n8n is on <http://localhost:5678>. The first start takes a while: it copies the custom node
into `/home/node/.n8n/custom`, runs `npm install` there, and pulls `n8n-nodes-opencode-ai`.
Restart n8n after editing the node; restart again if you touch its `package.json`.

`n8n-mcp` is optional. It gives an LLM read/write access to the n8n API so it can build and
inspect workflows for you. Set `N8N_API_KEY` (n8n → Settings → API) plus a long
`MCP_AUTH_TOKEN`, then point the MCP client tool at `http://n8n-mcp:3000/mcp`.

## First login

Log in through the visible browser instead of trusting the form automation.

1. New workflow → add a **Reddit Playwright** node → operation `Manual Login`.
2. Run it, open `http://localhost:9222`, pick the Reddit tab, log in by hand.
3. The profile lives in the `reddit_bot_data` volume, so cron workflows reuse the session.

## Node operations

One node, many operations: `manualLogin`, `huntPosts`, `pickCachedPost`,
`scrollRandomSubreddit`, `discoverSubreddits`, `joinSubreddit`, `readPost`, `createPost`,
`comment`, `voteComment`, plus `actionLedgerSummary`, `botHealthCheck` and `cleanupBotState`.

Search and scroll operations are harmless. Anything that touches an account defaults to
`dryRun: true` and stops at a filled-in draft.

## Workflows

`workflows/` imports with `n8n import:workflow --separate`. Everything comes in inactive.

- Daily Controller. A 2h schedule trigger and one code node that picks a slot out of a
  12-step rotation (3 hunts, 3 comments, 3 upvotes, 2 joins, 1 scroll) and dispatches the
  matching sub-agent. Rotating by time slot instead of a stored cursor is what stopped it
  camping on one niche.
- Post Hunt. Searches a topic or subreddit, writes deduped candidates to
  `/data/reddit-bot/cache/last_post_hunt.csv`.
- Comment. Picks a cached post, reads the thread, has OpenCode draft a reply, falls back to a
  canned comment when the LLM is down, submits.
- Comment Vote. The boring stable path: read the comments, upvote one.
- Join Subreddit. The LLM proposes candidates, Reddit discovery verifies them, the ledger
  blocks repeats.
- Scroll. No schedule of its own, the controller calls it once a day so only one browser
  session is ever busy.

## Guardrails

Every live action is reserved in `/data/reddit-bot/action-ledger.jsonl` before it runs, and
the caps in `.env.example` are enforced inside the node:

```
REDDIT_BOT_COMMENT_DAILY_CAP=3
REDDIT_BOT_COMMENT_COOLDOWN_MINUTES=45
REDDIT_BOT_VOTE_COMMENT_DAILY_CAP=8
REDDIT_BOT_JOIN_SUBREDDIT_DAILY_CAP=2
REDDIT_BOT_TOTAL_DAILY_ACTION_CAP=10
```

Set any cap to `0` to kill that action type for the day. When something is misbehaving, the
ledger is the first place to look.

## Deploying to a VM

`scripts/deploy-cloud.sh` is the whole deploy: compose up, fix `/data/reddit-bot` ownership,
import every workflow, publish the production ones, unpublish the tests, restart n8n. Set
`APP_DIR` if the repo is not at `~/apps/reddit-bot`. After any import or restart, run the
changed path once in dry-run before you let a schedule trigger fire.

## Lessons

- Execution success is not action success. Verify on Reddit, not in the n8n editor. The node
  reloads the post and looks for your username after submitting, and that check is what
  finally showed the account was restricted.
- A flat 2h cadence with the same action mix is a fingerprint. Real users are lumpy.
- Canned fallback comments get you caught fast. Duplicate text across threads showed up in the
  ledger long before Reddit said anything.
- Reddit's search drawer leaks unrelated links into scraped results. Subreddit-scoped hunts
  now reject any URL whose `/r/<sub>/comments/` path does not match.
- Old Reddit is easier to automate than new Reddit, and easier to detect.

## License

MIT, see `LICENSE`.
