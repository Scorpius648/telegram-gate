// Build D1 seed SQL files from <poolDir>/manifest.json.
// Each INSERT carries the MP4 as an SQLite blob literal X'...' (hex) plus the
// two-color hint (manifest 'hint' field).
// Files hold 2 INSERTs each (~60KB) to stay under D1 request limits.
// Usage: node tools/build-mp4-seed-sql.mjs [poolDir]
// poolDir defaults to tools/mp4-pool; pass tools/mp4-pool-letnum for letnum.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = new URL('.', import.meta.url).pathname;
const poolDir = process.argv[2] ? join(process.cwd(), process.argv[2]) : join(dir, 'mp4-pool');
const manifest = JSON.parse(readFileSync(join(poolDir, 'manifest.json'), 'utf8'));
const outDir = join(poolDir, 'seed-sql');
mkdirSync(outDir, { recursive: true });
const at = Math.floor(Date.now() / 1000);
const esc = (s) => s.replaceAll("'", "''");
const files = [];
for (let i = 0; i < manifest.length; i += 2) {
  const chunk = manifest.slice(i, i + 2);
  const stmts = chunk.map((m) => {
    const hex = readFileSync(join(poolDir, m.file)).toString('hex');
    const hint = m.hint ? `'${esc(m.hint)}'` : 'NULL';
    return `INSERT OR IGNORE INTO captcha_pool(id,code,hint,options,gif,state,created_at) VALUES('${esc(m.id)}','${esc(m.code)}',${hint},'${esc(JSON.stringify(m.options))}',X'${hex}','ready',${at});`;
  });
  const file = join(outDir, `seed-${String(i / 2 + 1).padStart(2, '0')}.sql`);
  writeFileSync(file, stmts.join('\n') + '\n');
  files.push(file);
}
console.log(`Wrote ${files.length} SQL files, ${manifest.length} INSERTs, created_at=${at}`);
