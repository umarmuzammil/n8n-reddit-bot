const fs = require('fs');
const path = '/home/node/.n8n/.n8n/database.sqlite';
const buf = fs.readFileSync(path);
const text = buf.toString('latin1');
const matches = [];
for (const name of ['Reddit Agent - Comment Sub-Agent', 'Reddit Agent - Comment Vote Sub-Agent', 'Reddit Agent - Join Subreddit Sub-Agent', 'Reddit Agent - Post Hunt Sub-Agent', 'Reddit Agent - Daily Controller', 'Reddit Agent - Daily Complete Marker', 'Reddit - Random Subreddit Scroll']) {
  const idx = text.indexOf(name);
  if (idx >= 0) {
    const start = Math.max(0, idx - 50);
    const chunk = text.substring(start, idx + name.length + 100);
    const idMatch = chunk.match(/"id"\s*:\s*"?(\d+)"?/);
    const activeMatch = chunk.match(/"active"\s*:\s*(true|false)/);
    matches.push({ name, found: true, nearby: chunk.replace(/[^\x20-\x7E]/g, '').substring(0, 80) });
  } else {
    matches.push({ name, found: false });
  }
}
console.log(JSON.stringify(matches, null, 2));