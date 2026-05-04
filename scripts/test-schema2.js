const { connect } = require('../node_modules/vectordb');
const Arrow = require('../node_modules/apache-arrow');

(async () => {
  const dbPath = 'C:/Users/Administrator/.openclaw/workspace/skills/daqiang-memory/memory-system/data';
  const conn = await connect(dbPath);

  const schema = new Arrow.Schema([
    new Arrow.Field('id', new Arrow.Utf8(), false),
    new Arrow.Field('content', new Arrow.Utf8(), false),
    new Arrow.Field('embedding', new Arrow.FixedSizeList(768, new Arrow.Field('item', new Arrow.Float32(), true)), true),
    new Arrow.Field('sessionId', new Arrow.Utf8(), false),
    new Arrow.Field('from', new Arrow.Utf8(), false),
    new Arrow.Field('timestamp', new Arrow.Int64(), false),
    new Arrow.Field('tags', new Arrow.List(new Arrow.Field('item', new Arrow.Utf8(), true)), false),
  ]);

  try { await conn.dropTable('raw_fragments'); console.log('Dropped old table'); } catch(e) {}

  const dummy = {
    id: '00000000-0000-0000-0000-000000000000',
    content: 'init',
    embedding: new Float32Array(768),
    sessionId: 'sys',
    from: 'sys',
    timestamp: '0',
    tags: ['x'],
  };

  const t = await conn.createTable({ name: 'raw_fragments', data: [dummy], schema });
  console.log('Created with FixedSizeList schema');

  await t.delete("id = '00000000-0000-0000-0000-000000000000'");

  const embedding = new Float32Array(768);
  for (let i = 0; i < 768; i++) embedding[i] = Math.random();

  const realRow = {
    id: 'test-001',
    content: 'This is a test fragment about AI agents',
    embedding: embedding,
    sessionId: 'test-session',
    from: 'user',
    timestamp: String(Date.now()),
    tags: ['test'],
  };

  await t.add([realRow]);
  console.log('Added 1 row, count:', await t.countRows());

  try {
    const q = t.search(embedding);
    const results = await q.limit(1).execute();
    console.log('Search OK, got', results.length, 'results');
    if (results.length > 0) {
      console.log('First result id:', results[0].id);
    }
  } catch(e) {
    console.log('Search failed:', e.message);
  }

  await conn.close();
  console.log('Done!');
})().catch(e => console.error('Error:', e.message));
