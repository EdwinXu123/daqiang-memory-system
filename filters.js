// 碎片采集的共用过滤规则：OpenClaw save-fragment/handler.js 与 Hermes
// hermes-post-llm-call.mjs 都从这里取，避免两边规则再次漂移。
// 只做「明显不是对话内容」的判定，不做摘要、不按长短砍。

const MAX_TOKEN_CHARS = 3000;

const HEARTBEAT_RE = /^\[?HEARTBEAT(?:_OK)?\]?$/i;

// 系统注入的后台任务进度通知，不是人说的话
const BACKGROUND_RE = /^\[(IMPORTANT: )?Background process\b/;

/** 心跳提示整条：HEARTBEAT / HEARTBEAT_OK / [HEARTBEAT]（正文提到心跳不算） */
function isHeartbeatOnly(content) {
  return HEARTBEAT_RE.test(String(content || '').trim());
}

/** 后台任务进度通知 */
function isBackgroundNotice(content) {
  return BACKGROUND_RE.test(String(content || '').trim());
}

/** 空回复占位 */
function isNoReply(content) {
  return String(content || '').trim() === 'NO_REPLY';
}

/**
 * 超长无断词垃圾：base64、data URL、压成一行的 JSON 都不带断词，
 * 会出现几千上万字符的连续 token；正常代码和日志有换行、缩进和空格。
 */
function isJunkBlob(content) {
  const s = String(content || '');
  if (s.length < MAX_TOKEN_CHARS) return false;
  let longest = 0;
  for (const token of s.split(/\s+/)) {
    if (token.length > longest) longest = token.length;
    if (longest > MAX_TOKEN_CHARS) return true;
  }
  return false;
}

module.exports = {
  MAX_TOKEN_CHARS,
  isHeartbeatOnly,
  isBackgroundNotice,
  isNoReply,
  isJunkBlob,
};
