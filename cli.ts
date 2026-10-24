#!/usr/bin/env node
/**
 * Memory System CLI
 * 
 * 用法：
 *   ov add-memory "记忆内容" --type memory
 *   ov add-resource "文档标题" --content "内容" --type doc
 *   ov add-skill "技能名称" --content "技能内容" --category coding
 *   ov search "查询" --type memory
 *   ov list --type resource
 *   ov stats
 */

import * as path from 'path';
import * as fs from 'fs';
import { createMemorySystem } from './dist/index';
import { EmbeddingService } from './dist/embedding';

interface CLIOptions {
  type?: 'memory' | 'resource' | 'skill' | 'all';
  category?: string;
  resourceType?: 'doc' | 'url' | 'code' | 'config';
  content?: string;
  name?: string;
  title?: string;
  description?: string;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  
  if (!command) {
    console.log(`
Memory System CLI - 上下文数据库管理工具

用法:
  ov <command> [options]

命令:
  add-memory  <content>      添加用户记忆
  add-resource <title>       添加项目资源（文档/URL/代码）
  add-skill   <name>         添加技能/工作流
  search      <query>        搜索记忆/资源/技能
  list                   列出所有条目
  stats                  显示统计信息
  help                   显示帮助

选项:
  --type       memory|resource|skill|all   类型过滤
  --category   coding|automation|...        技能分类
  --resource-type doc|url|code|config       资源类型
  --content    <text>                        内容（用于 add-resource/add-skill）
  --description <text>                       描述
`);
    process.exit(0);
  }

  // 解析选项
  const options: CLIOptions = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--type' && args[i + 1]) {
      options.type = args[++i] as any;
    } else if (args[i] === '--category' && args[i + 1]) {
      options.category = args[++i];
    } else if (args[i] === '--resource-type' && args[i + 1]) {
      options.resourceType = args[++i] as any;
    } else if (args[i] === '--content' && args[i + 1]) {
      options.content = args[++i];
    } else if (args[i] === '--name' && args[i + 1]) {
      options.name = args[++i];
    } else if (args[i] === '--title' && args[i + 1]) {
      options.title = args[++i];
    } else if (args[i] === '--description' && args[i + 1]) {
      options.description = args[++i];
    }
  }

  try {
    const system = await createMemorySystem();
    const embeddingService = new EmbeddingService(system['embedding'] as any);

    switch (command) {
      case 'add-memory': {
        const content = args[1];
        if (!content) {
          console.error('错误: 请提供记忆内容');
          process.exit(1);
        }
        const embedding = await embeddingService.embed(content);
        const id = await system.memories.add({
          content,
          embedding,
          score: 5,
          type: 'memory'
        });
        console.log(`✅ 记忆已添加，ID: ${id}`);
        break;
      }

      case 'add-resource': {
        const title = options.title || args[1];
        const content = options.content || '';
        if (!title) {
          console.error('错误: 请提供资源标题');
          process.exit(1);
        }
        const embedding = await embeddingService.embed(`${title} ${content}`);
        // 注意：需要访问 ResourceStore
        console.log(`⚠️  资源添加功能待实现（ResourceStore 还未集成到 MemorySystem）`);
        break;
      }

      case 'add-skill': {
        const name = options.name || args[1];
        const content = options.content || '';
        const category = options.category || 'other';
        if (!name) {
          console.error('错误: 请提供技能名称');
          process.exit(1);
        }
        const embedding = await embeddingService.embed(`${name} ${content}`);
        console.log(`⚠️  技能添加功能待实现（SkillStore 还未集成到 MemorySystem）`);
        break;
      }

      case 'search': {
        const query = args[1];
        if (!query) {
          console.error('错误: 请提供搜索查询');
          process.exit(1);
        }
        const results = await system.retrieve(query, 10, options.type, true);
        if (results.length === 0) {
          console.log('未找到匹配结果');
        } else {
          console.log(`找到 ${results.length} 条结果：\n`);
          results.forEach((r, i) => {
            console.log(`[${i + 1}] ${r.abstract || r.content.substring(0, 50)}...`);
            if (r.overview) {
              console.log(`    ${r.overview}`);
            }
          });
        }
        break;
      }

      case 'list': {
        console.log('⚠️  列表功能待实现');
        break;
      }

      case 'stats': {
        const stats = await system.getStats();
        console.log(`
记忆系统统计:
├── 碎片数: ${stats.fragmentCount}
├── 记忆数: ${stats.memoryCount}
├── 记忆行数: ${stats.memoryLines}
├── 归档数: ${stats.archiveCount}
└── 需要做梦: ${stats.shouldDream}
`);
        break;
      }

      case 'help':
      default:
        // 已经在开头打印了帮助
        break;
    }
  } catch (error) {
    console.error('错误:', error);
    process.exit(1);
  }
}

main();
