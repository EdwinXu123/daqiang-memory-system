# OpenViking vs 大强记忆系统对比 (2026-08-24)

## 架构差异

| 维度 | 大强记忆 | OpenViking |
|------|---------|------------|
| **存储** | LanceDB (向量数据库) | 文件系统 + LanceDB |
| **分层** | L1文件→L2精炼→L3归档→L4原始 | L0摘要→L1概览→L2详情 |
| **检索** | BM25 + 向量ANN + MMR | 目录递归 + 向量搜索 |
| **语言** | TypeScript (~7000行) | Python + Rust CLI |
| **部署** | 嵌入OpenClaw/Hermes | 独立服务器 |

## OpenViking 可借鉴点

### 1. L0/L1 预加载机制（P0优先级）

**现状**：DREAM_MEMORY.md 全量加载，token 消耗大

**改进方案**：
```typescript
interface Memory {
  content: string;      // L2: 完整内容
  abstract: string;     // L0: 一句话摘要 (~100 tokens)
  overview: string;     // L1: 核心信息 (~2000 tokens)
}

// retrieve 时优先返回 L0/L1，按需加载 L2
async retrieve(query: string) {
  const candidates = await this.vectorSearch(query);
  return candidates.map(m => ({
    id: m.id,
    abstract: m.abstract,
    overview: m.overview,
    load_l2: false  // 标记是否需要加载完整内容
  }));
}
```

**收益**：减少 50-80% token 消耗

### 2. 目录式分层检索（P1优先级）

**现状**：扁平结构，所有记忆混在一起检索

**改进方案**：
```
viking://
├── memories/      # 用户记忆
├── resources/     # 项目文档
└── skills/        # 技能
```

```typescript
interface RetrievalOptions {
  target_type?: 'memory' | 'resource' | 'skill' | 'all';
  // ...
}

async retrieve(query: string, options: RetrievalOptions = {}) {
  const rootDir = this.getRootDir(options.target_type);
  return await this.hierarchicalSearch(rootDir, query);
}
```

**收益**：缩小搜索范围，结果更精准

### 3. Intent Analysis 查询分解（P2优先级）

**现状**：单一直达查询

**改进方案**：
```typescript
interface TypedQuery {
  query: string;
  contextType: 'memory' | 'resource' | 'skill';
  intent: string;
  priority: number;
}

async analyzeIntent(query: string): Promise<TypedQuery[]> {
  // 用LLM分析意图，生成0-5个TypedQuery
  // 示例：用户问"帮我创建RFC文档"
  // → [
  //     {query: "RFC模板", contextType: "resource", priority: 5},
  //     {query: "用户代码风格", contextType: "memory", priority: 3},
  //     {query: "RFC创建指南", contextType: "skill", priority: 4}
  //   ]
}
```

**收益**：复杂任务能正确分解，分别检索不同来源

### 4. 检索轨迹日志（P3优先级）

**现状**：无检索过程记录

**改进方案**：
```typescript
interface RetrievalTrace {
  query: string;
  rewrittenQueries: string[];
  pathsSearched: string[];
  candidates: Array<{id: string, score: number, layer: number}>;
  finalResults: string[];
  timestamp: number;
}
```

**收益**：排查问题时能看到完整检索过程

## 大强记忆优势（保留）

- ✅ Dream Loop 每日自动整合
- ✅ ProfileStore 用户画像追踪
- ✅ EventStore 事件持久化
- ✅ TTL 过期自动清理
- ✅ 多实例共享记忆库
- ✅ 零外部依赖（除Dream Loop）

## OpenViking 优势（参考）

- ✅ 文件系统直觉（ls/tree/find）
- ✅ 可观测检索轨迹
- ✅ 多Agent原生支持
- ✅ Studio Playground 在线测试
- ✅ Helper 桌面端可视化

## 集成路线图

| 阶段 | 功能 | 复杂度 | 预计工作量 |
|------|------|--------|-----------|
| P0 | L0/L1 预加载 | ⭐⭐ | 2-3天 |
| P1 | 目录式分层检索 | ⭐⭐⭐ | 3-5天 |
| P2 | Intent Analysis | ⭐⭐⭐ | 2-3天 |
| P3 | 检索轨迹日志 | ⭐ | 1-2天 |

## 参考资料

- OpenViking GitHub: https://github.com/volcengine/OpenViking
- OpenViking 文档: https://docs.openviking.ai/
- OpenViking Studio: https://openviking.ai/studio
