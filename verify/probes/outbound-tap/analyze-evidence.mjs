import fs from 'fs';
import path from 'path';

const runDir = process.argv[2];
const files = fs.readdirSync(runDir).filter(f => f.endsWith('.json'));
files.forEach(f => {
  const ev = JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8'));
  ev.results.forEach((r, i) => {
    console.log(`=== ${r.host} ${r.mode} ===`);
    console.log('exitCode:', r.exitCode, 'timedOut:', r.timedOut, 'hits:', r.receiverHits.length);
    const posts = r.receiverHits.filter(h => h.method === 'POST' && h.url.includes('chat/completions'));
    console.log('POST /chat/completions:', posts.length);
    posts.forEach((h, j) => {
      console.log(`  POST ${j}: body=${h.bodyBytes} marker=${h.markerCount}`);
      h.roles.forEach(role => console.log(`    role=${role.role} len=${role.contentLen} marker=${role.markerCount}`));
    });
    const shadowPath = path.join(runDir, `shadow-${r.host}-${r.mode}.jsonl`);
    if (fs.existsSync(shadowPath)) {
      const lines = fs.readFileSync(shadowPath, 'utf8').trim().split('\n');
      console.log('shadow lines:', lines.length);
      lines.forEach((l, k) => {
        const obj = JSON.parse(l);
        console.log(`  shadow ${k}: entryPoint=${obj.entryPoint}`);
      });
    } else {
      console.log('shadow log: MISSING');
    }
  });
});
