const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();

const dbPath = fs.existsSync('/home/node/.n8n/database.sqlite')
  ? '/home/node/.n8n/database.sqlite'
  : '/home/node/.n8n/.n8n/database.sqlite';

const db = new sqlite3.Database(dbPath);

db.all("SELECT id, workflowId, mode, status, startedAt, stoppedAt, finished FROM execution_entity ORDER BY startedAt DESC LIMIT 20", [], (err, rows) => {
  if (err) {
    console.error(err.message);
    db.close();
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(rows, null, 2));
  db.close();
});
