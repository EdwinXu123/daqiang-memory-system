#!/usr/bin/env node
// Usage: node day-activity.cjs [YYYY-MM-DD | Nh] [agentRegex]
//   YYYY-MM-DD : that day's activity, 00:00-24:00 Asia/Shanghai (default: today)
//   Nh (e.g. 3h): the most recent N hours up to now
// Queries the shared 大强 memory raw_fragments table. @lancedb is required via
// absolute path into the memory-system repo's node_modules. timestamp is a
// BigInt of ms — convert with Number() before Date/Math.
const lancedb = require("/Users/edwin/Project/memory-system/node_modules/@lancedb/lancedb");
const DB = "/Users/edwin/Project/memory-system/data/raw_fragments_db.lance";

const rawArg = process.argv[2];
const agentRe = process.argv[3] ? new RegExp(process.argv[3], "i") : null;

let start, end, label;
const hoursM = rawArg ? rawArg.match(/^(\d+)h$/) : null;
if (hoursM) {
  const h = parseInt(hoursM[1], 10);
  end = Date.now();
  start = end - h * 3600000;
  label = `last ${h}h`;
} else {
  const day = rawArg || new Date().toLocaleDateString("sv-SE");
  start = new Date(day + "T00:00:00+08:00").getTime();
  end = start + 86400000;
  label = `day=${day}`;
}

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable("raw_fragments");
  const rows = await t.query().select(["agent", "timestamp", "content", "tags"]).limit(100000).toArray();
  const ts0 = rows[0] ? Number(rows[0].timestamp) : null;
  console.log(`[sanity] rows=${rows.length} raw_ts(first)=${rows[0] ? rows[0].timestamp : "n/a"} parsed(first)=${ts0 ? new Date(ts0).toLocaleString("zh-CN") : "n/a"}`);
  let hit = rows.filter((r) => {
    const ts = Number(r.timestamp);
    return ts >= start && ts < end;
  });
  if (agentRe) hit = hit.filter((r) => agentRe.test(r.agent || ""));
  hit.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  const byAgent = {};
  for (const r of hit) (byAgent[r.agent || "unknown"] ||= []).push(r);
  console.log(`${label} agents=${Object.keys(byAgent).join(",") || "(none)"} matching=${hit.length}`);
  for (const [k, v] of Object.entries(byAgent)) {
    const lo = new Date(Number(v[0].timestamp)).toLocaleString("zh-CN", { hour12: false });
    const hi = new Date(Number(v[v.length - 1].timestamp)).toLocaleString("zh-CN", { hour12: false });
    console.log(`\n### agent=${k} count=${v.length} range=${lo} ~ ${hi}`);
    for (const r of v) {
      let c = String(r.content ?? "");
      try { const j = JSON.parse(c); c = j.content ?? j.text ?? c; } catch {}
      console.log(`${new Date(Number(r.timestamp)).toLocaleString("zh-CN", { hour12: false })} | ${c.replace(/\s+/g, " ").trim().slice(0, 140)}`);
    }
  }
})().catch((e) => { console.error("ERR:", e.message); process.exit(1); });
