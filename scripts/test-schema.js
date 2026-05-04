const { connect } = require('../node_modules/vectordb');
const Arrow = require('../node_modules/apache-arrow');

(async () => {
  const dbPath = 'C:\\Users\\Administrator\\.openclaw\\workspace\\skills\\daqiang-memory\\memory-system\\data';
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

  const dummy = {
    id: '00000000-0000-0000-0000-000000000000',
    content: ' ',
    embedding: new Float32Array(768),
    sessionId: ' ',
    from: ' ',
    timestamp: '0',
    tags: ['x'],
  };

  const t = await conn.createTable({ name: 'raw_fragments', data: [dummy], schema });
  console.log('Created raw_fragments with FixedSizeList schema');

  await t.delete("id = '00000000-0000-0000-0000-000000000000'");
  console.log('Deleted dummy row');

  // 验证重新打开
  const t2 = await conn.openTable('raw_fragments');
  console.log('Re-opened OK, count:', await t2.countRows());

  // 测试向量搜索
  try {
    const results = await t2.search(new Float32Array(768).fill(0.1)).limit(1).toArray();
    console.log('Vector search OK, got', results.length, 'results');
  } catch (e) {
    console.log('Vector search FAILED:', e.message);
  }

  console.log('Done!');
})().catch(e => { console.error('Error:', e.message); process.exit(1); });
