"""Daqiang memory provider — bridges Hermes to the self-hosted 大强 memory system.

四层存储（L1 DREAM_MEMORY.md / L2 refined / L3 archived / L4 fragments），
数据在 MEMORY_SYSTEM_ROOT（默认 ~/Project/memory-system），与大强（OpenClaw）共用同一份库。

设计取舍：
- ``prefetch`` 直读 L1 文件（毫秒级），不走 CLI。CLI 每次启动都要初始化整个 LanceDB
  并重建 L1（实测 5-10 秒），放进每轮对话会拖死响应。
- 完整语义检索（向量 + BM25 + MMR 重排）只在工具调用时走 CLI —— 慢但准，用户愿意等。
- ``sync_turn`` 不再写库：对话采集由 Hermes 的 post_llm_call 钩子写 L4，
  再经做梦进 L2；插件若同时往 L2 写原始对话，同一段内容会存两份并挤占 L2 容量。
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import threading
from pathlib import Path
from typing import Any, Optional

from agent.memory_provider import MemoryProvider, RecallStatus

logger = logging.getLogger(__name__)

MEMORY_ROOT = Path(os.environ.get("MEMORY_SYSTEM_ROOT") or Path.home() / "Project" / "memory-system")
DREAM_MD = MEMORY_ROOT / "DREAM_MEMORY.md"
CLI_JS = MEMORY_ROOT / "bin" / "ov.js"

# L1 文件里每块记忆的分隔头
_BLOCK_RE = re.compile(r"^## 🧠 记忆：(.+?)\s*$", re.MULTILINE)
_TAGS_RE = re.compile(r"^\*\*标签\*\*[:：][ \t]*(.+)$", re.MULTILINE)
_SCORE_RE = re.compile(r"^\*\*评分\*\*[:：][ \t]*(\d+(?:\.\d+)?)", re.MULTILINE)

# CLI 结果行：[1] 正文...   （日志行是 [LanceDB]、[MemorySystem] 之类，不匹配）
_CLI_RESULT_RE = re.compile(r"^\[(\d+)\]\s*(.*)$")
# query 分词：英文单词 3 字母以上，中文 2-4 字滑窗
_WORD_RE = re.compile(r"[A-Za-z]{3,}|[\u4e00-\u9fff]{2,4}")

_MAX_ITEM_CHARS = 280
_PREFETCH_TOP_N = 3


def _run_cli(args: list[str], timeout: int = 45) -> Optional[str]:
    """调 memory-system 的 node CLI。

    成功返回 stdout；失败（超时 / 异常 / 非零退出码）返回 ``None``。
    绝不抛异常（记忆服务故障不能拖垮对话），但也绝不再把失败伪装成空结果。
    """
    try:
        done = subprocess.run(
            ["node", str(CLI_JS), *args],
            cwd=str(MEMORY_ROOT),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        logger.warning("daqiang CLI 超时 (%ss): %s", timeout, " ".join(args[:2]))
        return None
    except Exception as exc:  # noqa: BLE001 — 记忆服务故障不能拖垮对话
        logger.warning("daqiang CLI 调用失败: %s", exc)
        return None
    if done.returncode != 0:
        logger.warning(
            "daqiang CLI 退出码 %s: %s | stderr=%s",
            done.returncode, " ".join(args[:2]), (done.stderr or "")[:200],
        )
        return None
    return done.stdout or ""


def _parse_blocks(text: str) -> list[dict[str, Any]]:
    """把 DREAM_MEMORY.md 切成记忆块：{id, tags, score, body}。"""
    blocks: list[dict[str, Any]] = []
    marks = list(_BLOCK_RE.finditer(text))
    for i, m in enumerate(marks):
        start = m.end()
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        chunk = text[start:end].strip().strip("-").strip()
        tags_m = _TAGS_RE.search(chunk)
        score_m = _SCORE_RE.search(chunk)
        # 正文 = 去掉元信息行之后的剩余
        body_lines = [
            ln for ln in chunk.splitlines()
            if not ln.startswith("**") and ln.strip() and not set(ln.strip()) <= {"-"}
        ]
        body = " ".join(body_lines).strip()
        if not body:
            continue
        blocks.append({
            "id": m.group(1).strip(),
            "tags": tags_m.group(1).strip() if tags_m else "",
            "score": float(score_m.group(1)) if score_m else 0.0,
            "body": body,
        })
    return blocks


def _tokenize(query: str) -> list[str]:
    return [w.lower() for w in _WORD_RE.findall(query or "")]


def _score_block(block: dict[str, Any], words: list[str]) -> float:
    """标签命中权重 5，正文命中权重 1；再加一点评分基数。

    阈值：单词查询命中即可；多词查询要求至少两个词命中或标签命中，
    否则「不存在」这种常见词会把不相干的记忆全捞上来。
    """
    tags = block["tags"].lower()
    body = block["body"].lower()
    tag_hits = sum(1 for w in words if w in tags)
    body_hits = sum(1 for w in words if w in body)
    if len(words) >= 2 and tag_hits == 0 and body_hits < 2:
        return 0.0
    if tag_hits == 0 and body_hits == 0:
        return 0.0
    score = tag_hits * 5.0
    for w in words:
        if w in body:
            score += 1.0 + min(body.count(w), 3) * 0.5
    score += block["score"] * 0.05  # 高评分记忆略优先
    return score


class DaqiangMemoryProvider(MemoryProvider):
    """大强记忆系统 provider。"""

    def __init__(self) -> None:
        self._session_id = ""
        self._last_recall: Optional[RecallStatus] = None
        self._md_cache: tuple[float, list[dict[str, Any]]] | None = None
        self._cache_lock = threading.Lock()

    # -- 基本属性 --------------------------------------------------------

    @property
    def name(self) -> str:
        return "daqiang"

    def is_available(self) -> bool:
        try:
            return CLI_JS.exists() and DREAM_MD.exists()
        except OSError:
            return False

    def unavailable_reason(self) -> str:
        if not MEMORY_ROOT.exists():
            return f"记忆系统目录不存在: {MEMORY_ROOT}"
        if not CLI_JS.exists():
            return f"CLI 不存在: {CLI_JS}"
        if not DREAM_MD.exists():
            return f"L1 热记忆文件不存在: {DREAM_MD}"
        return ""

    # -- 生命周期 --------------------------------------------------------

    def initialize(self, session_id: str, **kwargs) -> None:
        self._session_id = session_id or ""
        logger.info("daqiang memory provider ready (session=%s)", self._session_id)

    def shutdown(self) -> None:
        """没有后台写线程了（采集已交回 Hermes post_llm_call 钩子 → L4）。"""
        return

    # -- 系统提示 --------------------------------------------------------

    def system_prompt_block(self) -> str:
        return (
            "记忆系统：daqiang（自建四层库，与大强共用）。\n"
            "需要回忆历史时调用 memory_search；用户让你记住某事时调用 memory_add。"
        )

    # -- 检索（每轮）-----------------------------------------------------

    def _load_blocks(self) -> list[dict[str, Any]]:
        """读 L1 并缓存；文件 mtime 变了才重读。"""
        try:
            mtime = DREAM_MD.stat().st_mtime
        except OSError:
            return []
        with self._cache_lock:
            if self._md_cache and self._md_cache[0] == mtime:
                return self._md_cache[1]
        try:
            text = DREAM_MD.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return []
        blocks = _parse_blocks(text)
        with self._cache_lock:
            self._md_cache = (mtime, blocks)
        return blocks

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        """快速召回：走 L1 文件匹配，毫秒级。"""
        self._last_recall = None
        words = _tokenize(query)
        if not words:
            return ""
        blocks = self._load_blocks()
        if not blocks:
            return ""
        ranked = sorted(blocks, key=lambda b: _score_block(b, words), reverse=True)
        hits = [b for b in ranked if _score_block(b, words) > 0][:_PREFETCH_TOP_N]
        if not hits:
            return ""
        self._last_recall = RecallStatus(provider_label="daqiang", count=len(hits))
        lines = ["<daqiang_memory>", "相关历史记忆："]
        for i, b in enumerate(hits, 1):
            body = b["body"]
            if len(body) > _MAX_ITEM_CHARS:
                body = body[:_MAX_ITEM_CHARS] + "…"
            tags = f"（{b['tags']}）" if b["tags"] else ""
            lines.append(f"{i}. {tags}{body}")
        lines.append("</daqiang_memory>")
        return "\n".join(lines)

    def recall_status(self) -> Optional[RecallStatus]:
        return self._last_recall

    # -- 采集 ------------------------------------------------------------
    # 对话采集统一由 Hermes 的 post_llm_call 钩子完成（hermes-post-llm-call.sh
    # → raw_fragments / L4），再经做梦进 L2。本插件不再往 L2 写原始对话，
    # 否则同一段对话会在 L4 和 L2 各存一份，还会挤占 L2 的容量上限。

    def sync_turn(
        self, user_content: str, assistant_content: str, *,
        session_id: str = "", messages: Optional[list[dict[str, Any]]] = None,
        turn_author: Optional[dict[str, Any]] = None,
    ) -> None:
        return

    # -- 工具 ------------------------------------------------------------

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        return [
            {
                "name": "memory_search",
                "description": "在大强记忆库里做完整语义检索（L1-L4 四层，向量+BM25+重排）。"
                               "查历史决策、偏好、以前做过的事时用它。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "检索词，中文即可"},
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "memory_add",
                "description": "往大强记忆库写一条记忆。用户明确说「记住」或交代长期事实时用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "content": {"type": "string", "description": "要记住的内容，一句话说清"},
                    },
                    "required": ["content"],
                },
            },
            {
                "name": "memory_stats",
                "description": "查看记忆库统计（各层条数、最近更新）。",
                "parameters": {"type": "object", "properties": {}},
            },
        ]

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs) -> str:
        if tool_name == "memory_search":
            query = str(args.get("query") or "").strip()
            if not query:
                return json.dumps({"error": "query 不能为空"}, ensure_ascii=False)
            out = _run_cli(["search", query], timeout=90)
            if out is None:
                return json.dumps({"error": "记忆检索失败", "query": query}, ensure_ascii=False)
            results = [
                m.group(2).strip()
                for line in out.splitlines()
                if (m := _CLI_RESULT_RE.match(line.strip()))
            ]
            results = [r for r in results if r]
            if not results:
                return json.dumps({"query": query, "count": 0, "results": []}, ensure_ascii=False)
            return json.dumps(
                {"query": query, "count": len(results), "results": results[:12]},
                ensure_ascii=False,
            )

        if tool_name == "memory_add":
            content = str(args.get("content") or "").strip()
            if not content:
                return json.dumps({"error": "content 不能为空"}, ensure_ascii=False)
            out = _run_cli(["add", content], timeout=90)
            if out is None:
                return json.dumps({"ok": False, "error": "写入失败", "saved": None}, ensure_ascii=False)
            return json.dumps({"ok": True, "saved": content[:120]}, ensure_ascii=False)

        if tool_name == "memory_stats":
            out = _run_cli(["stats"], timeout=90)
            if out is None:
                return json.dumps({"error": "读取统计失败"}, ensure_ascii=False)
            clean = "\n".join(
                ln for ln in out.splitlines() if not ln.startswith("[")
            ).strip()
            return json.dumps({"stats": clean[:2000]}, ensure_ascii=False)

        return json.dumps({"error": f"未知工具 {tool_name}"}, ensure_ascii=False)


def register_memory_provider() -> MemoryProvider:
    """插件入口：Hermes 用这个函数拿到 provider 实例。"""
    return DaqiangMemoryProvider()
