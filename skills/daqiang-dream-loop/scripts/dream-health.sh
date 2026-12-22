#!/bin/bash
# 大强记忆系统 Dream Loop 只读体检
# 用法: bash ~/.hermes/skills/daqiang-dream-loop/scripts/dream-health.sh
# 纯只读：不触发 dream、不写库、不动 plist

ROOT="${MEMORY_SYSTEM_ROOT:-$HOME/Project/memory-system}"
DATA="$ROOT/data"
PLIST="$HOME/Library/LaunchAgents/com.daqiang.memory-dream.plist"

echo "==== 1. 业务层：最近 7 天的 dream 运行记录（权威证据）===="
if compgen -G "$DATA/dream_events_*.csv" > /dev/null 2>&1; then
  for f in $(ls -1t "$DATA"/dream_events_*.csv 2>/dev/null | head -7 | sort); do
    echo -n "  $(basename "$f" .csv): "
    grep "process_start" "$f" 2>/dev/null | cut -c1-19 | tr '\n' ' '
    echo
  done
else
  echo "  !! 没有任何 dream_events_*.csv —— dream 从未成功运行过"
fi

echo
echo "==== 2. 收尾状态（exit code 0 = 成功）===="
TODAY="$DATA/dream_events_$(date +%Y%m%d).csv"
if [ -f "$TODAY" ]; then
  echo "  今日启动次数: $(grep -c 'process_start' "$TODAY")"
  grep "process_end" "$TODAY" 2>/dev/null | tail -3 | sed 's/^/  /'
  grep "process_end" "$TODAY" > /dev/null 2>&1 || echo "  ⚠ 有启动但没有 process_end（中途被杀/超时）"
else
  echo "  今天还没有记录（凌晨 3 点前属正常）"
  LAST=$(ls -1t "$DATA"/dream_events_*.csv 2>/dev/null | head -1)
  if [ -n "$LAST" ]; then
    echo "  最近一份: $(basename "$LAST")"
    grep "process_end" "$LAST" 2>/dev/null | tail -2 | sed 's/^/    /'
  fi
fi

echo
echo "==== 3. 碎片水位 ===="
if [ -d "$ROOT" ]; then
  ( cd "$ROOT" && node -e "
const l=require('@lancedb/lancedb');
(async()=>{
  const db=await l.connect(process.env.HOME+'/Project/memory-system/data/raw_fragments_db.lance');
  for(const n of (await db.tableNames()).sort()){
    const t=await db.openTable(n);
    console.log('  '+n.padEnd(20)+await t.countRows());
  }
  const t=await db.openTable('raw_fragments');
  const rows=await t.query().select(['is_dreamed']).limit(500000).toArray();
  let u=0; for(const r of rows) if(!r.is_dreamed) u++;
  console.log('  undreamed = '+u+(u>50?'  ⚠ 危险':(u>=10?'  ⚠ 警告':'')));
})().catch(e=>console.log('  !! LanceDB 查询失败: '+e.message));
" ) || echo "  !! node 执行失败（依赖按 cwd 解析，需在 $ROOT 内运行）"
else
  echo "  !! 项目目录不存在: $ROOT"
fi

echo
echo "==== 4. 触发器层（仅供参考，不能据此判定业务停摆）===="
launchctl list 2>/dev/null | grep -iE "daqiang|memory-hook" | sed 's/^/  /' \
  || echo "  未找到相关 LaunchAgent"
# 三列 = PID / 上次退出码 / label；PID 为 - 表示当前没跑（定时任务没到点属正常）
NODEBIN=$(plutil -extract ProgramArguments.0 raw -o - "$PLIST" 2>/dev/null)
if [ -n "$NODEBIN" ]; then
  echo "  plist node 路径: $NODEBIN"
  if [ ! -x "$NODEBIN" ]; then
    echo "  ⚠ 该路径不存在/不可执行 → 这个触发器是死的。但第 1 节有记录就说明 dream 由别的触发器拉起，不是故障。"
  fi
else
  echo "  (plist 不存在或读取失败: $PLIST)"
fi
echo -n "  hook 进程 PID: "
ps aux 2>/dev/null | grep "save-fragment/handler.js" | grep -v grep | awk '{print $2}' | tr '\n' ' '
echo

echo
echo "==== 结论看第 1 节：有 process_start 就是活着 ===="
