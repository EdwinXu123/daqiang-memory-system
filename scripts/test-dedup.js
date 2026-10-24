#!/usr/bin/env node
/** 验证查重比对逻辑（重点是别误杀） */
const { normalizeForCompare, isDuplicateContent } = require('../dist/utils/content-normalize.js');

const cases = [
  // [A, B, 期望, 说明]
  ['大哥上周去越南出差了', '大哥上周去越南出差了', true, '完全相同'],
  ['大哥上周去越南出差了', '大哥上周去越南出差了。', true, '只差标点'],
  ['大哥上周去越南出差了', '大哥 上周 去越南 出差了', true, '只差空格'],
  ['大哥上周去越南出差了', '大哥上周去越南出差了', true, '归一化后相同'],
  ['确认飞书表格用 markdown 语法渲染', '确认飞书表格用markdown语法渲染', true, '中英混排空格差异'],
  ['大哥喜欢用 TypeScript 写代码', '大哥喜欢用 TypeScript 写代码，不喜欢 Python 的缩进', true, '简版+详版（信息被包含，去重时保留详版）'],
  ['今天开会', '今天开会讨论三季度预算', false, '短句太短不做子串判断'],
  ['大哥喜欢用 TypeScript', '飞书表格需要 markdown 语法', false, '完全无关'],
  [
    'LanceDB 的 schema 兼容性问题需要特别处理，makeArrowTable 会忽略显式 schema 参数，必须靠数据本身推断类型，空数组字段要放占位元素',
    'LanceDB 的 schema 兼容性问题需要特别处理，但是这次讨论的是另外一回事，关于向量索引的构建参数和分区数量选择',
    false, '前 30 字相同但后半段完全不同（原来只比前100字会误杀）'
  ],
  ['测试存储功能', 'Test memory', false, '无关短句'],
];

let bad = 0;
for (const [a, b, want, label] of cases) {
  const got = isDuplicateContent(a, b);
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? '✓' : '✗'} [${want ? '重复' : '不重复'}] ${label}`);
  if (!ok) {
    console.log(`    A: ${a}`);
    console.log(`    B: ${b}`);
    console.log(`    归一化A: ${normalizeForCompare(a)}`);
    console.log(`    归一化B: ${normalizeForCompare(b)}`);
  }
}
console.log(bad === 0 ? '\n全部通过' : `\n${bad} 项失败`);
process.exitCode = bad === 0 ? 0 : 1;
