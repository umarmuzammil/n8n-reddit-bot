#!/usr/bin/env sh
set -eu

APP_DIR="${APP_DIR:-$HOME/apps/reddit-bot}"
cd "$APP_DIR"

if [ ! -f docker-compose.yml ]; then
  echo "docker-compose.yml not found in $APP_DIR" >&2
  exit 1
fi

if [ ! -f .env ]; then
  echo ".env not found in $APP_DIR. Create it from .env.example before running this script." >&2
  exit 1
fi

docker compose up -d --build browser opencode n8n

echo "Waiting for n8n container..."
sleep 20

docker exec -u 0 reddit-bot-n8n sh -c 'mkdir -p /data/reddit-bot/cache /data/reddit-bot/locks && chown -R node:node /data/reddit-bot /home/node/.n8n'
docker cp workflows/. reddit-bot-n8n:/tmp/reddit-bot-workflows/
docker exec reddit-bot-n8n n8n import:workflow --separate --input=/tmp/reddit-bot-workflows

for id in \
  reddit-agent-post-hunt-subagent \
  reddit-agent-comment-subagent \
  reddit-agent-comment-vote-subagent \
  reddit-agent-join-subreddit \
  reddit-agent-daily-complete-marker \
  reddit-random-subreddit-scroll \
  reddit-agent-daily-controller
do
  docker exec reddit-bot-n8n n8n publish:workflow --id="$id"
done

for id in \
  reddit-agent-post-subagent \
  test-reddit-natural-scroll
do
  docker exec reddit-bot-n8n n8n unpublish:workflow --id="$id" >/dev/null 2>&1 || true
done

docker compose restart n8n
echo "Deployment import/publish complete. n8n should be available on port 5678."
