const { createMemorySystem } = require('./dist/index');
(async () => {
  const sys = await createMemorySystem();
  const ldb = sys.lancedb || sys.lanceDB || sys.db || (sys.store && sys.store.lancedb);
  if (!ldb) { console.log('keys:', Object.keys(sys).join(',')); process.exit(0); }
  const t = await ldb.openTable('raw_fragments');
  const rows = await t.query().where("content LIKE '%中堂%'").limit(10).toData();
  if (!rows.length) { console.log('L4 raw_fragments 无"中堂"命中'); process.exit(0); }
  for (const r of rows) {
    const keys = Object.keys(r);
    const ts = keys.filter(k=>/time|date|stamp|created|updated|ingested|added/i.test(k)).map(k=>`${k}=${r[k]}`).join(' ');
    console.log(`L4命中: ${ts || '(无时间字段)'}\n内容: ${String(r.content).slice(0,150).replace(/\n/g,' ')}`);
  }
})().catch(e=>console.error('ERR', e.message.slice(0,200)));
