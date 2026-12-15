#!/usr/bin/env node
/**
 * Memory System CLI - 简化版本
 */

const { createMemorySystem } = require('../dist/index');
const { EmbeddingService } = require('../dist/embedding');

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
    const embeddingService = new EmbeddingService(system.embedding);

    if (command === 'add') {
      const content = args[1];
      if (!content) {
        console.error('错误: 请提供内容');
        process.exit(1);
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
        process.exit(1);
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
        console.log('\n📊 Trace 信息（如果可用）');
        // TODO: 获取并打印 trace
      }
    } else if (command === 'pin' || command === 'unpin') {
      const ids = args.slice(1).filter(a => !a.startsWith('--'));
      if (ids.length === 0) {
        console.error(`错误: 请提供记忆 ID（ov ${command} <id>）`);
        process.exit(1);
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
        process.exit(1);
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
    } else if (command === 'stats') {
      const stats = await system.getStats();
      console.log(`
碎片: ${stats.fragmentCount}
记忆: ${stats.memoryCount} (${stats.memoryLines} 行)
归档: ${stats.archiveCount}
需要做梦: ${stats.shouldDream}
`);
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
