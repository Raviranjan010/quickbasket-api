/**
 * Parses Phase 3 evidence files and prints a single comparison table:
 *   metric | before | after | factor
 *
 * Usage:
 *   node scripts/summary.js
 */
const fs = require('fs');
const path = require('path');

function readTextSmart(filePath) {
  if (!fs.existsSync(filePath)) return '';
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '');
  }
  // Heuristic for UTF-16LE without BOM
  if (buf.length >= 4 && buf[1] === 0x00 && buf[3] === 0x00) {
    return buf.toString('utf16le');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function parseBenchFile(filePath) {
  const raw = stripAnsi(readTextSmart(filePath));
  const metrics = new Map();
  if (!raw) return metrics;

  // Matches console.table rows like: │ 0 │ 'GET /home' │ 4520 │ 4400 │ 5200 │ 5500 │
  const rowRe = /(?:[│|]|Γöé)\s*\d+\s*(?:[│|]|Γöé)\s*'([^']+)'\s*(?:[│|]|Γöé)\s*(\d+)\s*(?:[│|]|Γöé)\s*(\d+)\s*(?:[│|]|Γöé)\s*(\d+)\s*(?:[│|]|Γöé)\s*(\d+)\s*(?:[│|]|Γöé)/g;
  let m;
  while ((m = rowRe.exec(raw)) !== null) {
    const api = m[1].trim();
    const avg = Number(m[2]);
    const p95 = Number(m[4]);
    metrics.set(`${api} (avg ms)`, avg);
    metrics.set(`${api} (p95 ms)`, p95);
  }

  const burstMatch = raw.match(/Concurrent burst:.*?total\s+(\d+)\s+ms/);
  if (burstMatch) {
    metrics.set('50 x GET /home burst (ms)', Number(burstMatch[1]));
  }
  return metrics;
}

function parseExplainFile(filePath) {
  const raw = stripAnsi(readTextSmart(filePath));
  const line = raw.split(/\r?\n/).find((l) => l.startsWith('EXPLAIN_JSON='));
  if (!line) return new Map();
  const arr = JSON.parse(line.slice('EXPLAIN_JSON='.length));
  return new Map(arr.map((r) => [r.query, r]));
}

function formatFactor(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return 'N/A';
  if (after === 0) return before === 0 ? '1.0x' : 'inf';
  return `${(before / after).toFixed(1)}x`;
}

function main() {
  const evDir = path.join(__dirname, '..', 'evidence');
  const beforeBench = parseBenchFile(path.join(evDir, 'bench-before.txt'));
  const afterBench = parseBenchFile(path.join(evDir, 'bench-after.txt'));
  const noRedisBench = parseBenchFile(path.join(evDir, 'bench-after-no-redis.txt'));
  const explainBefore = parseExplainFile(path.join(evDir, 'explain-before.txt'));
  const explainAfter = parseExplainFile(path.join(evDir, 'explain-after.txt'));

  const rows = [];
  for (const [metric, bVal] of beforeBench.entries()) {
    const aVal = afterBench.get(metric);
    rows.push({
      metric,
      before: bVal,
      after: aVal ?? 'N/A',
      factor: aVal !== undefined ? formatFactor(bVal, aVal) : 'N/A',
    });
  }

  for (const [qName, bObj] of explainBefore.entries()) {
    const aObj = explainAfter.get(qName);
    if (!aObj) continue;
    rows.push({
      metric: `explain:${qName} (docsExamined)`,
      before: bObj.totalDocsExamined,
      after: aObj.totalDocsExamined,
      factor: formatFactor(bObj.totalDocsExamined, aObj.totalDocsExamined),
    });
  }

  console.log('\nBefore vs After Summary:');
  console.table(rows);

  if (noRedisBench.size > 0) {
    const fallbackRows = [];
    for (const [metric, bVal] of beforeBench.entries()) {
      const nrVal = noRedisBench.get(metric);
      if (nrVal !== undefined) {
        fallbackRows.push({
          metric,
          before: bVal,
          afterNoRedis: nrVal,
          factor: formatFactor(bVal, nrVal),
        });
      }
    }
    console.log('\nRedis-Down Fallback vs Baseline:');
    console.table(fallbackRows);
  }
}

main();
