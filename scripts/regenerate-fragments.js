/**
 * 从 OpenClaw session 文件重建 raw_fragments
 * 
 * 运行方式: node scripts/regenerate-fragments.js
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// LanceDB setup
const { connect } = require('@lancedb/lancedb');
const { makeArrowTable } = require('@lancedb/lancedb');
const { Field, Bool, FixedSizeList, Float32, Utf8, Int64, List, Schema: ArrowSchema } = require('apache-arrow');

// Config
const SESSIONS_DIR = '/Users/edwin/.openclaw/agents/main/sessions';
const DB_PATH = path.join(__dirname, '..', 'data', 'raw_fragments.lance');
const EMBEDDING_DIM = 1024;

// Generate a deterministic pseudo-embedding from content (fast, no MLX needed)
function pseudoEmbedding(text) {
  const hash = crypto.createHash('sha256').update(text).digest();
  const vec = [];
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    vec.push((hash[i % hash.length] / 255) * 2 - 1);
  }
  return vec;
}

// Message filters (same as the hook)
function shouldSkipMessage(role, content) {
  if (!content || content.trim().length === 0) return true;
  if (role === 'user') {
    if (/Read HEARTBEAT\.md if it exists/.test(content)) return true;
    if (/^\s*\[Queued messages while agent was busy\]/.test(content)) return true;
    if (/<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>/.test(content)) return true;
    if (/^\s*System \(untrusted\):/.test(content)) return true;
    if (/^Note: The previous agent run was aborted/.test(content)) return true;
    if (/^Pre-compaction memory flush/.test(content)) return true;
    if (/^USER:\s*\[(Queued|System |HEARTBEAT)/.test(content)) return true;
    if (/^USER:\s*\[message_id:/.test(content)) return true;
    if (/^\s*json\s*\{[\s\S]*"message_id"[\s\S]*\}\s*$/i.test(content)) return true;
    if (/^\s*\{[\s\S]*"message_id"[\s\S]*\}\s*$/i.test(content)) return true;
  }
  if (role === 'assistant') {
    if (content.trim() === 'NO_REPLY') return true;
    if (content.includes('HEARTBEAT_OK')) return true;
    if (content.length > 5000 && !/[\u4e00-\u9fff]/.test(content) && !/[a-zA-Z]{3,}/.test(content)) return true;
  }
  return false;
}

function extractContent(msg) {
  if (typeof msg === 'string') return msg;
  if (Array.isArray(msg)) {
    return msg.map(c => {
      if (c.type === 'text') return c.text || '';
      if (c.type === 'thinking') return `[thinking]: ${c.thinking || ''}`;
      return '';
    }).filter(t => t).join('\n');
  }
  return String(msg || '');
}

function getMessageRole(d) {
  return d.message?.role || d.role;
}

function getMessageContent(d) {
  return extractContent(d.message?.content ?? d.content ?? '');
}

function getTimestamp(d) {
  return d.timestamp || d.message?.timestamp || '';
}

async function parseSessions() {
  const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.jsonl') && !f.includes('checkpoint') && !f.includes('trajectory'));
  
  const fragments = [];
  const seenIds = new Set();
  
  for (const file of files) {
    const filePath = path.join(SESSIONS_DIR, file);
    const sessionKey = file.replace('.jsonl', '');
    const lines = fs.readFileSync(filePath, 'utf-8').split('\n').filter(l => l.trim());
    
    for (const line of lines) {
      try {
        const d = JSON.parse(line);
        const role = getMessageRole(d);
        
        if (role !== 'user' && role !== 'assistant') continue;
        
        const content = getMessageContent(d);
        const ts = getTimestamp(d);
        
        if (shouldSkipMessage(role, content)) continue;
        
        // Deterministic ID (same as hook)
        const dedupeKey = `${ts}|${role}|${content}`;
        const id = 'ex_' + crypto.createHash('sha256').update(dedupeKey, 'utf8').digest('hex');
        
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        
        // Tag content like the hook does
        const taggedContent = role === 'user' ? `USER: ${content}` : `ASSISTANT: ${content}`;
        
        fragments.push({
          id,
          content: taggedContent,
          embedding: pseudoEmbedding(taggedContent),
          sessionId: sessionKey,
          from: 'openclaw',
          timestamp: BigInt(ts ? new Date(ts).getTime() : Date.now()),
          tags: ['dreamed'],  // 标记为已做梦，避免重新处理
          is_dreamed: false,
          is_failed: false,
        });
      } catch (e) {
        // skip invalid JSON
      }
    }
  }
  
  return fragments;
}

async function main() {
  console.log('Reading sessions from:', SESSIONS_DIR);
  const fragments = await parseSessions();
  console.log(`Parsed ${fragments.length} fragments from sessions`);
  
  if (fragments.length === 0) {
    console.log('No fragments to write');
    return;
  }
  
  // Connect to LanceDB
  console.log('Connecting to LanceDB...');
  const db = await connect(DB_PATH);
  
  // Verify table exists with correct schema
  let table;
  try {
    table = await db.openTable('raw_fragments');
    const schema = await table.schema();
    console.log('Existing table fields:', schema.fields.map(f => f.name).join(', '));
  } catch (e) {
    console.log('Table does not exist, will create');
    table = null;
  }
  
  // Build schema
  const schema = new ArrowSchema([
    new Field('id', new Utf8(), false),
    new Field('content', new Utf8(), false),
    new Field('embedding', new FixedSizeList(EMBEDDING_DIM, new Field('item', new Float32(), false)), false),
    new Field('sessionId', new Utf8(), false),
    new Field('from', new Utf8(), false),
    new Field('timestamp', new Int64(), false),
    new Field('tags', new List(new Field('item', new Utf8(), true)), false),
    new Field('is_dreamed', new Bool(), false),
    new Field('is_failed', new Bool(), false),
  ]);
  
  const arrowTable = makeArrowTable(fragments, { schema });
  
  if (table) {
    await table.add(arrowTable);
  } else {
    await db.createTable('raw_fragments', arrowTable);
  }
  
  console.log(`Successfully wrote ${fragments.length} fragments to raw_fragments`);
  
  // Verify
  const verifyTable = await db.openTable('raw_fragments');
  const count = await verifyTable.countRows();
  console.log(`Verified: raw_fragments now has ${count} rows`);
}

main().catch(e => {
  console.error('Error:', e.message, e.stack?.split('\n').slice(0, 3).join('\n'));
  process.exit(1);
});
