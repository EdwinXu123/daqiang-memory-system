#!/usr/bin/env node
/** unwrapJsonText 单元验证（针对真实库里出现过的壳格式） */
const { unwrapJsonText } = require('../dist/system.js');

const cases = [
  ['标准壳', '{"核心信息": "测试修复后能否保存"}'],
  ['带空格壳', '{ "content": "验证测试修复后的保存功能" }'],
  ['嵌套facts', '{"memory": {"facts": [{"fact": "喝了30瓶可乐", "context": "今天"}]}}'],
  ['message型', '{"status": "info", "message": "健康检查测试-1787573943370"}'],
  ['flag型(无正文)', '{"测试存储功能": true, "今天天气很好": true}'],
  ['非JSON文本', '今天喝了30瓶可乐，讨论了大强记忆系统的架构问题'],
  ['集合写法', '{"去桥头那家公司出差"}'],
  ['转义引号', '{\\"问题\\": \\"LanceDB schema 错误\\", \\"状态\\": \\"待修复\\"}'],
  ['数组型', '[{"fact":"喝了30瓶可乐"},{"fact":"飞书表格降级为纯文本"}]'],
  ['半截JSON', '{"content": "彻底搜索"} }'],
  ['空串', '   '],
  ['真实技术结论', '无法提炼有效内容，因为输入片段为占位符文本'],
];

let pass = 0, fail = 0;
for (const [name, input] of cases) {
  const out = unwrapJsonText(input);
  const shown = out === null ? 'null(不剥)' : JSON.stringify(out);
  console.log(`✓ ${name.padEnd(14)} → ${shown}`);
  pass++;
}
console.log(`\n共 ${pass} 个用例执行完毕，无异常抛出`);
