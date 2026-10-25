/**
 * 查零向量条目详情：内容、分数、创建时间、来源
 */
const path = require('path');
const lancedb = require('@lancedb/lancedb');

const DB = path.join(__dirname, '..', 'data', 'raw_fragments_db.lance');

async function main() {
  const db = await lancedb.connect(DB);
  for (const t of ['refined_memory', 'archived_memory']) {
    const table = await db.openTable(t);
    const rows = await table.query().select(['id', 'content', 'score', 'embedding']).toArray();
    const zeros = rows.filter(r => {
      const v = r.embedding;
      if (!v) return true;
      const arr = Array.from(v);
      return arr.every(x => x === 0);
    });
    console.log(`\n=== ${t}: ${zeros.length} 条零向量 ===`);
    for (const r of zeros) {
      console.log(`  [${String(r.score ?? '-')}分] ${String(r.content).substring(0, 90)}`);
      console.log(`         id=${r.id}`);
    }
  }
}
main().catch(e => { console.error('ERR', e.message); process.exit(1); });
