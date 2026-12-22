#!/usr/bin/env node
/**
 * Memory System CLI - 简化版本
 */

const { createMemorySystem } = require('../dist/index');
const { printTrace } = require('../dist/retrieval/trace');

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === 'help') {
    console.log(`
Memory System CLI

用法:
  ov <command> [args]

命令:
  add <content>              添加记忆
  search <query> [--trace]   搜索记忆（--trace 显示可观测 trace）
  pin <id> [id...]           钉住记忆（永久保留，不参与降级/清理）
  unpin <id> [id...]         取消钉住
  pinned                     列出已钉住的记忆
  invalidate <id> [id...]    标记为失效（被新事实取代，检索不再召回）
  validate <id> [id...]      恢复有效
  invalidated                列出已失效的记忆
  delete <id> [id...]        删除记忆（默认只预览；加 --yes 才真删）
                             --with-sources 连同来源碎片一起删（防止做梦再提炼回来）
                             --no-backup    不写备份文件
  stats                      显示统计
  help                       显示帮助

示例:
  ov add "大哥喜欢用 Python"
  ov search "用户偏好"
  ov search "Agnes 配置" --trace
  ov stats
`);
    return;
  }

  let system;
  try {
    system = await createMemorySystem();
    // system.embedding 本身就是 EmbeddingService 实例，再 new 一次只是把实例当 options 传进去
    const embeddingService = system.embedding;

    if (command === 'add') {
      const content = args[1];
      if (!content) {
        console.error('错误: 请提供内容');
        process.exitCode = 1;
        return;
      }
      const embedding = await embeddingService.embed(content);
      const id = await system.memories.add({
        content,
        embedding,
        score: 5,
        type: 'memory'
      });
      console.log(`✅ 已添加，ID: ${id}`);
    } else if (command === 'search') {
      const query = args[1];
      const showTrace = args.includes('--trace');
      if (!query) {
        console.error('错误: 请提供查询');
        process.exitCode = 1;
        return;
      }
      const results = await system.retrieve(query, 10, undefined, true);
      if (results.length === 0) {
        console.log('未找到结果');
      } else {
        console.log(`找到 ${results.length} 条结果：\n`);
        results.forEach((r, i) => {
          console.log(`[${i + 1}] ${r.abstract || r.content.substring(0, 60)}...`);
          if (r.overview) console.log(`    概览: ${r.overview.substring(0, 100)}...`);
        });
      }
      if (showTrace) {
        const trace = system.getLastRetrievalTrace();
        if (!trace) {
          console.log('\n📊 Trace 信息：本次检索没有 trace');
        } else {
          console.log('');
          printTrace(trace);
        }
      }
    } else if (command === 'pin' || command === 'unpin') {
      const ids = args.slice(1).filter(a => !a.startsWith('--'));
      if (ids.length === 0) {
        console.error(`错误: 请提供记忆 ID（ov ${command} <id>）`);
        process.exitCode = 1;
        return;
      }
      const value = command === 'pin';
      for (const id of ids) {
        await system.memories.markPermanent(id, value);
        console.log(`${value ? '📌 已钉住' : '已取消钉住'}: ${id}`);
      }
    } else if (command === 'pinned') {
      const list = await system.memories.listPermanent();
      if (list.length === 0) {
        console.log('没有钉住的记忆');
      } else {
        console.log(`共 ${list.length} 条永久记忆：\n`);
        list.forEach((m, i) => {
          console.log(`[${i + 1}] ${m.id}  score=${m.score}`);
          console.log(`    ${m.content.substring(0, 80)}`);
        });
      }
    } else if (command === 'invalidate' || command === 'validate') {
      const ids = args.slice(1).filter(a => !a.startsWith('--'));
      if (ids.length === 0) {
        console.error(`错误: 请提供记忆 ID（ov ${command} <id>）`);
        process.exitCode = 1;
        return;
      }
      const invalid = command === 'invalidate';
      for (const id of ids) {
        await system.memories.markInvalid(id, invalid ? Date.now() : null);
        console.log(`${invalid ? '🚫 已标失效' : '已恢复有效'}: ${id}`);
      }
      await system.memories.syncToLayer1();
    } else if (command === 'invalidated') {
      const list = await system.memories.listInvalid();
      if (list.length === 0) {
        console.log('没有失效的记忆');
      } else {
        console.log(`共 ${list.length} 条失效记忆（只留作溯源，检索不再召回）：\n`);
        list.forEach((m, i) => {
          const when = m.invalidAt ? new Date(m.invalidAt).toISOString().slice(0, 10) : '?';
          console.log(`[${i + 1}] ${m.id}  ${when}  ${m.content.substring(0, 70)}`);
        });
      }
    } else if (command === 'delete') {
      const ids = args.slice(1).filter(a => !a.startsWith('--'));
      const yes = args.includes('--yes');
      const withSources = args.includes('--with-sources');
      const noBackup = args.includes('--no-backup');
      if (ids.length === 0) {
        console.error('错误: 请提供记忆 ID（ov delete <id> [id...] [--yes]）');
        process.exitCode = 1;
        return;
      }
      const found = [];
      const missing = [];
      for (const id of ids) {
        const m = await system.memories.getById(id);
        if (m) found.push(m); else missing.push(id);
      }
      if (missing.length) console.log(`⚠️ 找不到（原样跳过）: ${missing.join(', ')}`);
      if (found.length === 0) {
        console.log('没有可删的记忆');
        return;
      }
      console.log(`\n将删除 ${found.length} 条记忆:`);
      found.forEach((m, i) => {
        console.log(`[${i + 1}] ${m.id}  score=${m.score}${m.isPermanent ? '  📌永久' : ''}${m.invalidAt ? '  已失效' : ''}`);
        console.log(`    ${String(m.content).slice(0, 90).replace(/\n/g, ' ')}`);
        if (withSources && m.sourceFragments && m.sourceFragments.length) {
          console.log(`    来源碎片 ${m.sourceFragments.length} 条: ${m.sourceFragments.join(', ')}`);
        }
      });
      if (!yes) {
        console.log('\n预览模式：确认无误后加 --yes 才会真删');
        return;
      }
      if (!noBackup) {
        const fs = require('fs');
        const path = require('path');
        const dir = path.join(__dirname, '..', 'data');
        const file = path.join(dir, `delete_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
        fs.writeFileSync(file, JSON.stringify(found, null, 2));
        console.log(`\n💾 已备份 → ${file}`);
      }
      await system.memories.deleteBatch(found.map(m => m.id));
      let srcDeleted = 0;
      if (withSources) {
        const srcIds = found.flatMap(m => m.sourceFragments || []);
        srcDeleted = await system.fragments.deleteByIds(srcIds);
      }
      let stillThere = 0;
      for (const m of found) if (await system.memories.getById(m.id)) stillThere++;
      console.log(`\n✅ 已删除 ${found.length - stillThere} 条记忆${stillThere ? `，${stillThere} 条仍在` : ''}${withSources ? `；来源碎片删除 ${srcDeleted} 条` : ''}`);
    } else if (command === 'stats') {
      const stats = await system.getStats();
      console.log(`
碎片: ${stats.fragmentCount}
记忆: ${stats.memoryCount} (${stats.memoryLines} 行)
归档: ${stats.archiveCount}
需要做梦: ${stats.shouldDream}${stats.danglingSourceRefs ? `
断链引用: ${stats.danglingSourceRefs}（L2 指向已删除的碎片，只影响溯源）` : ''}
`);
    } else {
      console.error(`未知命令: ${command}`);
      console.error('运行 `ov help` 查看可用命令');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error('错误:', error.message);
    process.exitCode = 1;
  } finally {
    // 必须关闭：否则 LanceDB 连接和 cron 定时器会让进程一直挂着不退出
    if (system) {
      try {
        await system.close();
      } catch (e) {
        console.error('关闭连接失败:', e.message);
      }
    }
  }
}

main();
