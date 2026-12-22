/**
 * Backfill script: 把现有 session 文件的历史数据一次性存入 Layer 4
 * 运行方式: node backfill-sessions.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MEMORY_SYSTEM_ROOT = process.env.MEMORY_SYSTEM_ROOT || path.join(os.homedir(), 'Project', 'memory-system');
const sessionsDir = path.join(os.homedir(), '.openclaw', 'agents', 'main', 'sessions');
const SPEAKER_NAMES = (process.env.MEMORY_SPEAKER_NAMES || '').split(',').map(s => s.trim()).filter(Boolean);

async function backfill() {
  const { createMemorySystem } = require(path.join(MEMORY_SYSTEM_ROOT, 'dist', 'index.js'));
  const { EmbeddingService } = require(path.join(MEMORY_SYSTEM_ROOT, 'dist', 'index.js'));
  const ms = await createMemorySystem();
  const es = new EmbeddingService();

  const sessionFiles = fs.readdirSync(sessionsDir).filter(f =>
    f.endsWith('.jsonl') &&
    !f.includes('trajectory') &&
    !f.includes('checkpoint') &&
    !f.includes('.lock')
  );

  console.log(`找到 ${sessionFiles.length} 个 session 文件`);

  let totalSaved = 0;
  for (const file of sessionFiles) {
    const filePath = path.join(sessionsDir, file);
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').filter(l => l.trim());
    let saved = 0;

    for (const line of lines) {
      try {
        const p = JSON.parse(line);
        if (p.type !== 'message' || !p.message) continue;
        const role = p.message.role;
        if (role !== 'user' && role !== 'assistant') continue;

        let content = p.message.content;
        if (Array.isArray(content)) {
          let text = '';
          for (const item of content) {
            if (item.type === 'text' && item.text) text += item.text + '\n';
          }
          content = text.trim();
        } else if (typeof content === 'object' && content !== null) {
          content = content.text || '';
        }
        if (typeof content !== 'string' || content.length < 1) continue;

        // 过滤系统消息
        if (/^\s*\[Queued/i.test(content)) continue;
        if (/^\s*System \(untrusted\):/i.test(content)) continue;
        if (/Read HEARTBEAT\.md/i.test(content)) continue;
        if (content.trim() === 'NO_REPLY') continue;
        if (content.includes('HEARTBEAT_OK')) continue;

        // 清理元数据
        content = content
          .replace(/Conversation info.*?```\s*/gi, '')
          .replace(/Sender.*?```\s*/gi, '')
          .replace(/\[message_id:.*?\]/gi, '')
          .trim();
        for (const name of SPEAKER_NAMES) content = content.replace(new RegExp('^\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[:：]\\s*'), '').trim();
        if (content.length < 1) continue;

        const ts = p.message.timestamp ? new Date(p.message.timestamp).getTime() : Date.now();
        const tagged = role === 'user' ? 'USER: ' + content : 'ASSISTANT: ' + content;
        const dedupeKey = ts + '|' + role + '|' + content;
        const id = 'ex_' + crypto.createHash('sha256').update(dedupeKey, 'utf8').digest('hex');

        const embedding = await es.embed(tagged);
        await ms.fragments.add({
          id,
          content: tagged,
          embedding,
          sessionId: file.replace('.jsonl', ''),
          from: role,
          tags: [],
          timestamp: ts
        });
        saved++;
      } catch (e) {
        // skip bad lines
      }
    }

    if (saved > 0) {
      console.log(`  ${file}: 存入 ${saved} 条`);
      totalSaved += saved;
    }
  }

  console.log(`\n合计存入: ${totalSaved} 条碎片`);
  const stats = await ms.getStats();
  console.log(`Layer4 总碎片: ${stats.fragmentCount}`);
  process.exit(0);
}

backfill().catch(e => {
  console.error('失败:', e.message);
  process.exit(1);
});
