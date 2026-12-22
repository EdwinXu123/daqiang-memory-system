# Phase 3 实现总结 - ResourceStore/SkillStore + CLI

## 新增文件

| 文件 | 说明 |
|------|------|
| `src/data/resource-store.ts` | ResourceStore 类，管理项目文档/网页/代码 |
| `src/data/skill-store.ts` | SkillStore 类，管理系统技能/工作流 |
| `bin/ov.js` | CLI 入口脚本 |

## 数据结构

### Resource（外部资源）
```typescript
interface Resource {
  id: string;
  title: string;
  url?: string;
  content: string;
  embedding: number[];
  score: number;
  tags: string[];
  resourceType: 'doc' | 'url' | 'code' | 'config';
  sourcePath?: string;
  createdAt: number;
  updatedAt: number;
}
```

### Skill（技能/工作流）
```typescript
interface Skill {
  id: string;
  name: string;
  description: string;
  category: 'coding' | 'automation' | 'research' | 'content' | 'other';
  content: string;
  embedding: number[];
  tags: string[];
  triggers: string[];
  isSystem: boolean;
  sourcePath?: string;
  usageCount: number;
  lastUsedAt?: number;
}
```

## LanceDB 新增表

- `resources` 表：用于存储 Resource 数据
- `skills` 表：用于存储 Skill 数据

两个表都在 `LanceDBClient` 中通过 `initResourceTable()` 和 `initSkillTable()` 初始化。

## CLI 命令

```bash
ov help                   # 显示帮助
ov add "记忆内容"         # 添加记忆
ov search "查询"          # 搜索记忆（含 L0/L1 摘要）
ov stats                  # 显示统计信息
```

## 注意事项

1. **Arrow.js nullable 字段 bug**：dummyData 中不能传 `null`，直接省略字段
2. **Embedding 服务依赖**：CLI 需要 OpenClaw gateway 运行才能使用 embedding 服务
3. **向后兼容**：新增表不影响现有数据

## 后续工作

- 将 ResourceStore/SkillStore 集成到 MemorySystem
- 添加更多 CLI 命令（add-resource, add-skill, list 等）
- 实现 Web UI 管理界面
