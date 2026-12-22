/**
 * 召回信号分析报告 CLI
 *
 * 用法：node scripts/signal-report.js
 *
 * 输出：
 * - 🔥 热门记忆（被召回次数 Top 5）
 * - 👻 僵尸记忆（从未被召回，存在超过 7 天）
 * - 📈 高频搜索话题
 */

const { getMemorySystem } = require("../dist");

(async () => {
  const ms = await getMemorySystem();
  const signalStore = ms.signalStore;

  try {
    // 1. 获取所有信号的聚合统计
    const allStats = await signalStore.getAllSignalStats();

    if (allStats.size === 0) {
      console.log("📊 召回信号分析");
      console.log("  暂无信号数据，第一次做梦后会有数据。\n");
      await ms.close();
      return;
    }

    // 2. 按 recallCount 排序
    const sorted = [...allStats.entries()].sort((a, b) => b[1].recallCount - a[1].recallCount);

    // 3. 找出热门记忆（Top 5）
    const topRecalled = sorted.slice(0, 5);

    // 4. 找出僵尸记忆（零召回且超过 7 天）
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const zombieFragments = sorted.filter(([, stats]) => stats.recallCount === 0);

    // 5. 统计高频 query 词频
    const queryWordFreq = new Map();
    const table = await ms.db.getSignalsTable();
    const allSignals = await (table).query().where("1=1").toArray();
    for (const sig of allSignals) {
      const words = sig.query.split(/\s+/).filter(w => w.length > 1);
      for (const w of words) {
        const lower = w.toLowerCase();
        queryWordFreq.set(lower, (queryWordFreq.get(lower) || 0) + 1);
      }
    }
    const topQueries = [...queryWordFreq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);

    // 6. 输出报告
    console.log("📊 召回信号分析\n");

    console.log("🔥 热门碎片（被召回次数 Top 5）:");
    for (let i = 0; i < topRecalled.length; i++) {
      const [fid, stats] = topRecalled[i];
      console.log(`  ${i + 1}. 碎片ID: ${fid.substring(0, 12)}... — 被搜索 ${stats.recallCount} 次，${stats.uniqueQueries} 种不同 query`);
    }

    console.log(`\n👻 僵尸碎片（从未被召回，共 ${zombieFragments.length} 条）:`);
    if (zombieFragments.length > 0) {
      const show = zombieFragments.slice(0, 5);
      for (const [fid] of show) {
        console.log(`  - 碎片ID: ${fid.substring(0, 12)}...`);
      }
      if (zombieFragments.length > 5) {
        console.log(`  ... 还有 ${zombieFragments.length - 5} 条未显示`);
      }
    } else {
      console.log("  无僵尸碎片，所有碎片都被至少搜索过一次！");
    }

    console.log(`\n📈 高频搜索词 (Top 5):`);
    for (const [word, count] of topQueries) {
      console.log(`  "${word}" — ${count} 次`);
    }

    console.log(`\n📋 汇总:`);
    console.log(`  总碎片数: ${allStats.size}`);
    console.log(`  有信号的碎片: ${sorted.filter(([, s]) => s.recallCount > 0).length}`);
    console.log(`  零召回碎片: ${sorted.filter(([, s]) => s.recallCount === 0).length}`);
    console.log(`  总信号记录: ${allSignals.length}`);

  } catch (e) {
    console.error("❌ 信号分析失败:", e.message);
    process.exit(1);
  }

  await ms.close();
})();
