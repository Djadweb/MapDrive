// Post-hoc analysis of bp2-drive.log SAMPLE lines (every 10th poll is logged).
// Usage: node scripts/probe-bp2-analyze-log.mjs <bp2-drive.log> <out.log>
import fs from 'node:fs';
const [logPath, outPath] = process.argv.slice(2);
const text = fs.readFileSync(logPath, 'utf8');
const lines = [];
function log(s) { console.log(s); lines.push(s); }
const byPhase = { foch: [], aoyama: [], bois: [] };
for (const raw of text.split(/\r?\n/)) {
  const m = raw.match(/^SAMPLE (\w+) (\{.*\})$/);
  if (!m) continue;
  try { byPhase[m[1]].push(JSON.parse(m[2])); } catch { /* ignore */ }
}
for (const [name, s] of Object.entries(byPhase)) {
  if (!s.length) { log(`${name}: no logged samples`); continue; }
  const falseCount = s.filter((x) => !x.onRoad).length;
  log(`${name}: loggedSamples=${s.length} onRoadFalse=${falseCount} first=${JSON.stringify(s[0])} last=${JSON.stringify(s[s.length - 1])}`);
  // grade over ~50m proj windows between logged samples
  let maxG = 0, maxAt = null;
  for (let i = 0; i < s.length; i++) {
    for (let j = i + 1; j < s.length; j++) {
      const dp = (s[j].proj ?? 0) - (s[i].proj ?? 0);
      if (dp >= 45 && dp <= 60 && s[j].elev !== null && s[i].elev !== null) {
        const g = Math.abs(((s[j].elev - s[i].elev) / dp) * 100);
        if (g > maxG) { maxG = g; maxAt = `proj ${s[i].proj}->${s[j].proj} elev ${s[i].elev}->${s[j].elev}`; }
      }
    }
  }
  log(`${name}: maxAbsGrade50mWindow=${maxG.toFixed(2)}% at ${maxAt}`);
  // overall first->last logged
  const d = (s[s.length - 1].proj ?? 0) - (s[0].proj ?? 0);
  if (d > 0) log(`${name}: overallGradeFirstToLastLogged=${(((s[s.length - 1].elev - s[0].elev) / d) * 100).toFixed(2)}% over ${d}m elev ${s[0].elev}->${s[s.length - 1].elev}`);
}
log('ANALYZE DONE');
if (outPath) fs.writeFileSync(outPath, lines.join('\n') + '\n');
