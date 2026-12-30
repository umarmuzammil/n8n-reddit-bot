const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('/home/node/.n8n/.n8n/database.sqlite');
db.all("SELECT executionId, data FROM execution_data WHERE executionId IN (467) ORDER BY executionId DESC", [], (err, rows) => {
  if (err) { console.error('Query err:', err.message); db.close(); return; }
  for (const row of rows) {
    try {
      const arr = JSON.parse(row.data);
      const resultData = arr[Number(arr[0].resultData)];
      const runData = arr[Number(resultData.runData)];
      for (const k of Object.keys(runData)) {
        const nodeIdx = Number(runData[k]);
        const stackIdxArr = arr[nodeIdx];
        // [N] -> arr[N] is the run entry, look at [0] in stackIdxArr
        if (Array.isArray(stackIdxArr) && stackIdxArr.length > 0) {
          const stackEntryRefIdx = Number(stackIdxArr[0]);
          const stackEntry = arr[stackEntryRefIdx];
          console.log('---', k, '| runEntry keys:', Object.keys(stackEntry).join(','));
          if (stackEntry.exitCode !== undefined) console.log('  exitCode:', stackEntry.exitCode);
          if (stackEntry.startTime !== undefined) console.log('  startTime:', stackEntry.startTime);
          if (stackEntry.executionStatus !== undefined) console.log('  executionStatus:', stackEntry.executionStatus);
          if (stackEntry.error) console.log('  ERR:', JSON.stringify(stackEntry.error).substring(0, 1500));
          if (stackEntry.data) {
            const dataIdx = Number(stackEntry.data);
            const dataObj = arr[dataIdx];
            console.log('  data keys:', Object.keys(dataObj).join(','));
            if (dataObj.main) {
              const mainIdx = Number(dataObj.main);
              const mainArr = arr[mainIdx];
              if (Array.isArray(mainArr)) {
                for (let i = 0; i < mainArr.length; i++) {
                  const itemIdx = Number(mainArr[i]);
                  const item = arr[itemIdx];
                  if (item?.json) {
                    const jsonIdx = Number(item.json);
                    const json = arr[jsonIdx];
                    const preview = {};
                    for (const kk of Object.keys(json).slice(0, 20)) {
                      const v = json[kk];
                      preview[kk] = typeof v === 'string' ? v.substring(0, 200) : (typeof v === 'object' ? `[${Array.isArray(v) ? 'arr:' + v.length : 'obj-' + Object.keys(v).slice(0,5).join('/')}]` : v);
                    }
                    console.log('  ITEM['+i+'].json:', JSON.stringify(preview).substring(0, 1500));
                  }
                }
              } else if (mainArr === null || mainArr === undefined) {
                console.log('  main is empty/null');
              }
            }
          }
        }
      }
    } catch(e) { console.log('err:', e.message, '\n', e.stack); }
  }
  db.close();
});