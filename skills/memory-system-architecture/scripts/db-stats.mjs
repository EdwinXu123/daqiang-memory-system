#!/usr/bin/env node
/**
 * 大强记忆系统只读探针
 *
 * 打印每张表的行数 + raw_fragments 的做梦/过期状态、时间跨度、agent 分布。
 * 纯读，不写任何数据，可随时跑。
 *
 * 用法:
 *   node scripts/db-stats.mjs                 # 默认 ~/Project/memory-system
 *   node scripts/db-stats.mjs /path/to/proj   # 指定项目目录
 *
 * 关键点: @lancedb/lancedb 必须从**项目目录**的 node_modules 解析。
 * 脚本放在别处（/tmp、skills 目录）时，直接 require 会 MODULE_NOT_FOUND，
 * 所以这里用 createRequire 锚定到项目的 package.json。
 */
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const project = process.argv[2] || path.join(os.homedir(), 'Project/memory-system');
const dbPath = path.join(project, 'data', 'raw_fragments_db.lance');

const requireFromProject = createRequire(path.join(project, 'package.json'));
const lancedb = requireFromProject('@lancedb/lancedb');

const fmt = (ts) => (ts ? new Date(ts).toISOString() : 'n/a');

const db = await lancedb.connect(dbPath);

// 1) 每张表的行数
const names = (await db.tableNames()).sort();
console.log('DB:', dbPath);
console.log('--- 表行数 ---');
for (const n of names) {
  const t = await db.openTable(n);
  console.log(String(n).padEnd(22), await t.countRows());
}

// 2) 碎片细分
//    注意: table.query().where(...) 返回 query builder，**没有 countRows()**，
//    必须 .limit(N).toArray() 后在 JS 里数。countRows() 只存在于 table 对象上。
const frag = await db.openTable('raw_fragments');
const rows = await frag
  .query()
  .select(['timestamp', 'is_dreamed', 'is_expired', 'agent'])
  .limit(200000)
  .toArray();

let undreamed = 0, expired = 0;
const ts = [];
const agents = {};
for (const r of rows) {
  if (!r.is_dreamed) undreamed++;
  if (r.is_expired) expired++;
  const a = r.agent || 'unknown';
  agents[a] = (agents[a] || 0) + 1;
  ts.push(Number(r.timestamp));
}
ts.sort((a, b) => a - b);

console.log('\n--- raw_fragments ---');
console.log(`total=${rows.length}  undreamed=${undreamed}  expired=${expired}`);
console.log(`range: ${fmt(ts[0])} → ${fmt(ts[ts.length - 1])}`);
console.log('agents:', JSON.stringify(agents));

// 3) 健康判定（阈值与 daqiang-dream-loop skill 一致）
const verdict =
  undreamed > 50 ? '危险: Dream Loop 已中断超过一天' :
  undreamed > 10 ? '警告: 检查 dream 日志' :
  '正常';
console.log('undreamed 判定:', verdict);
