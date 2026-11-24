#!/usr/bin/env python3
"""
Markdown 编辑器后端（新流程：Next.js + D1 + R2）

改造点（vs 老 Hugo 版本）：
1. 草稿 MD 永远在 _drafts/，不搬文件；状态用 front matter 区分
2. 新增 /api/publish — multipart POST 到新站 /api/admin/publish
3. 新增 /api/list-prompt — GET 新站 /api/admin/list-prompt?slug=...
4. 新增 /api/cleanup — 一键清理已发布草稿（二次校验 D1）
5. 文件列表按状态分 tab：待编辑 / 已发布 / 失败
6. 数据 YAML（data/models.yaml, data/tags.yaml）保留兼容，但 tag/model 选择现在只走 front matter 数组
7. 不再与 git 耦合，不做 `git status` 检查
"""

import os
import re
import json
import shutil
import time
import sys
import threading
import urllib.request
import urllib.parse
import urllib.error
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote
from typing import Any, Deque, Dict, List, Optional, Set, Tuple

import yaml

# ============================================================
# 路径配置
# ============================================================
PROJECT_ROOT = Path(__file__).parent.parent.parent.resolve()

# 草稿内容目录（永远不变，不再区分 draft/published 文件夹）
DRAFT_CONTENT_DIR = PROJECT_ROOT / "content" / "_drafts" / "prompts"
# 草稿素材目录
DRAFT_STATIC_DIR = PROJECT_ROOT / "static" / "_drafts" / "prompts"
# 数据目录（models.yaml / tags.yaml 兼容保留，可选）
DATA_DIR = PROJECT_ROOT / "data"

# 临时上传目录（清理已发布草稿前暂存？）
TEMP_DIR = PROJECT_ROOT / "tools" / "md-editor" / ".tmp"

# 新站 publish 端点（在 .dev.vars 里配：NEW_SITE_PUBLISH_URL / NEW_SITE_LIST_PROMPT_URL / NEW_SITE_ADMIN_SECRET）
def _load_dev_vars() -> Dict[str, str]:
    """简易 .dev.vars 加载（KEY=VALUE 格式，# 开头注释）"""
    out: Dict[str, str] = {}
    p = PROJECT_ROOT / ".dev.vars"
    if not p.exists():
        return out
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out

_DEV_VARS = _load_dev_vars()
NEW_SITE_PUBLISH_URL = _DEV_VARS.get(
    "NEW_SITE_PUBLISH_URL",
    "https://awesome-video-prompts-nextjs.semonxue.workers.dev/api/admin/publish",
)
NEW_SITE_LIST_PROMPT_URL = _DEV_VARS.get(
    "NEW_SITE_LIST_PROMPT_URL",
    "https://awesome-video-prompts-nextjs.semonxue.workers.dev/api/admin/list-prompt",
)
NEW_SITE_ADMIN_SECRET = _DEV_VARS.get("NEW_SITE_ADMIN_SECRET", "")
# 聚合缓存重建端点（批量发布结束后统一调一次）
NEW_SITE_REBUILD_URL = _DEV_VARS.get(
    "NEW_SITE_REBUILD_URL",
    NEW_SITE_PUBLISH_URL.replace("/publish", "/rebuild-aggregates"),
)

# D: 发布批次延迟（秒）。可在 .dev.vars 覆盖：MD_EDITOR_PUBLISH_DELAY_SECONDS=0 表示立刻发布
QUEUE_DELAY_SECONDS = int(_DEV_VARS.get("MD_EDITOR_PUBLISH_DELAY_SECONDS", "60"))

# 2026-11-17 发布提速：批量发布时每条只写 D1+R2 媒体，整批结束再统一重建一次聚合缓存。
# 设为 0 可退回"每条发布都重建"的旧行为。
DEFER_AGGREGATE_REBUILD = _DEV_VARS.get("MD_EDITOR_DEFER_REBUILD", "1") != "0"

# 调线上 admin API 的超时（秒）。
# 历史 bug：http_get_json 里裸用了未定义的 timeout → NameError 被兜成 HTTP 0，
# 清理时每个草稿都报 "remote check failed: HTTP 0"（等于什么都没删）。
HTTP_TIMEOUT_SECONDS = int(_DEV_VARS.get("MD_EDITOR_HTTP_TIMEOUT", "30"))
# 清理时并发校验线上存在性的线程数（每个候选一个 list-prompt 请求）。
# 串行时 500 个草稿要等 2~3 分钟，并发 6 后十几秒完成。
CLEANUP_CHECK_WORKERS = max(1, int(_DEV_VARS.get("MD_EDITOR_CLEANUP_WORKERS", "6")))




# ============================================================
# 状态判定（解析 front matter）
# ============================================================
def parse_publish_status_from_data(fm: Dict[str, Any]) -> str:
    """
    返回草稿状态（基于已解析的 data dict，json/md 通用）：
      - "queued"      — 已入发布队列（publish_queued_at 有值，未完成）
      - "unpublished" — 还没发过（published: false 或没字段）
      - "published"   — 成功发布过（published: true 且 published_error 为空）
      - "failed"      — 发布失败（published_error 不为空）
    """
    if not fm:
        return "unpublished"
    # queued 优先级最高：标记了就是在队列里
    if has_publish_queued(fm):
        return "queued"
    error = fm.get("published_error")
    if error and str(error).strip() and str(error).lower() not in ("null", "none"):
        return "failed"
    published = parse_boolish(fm.get("published", False))
    if published:
        return "published"
    return "unpublished"


def parse_publish_status(content: str) -> str:
    """兼容入口：接收 md 或 json 原始文本，返回草稿状态"""
    fmt = detect_format_from_content(content)
    return parse_publish_status_from_data(parse_data(content, fmt))


def has_publish_queued(fm: Dict[str, Any]) -> bool:
    """front matter 是否有 publish_queued_at 标记（即在队列里）"""
    v = fm.get("publish_queued_at")
    if v is None:
        return False
    s = str(v).strip()
    if not s or s.lower() in ("null", "none"):
        return False
    return True


def set_publish_queued_in_fm(fm: Dict[str, Any]) -> Dict[str, Any]:
    """把 md 标记为队列中：写 publish_queued_at，清掉旧的 published/error 状态"""
    out = dict(fm)
    out["publish_queued_at"] = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    out["published"] = False
    out["published_at"] = None
    out["published_slug"] = None
    out["published_error"] = None
    out["draft"] = True
    return out


def clear_publish_queued_in_fm(fm: Dict[str, Any]) -> Dict[str, Any]:
    """清掉 publish_queued_at 标记（worker 处理完调用）"""
    out = dict(fm)
    out["publish_queued_at"] = None
    return out


def parse_boolish(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        v = value.strip().lower()
        if v in {"true", "yes", "on", "1"}:
            return True
        if v in {"false", "no", "off", "0", ""}:
            return False
    return bool(value)


def parse_fm(content: str) -> Dict[str, Any]:
    """解析 YAML front matter，front matter 起始为 --- 单独一行"""
    if not content.startswith("---"):
        return {}
    parts = content.split("---", 2)
    if len(parts) < 3:
        return {}
    try:
        fm = yaml.safe_load(parts[1]) or {}
        return fm if isinstance(fm, dict) else {}
    except yaml.YAMLError:
        return {}


# ============================================================
# 双格式抽象（json 优先，md fallback）
# 草稿文件后缀：.json（新） / .md（存量，保持原格式读写）
# ============================================================
DRAFT_SUFFIXES = (".md", ".json")


def detect_format(path: Path) -> str:
    """根据文件后缀判断格式: 'json' | 'md'"""
    return "json" if path.suffix.lower() == ".json" else "md"


def detect_format_from_content(content: str) -> str:
    """根据内容判断格式：以 { 开头视为 json，否则视为 md"""
    return "json" if content.lstrip().startswith("{") else "md"


def parse_data(raw: str, fmt: str) -> Dict[str, Any]:
    """按格式解析草稿内容为 data dict"""
    if fmt == "json":
        try:
            data = json.loads(raw)
            return data if isinstance(data, dict) else {}
        except json.JSONDecodeError:
            return {}
    return parse_fm(raw)


def body_from_raw(raw: str, fmt: str) -> str:
    """提取 body（仅 md 有；json 无 body 概念）"""
    if fmt == "json":
        return ""
    parts = raw.split("---", 2)
    return parts[2].lstrip() if len(parts) >= 3 else ""


def iter_draft_files():
    """遍历草稿目录下所有 .md 和 .json 文件（按路径排序）"""
    if not DRAFT_CONTENT_DIR.exists():
        return
    for mf in sorted(DRAFT_CONTENT_DIR.rglob("*")):
        if mf.is_file() and mf.suffix.lower() in DRAFT_SUFFIXES:
            yield mf


# 合并推文串还原的提示词时写入的溯源标记
# 只匹配到 "recovered from author"：来源可能是 thread reply / self-quote 等，
# 用完整精确串会在换一种来源写法时静默失配（草稿不会置顶也不会高亮）。
RECOVERED_MARKER = "recovered from author"


def has_recovered_prompt(fm: Dict[str, Any]) -> bool:
    """是否是从作者自回复里还原过提示词的草稿。

    还原流程（tools/prompts.py apply 的 recovered_prompt）会在 description 末尾追加
    "----- Prompt (recovered from author's thread reply <id>) -----"，
    这里直接按标记判断，md / json 两种格式都适用，且无需改数据结构。
    """
    return RECOVERED_MARKER in str(fm.get("description") or "")


# 人工审核档位（正文点名模型 + 含完整提示词原文 → 值得优先看）
# 写入草稿 front matter 的 review_tier 字段：A=两者俱全，B=提示词在回复里
REVIEW_TIER_KEY = "review_tier"
REVIEW_TIER_ORDER = {"A": 0, "B": 1}


def get_review_tier(fm: Dict[str, Any]) -> str:
    """读取人工审核档位（A/B/其它），非 A/B 返回空串。"""
    tier = str(fm.get(REVIEW_TIER_KEY) or "").strip().upper()
    return tier if tier in REVIEW_TIER_ORDER else ""


def read_draft(path: Path) -> Optional[Dict[str, Any]]:
    """读取草稿 → { path, data, raw, format, body }；失败返回 None"""
    if not path.exists():
        return None
    try:
        raw = path.read_text(encoding="utf-8")
    except Exception:
        return None
    fmt = detect_format(path)
    return {
        "path": path,
        "data": parse_data(raw, fmt),
        "raw": raw,
        "format": fmt,
        "body": body_from_raw(raw, fmt),
    }


def build_content(data: Dict[str, Any], body: str, fmt: str) -> str:
    """按格式序列化草稿内容（json 无 body；md 用 front matter + body）"""
    if fmt == "json":
        return json.dumps(data, ensure_ascii=False, indent=2)
    return build_markdown_content(data, body)


def write_draft(path: Path, data: Dict[str, Any], body: str, fmt: str) -> None:
    """按原格式原子写回草稿"""
    content = build_content(data, body, fmt)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{uuid.uuid4().hex[:8]}")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)


def get_published_at(fm: Dict[str, Any]) -> Optional[str]:
    v = fm.get("published_at")
    if v is None or v == "" or (isinstance(v, str) and v.lower() in ("null", "none")):
        return None
    return str(v)


def get_published_slug(fm: Dict[str, Any]) -> Optional[str]:
    v = fm.get("published_slug")
    if v is None or v == "" or (isinstance(v, str) and v.lower() in ("null", "none")):
        return None
    return str(v)


def get_published_error(fm: Dict[str, Any]) -> Optional[str]:
    v = fm.get("published_error")
    if v is None or v == "" or (isinstance(v, str) and v.lower() in ("null", "none")):
        return None
    return str(v)


# ============================================================
# 路径解析
# ============================================================
def get_prompt_path_info(file_path: Path) -> Optional[Tuple[str, str]]:
    """
    从 _drafts 草稿路径提取 (yearMonth, slug)
    例：content/_drafts/prompts/2026-06/foo-bar.md
        → ("2026-06", "foo-bar")
    例：content/_drafts/prompts/2026-06/foo-bar.json
        → ("2026-06", "foo-bar")
    """
    try:
        rel = file_path.relative_to(DRAFT_CONTENT_DIR)
    except ValueError:
        return None
    parts = rel.parts
    if len(parts) != 2 or not parts[0]:
        return None
    name = parts[1]
    if not (name.endswith(".md") or name.endswith(".json")):
        return None
    year_month = parts[0]
    slug = name[: -len(Path(name).suffix)]  # 去 .md / .json
    return year_month, slug


def get_asset_dir(year_month: str, slug: str) -> Path:
    return DRAFT_STATIC_DIR / year_month / slug


# ============================================================
# 写 front matter（保留原 key 顺序，注入状态字段）
# ============================================================
def build_markdown_content(fm: Dict[str, Any], body: str) -> str:
    """序列化 front matter + body 回到 markdown 文本"""

    class CustomDumper(yaml.SafeDumper):
        def represent_scalar(self, tag, value, style=None):
            if isinstance(value, str) and "\n" in value.strip() and not value.startswith("|") and not value.startswith(">"):
                style = "|"
            return super().represent_scalar(tag, value, style)

    yaml_str = yaml.dump(
        fm,
        Dumper=CustomDumper,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
    )
    return f"---\n{yaml_str}---\n\n{body}"


def update_publish_status_in_fm(
    fm: Dict[str, Any],
    *,
    success: bool,
    published_at: Optional[str] = None,
    published_slug: Optional[str] = None,
    error: Optional[str] = None,
) -> Dict[str, Any]:
    """返回更新后的 fm 副本（不修改入参）"""
    out = dict(fm)
    if success:
        out["published"] = True
        out["published_at"] = published_at or datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        # 2026-11-17：单独记一份"媒体最后一次成功发布的时刻"。
        # 不能直接用 published_at —— 草稿一旦重新入队，set_publish_queued_in_fm 会把
        # published / published_at 清成 False/None（UI 靠它显示 pending），
        # worker 读到的就是"从没发布过"，媒体跳过判断永远失效。
        out["media_published_at"] = out["published_at"]
        if published_slug:
            out["published_slug"] = published_slug
        out["published_error"] = None
    else:
        out["published"] = False
        out["published_at"] = None
        out["published_error"] = (error or "Unknown error")[:500]  # 截断防爆
    # draft 字段兼容保留：草稿永远是 true，标记给人看
    out["draft"] = True
    return out


# ============================================================
# 发布队列（内存 deque + 单 worker 线程 + front matter 记账）
# ============================================================
_pending_paths: Deque[str] = deque()
_pending_set: Set[str] = set()  # 去重
_pending_lock = threading.Lock()
_pending_event = threading.Event()
_worker_thread: Optional[threading.Thread] = None


def enqueue_publish(rel_path: str) -> bool:
    """加入队列。如果已经在队列里则跳过（返回 False）。"""
    with _pending_lock:
        if rel_path in _pending_set:
            return False
        _pending_paths.append(rel_path)
        _pending_set.add(rel_path)
    _pending_event.set()
    return True


def dequeue_publish() -> Optional[str]:
    """从队列里取一个 path（取不到返回 None）。"""
    with _pending_lock:
        if not _pending_paths:
            return None
        path = _pending_paths.popleft()
        _pending_set.discard(path)
    return path


def queue_snapshot() -> List[str]:
    """当前队列里所有 path（快照，仅供查询）"""
    with _pending_lock:
        return list(_pending_paths)


def count_fs_queued() -> int:
    """统计文件系统上还在队列里（publish_queued_at 有值）的草稿数量（md/json 通用）"""
    if not DRAFT_CONTENT_DIR.exists():
        return 0
    count = 0
    for mf in iter_draft_files():
        draft = read_draft(mf)
        if not draft:
            continue
        if has_publish_queued(draft["data"]):
            count += 1
    return count


def _parse_iso_dt(s):
    if not s:
        return None
    try:
        if isinstance(s, datetime):
            return s.timestamp()
        s = str(s).strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def media_unchanged_since_publish(fm: Dict[str, Any], asset_dir: Path) -> bool:
    """
    媒体文件自上次成功发布后没改动过 → 本次发布可以跳过重传 cover/video。

    判定：published && published_at 可解析，且 cover.jpg / video.mp4 里存在的那些
    文件的 mtime 都不晚于 published_at。任一文件被替换/重新生成 → mtime 变新 → 重传。

    收益（2026-11-17 实测）：1MB 视频经代理上传到 workers.dev 要 3~6s，
    而绝大多数"重新发布"只改了 title/tags，媒体根本没变。
    """
    # 注意：不能用 fm["published"] 做前置条件 —— 入队时它会被清成 False。
    ts = _parse_iso_dt(fm.get("media_published_at") or fm.get("published_at"))
    if ts is None:
        return False
    files = [p for p in (asset_dir / "cover.jpg", asset_dir / "video.mp4") if p.exists()]
    if not files:
        return False
    # 严格比较：published_at 只到秒，媒体文件正常都早于它；加了容差会把
    # "刚发布完 1 秒内又换了视频"这种改动误判成未变。
    return all(p.stat().st_mtime <= ts for p in files)


def scanned_queued():
    """扫 fs，返回 {count, earliest_publish_at, batch_size}"""
    if not DRAFT_CONTENT_DIR.exists():
        return {"count": 0, "earliest_publish_at": None, "batch_size": 0}
    times = []
    for mf in iter_draft_files():
        draft = read_draft(mf)
        if not draft:
            continue
        if has_publish_queued(draft["data"]):
            t = _parse_iso_dt(draft["data"].get("publish_queued_at"))
            if t is not None:
                times.append(t)
    if not times:
        return {"count": 0, "earliest_publish_at": None, "batch_size": 0}
    times.sort()
    earliest = times[0]
    if QUEUE_DELAY_SECONDS <= 0:
        batch_size = len(times)
        earliest_publish = earliest
    else:
        window_end = earliest + max(QUEUE_DELAY_SECONDS, 5)
        batch_size = sum(1 for t in times if t <= window_end)
        earliest_publish = earliest + QUEUE_DELAY_SECONDS
    return {
        "count": len(times),
        "earliest_publish_at": datetime.fromtimestamp(earliest_publish, tz=timezone.utc).astimezone().isoformat(timespec="seconds"),
        "batch_size": batch_size,
    }


def flush_queued_to_past():
    """/api/flush-queue 调用：把所有 publish_queued_at 改到过去，唤醒 worker 立刻处理"""
    if not DRAFT_CONTENT_DIR.exists():
        return 0
    past_iso = "1970-01-01T00:00:00+00:00"
    touched = 0
    for mf in iter_draft_files():
        draft = read_draft(mf)
        if not draft:
            continue
        if has_publish_queued(draft["data"]):
            new_fm = dict(draft["data"])
            new_fm["publish_queued_at"] = past_iso
            try:
                write_draft(mf, new_fm, draft["body"], draft["format"])
                touched += 1
            except Exception as e:
                print(f"[flush_queue] 写 {mf} 失败: {e}")
    if touched:
        _pending_event.set()
    return touched


# ============================================================
# 发布核心（handler 和 worker 共用）
# ============================================================
def _to_jsonable(v: Any) -> Any:
    """yaml 解析出来的 datetime/date 转 ISO 字符串（避免 json.dumps TypeError）"""
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    if isinstance(v, datetime):
        return v.isoformat()
    try:
        import datetime as _dt
        if isinstance(v, _dt.date):
            return v.isoformat()
    except Exception:
        pass
    if isinstance(v, list):
        return [_to_jsonable(x) for x in v]
    return str(v)


def publish_one(rel_path: str, rebuild: bool = True) -> Dict[str, Any]:
    """
    执行一次发布（读草稿 → 构造 multipart → 调新站 → 写状态，md/json 通用）。
    返回 dict 含 success/error/operation/slug/uploaded 等。
    worker 和 handle_publish 都调这个函数；区别是 worker 不阻塞 HTTP 请求。
    """
    full = (PROJECT_ROOT / rel_path).resolve()
    try:
        full.relative_to(DRAFT_CONTENT_DIR)
    except ValueError:
        return {"success": False, "error": f"file not in drafts dir: {rel_path}"}
    if not full.exists():
        return {"success": False, "error": f"file not found: {rel_path}"}
    info = get_prompt_path_info(full)
    if not info:
        return {"success": False, "error": f"invalid path layout: {rel_path}"}
    year_month, slug = info

    draft = read_draft(full)
    if not draft:
        return {"success": False, "error": f"read failed: {rel_path}"}
    fm = draft["data"]
    fmt = draft["format"]
    body_text = draft["body"]

    # 构造 multipart 字段
    fm_payload = {
        "title": _to_jsonable(fm.get("title")),
        "description": _to_jsonable(fm.get("description")),
        "author": _to_jsonable(fm.get("author")),
        "source_url": _to_jsonable(fm.get("source_url")),
        "post_date": _to_jsonable(fm.get("post_date") or fm.get("date")),
        "tags": _to_jsonable(fm.get("tags")) if isinstance(fm.get("tags"), list) else None,
        "models": _to_jsonable(fm.get("models")) if isinstance(fm.get("models"), list) else None,
    }
    fm_payload = {k: v for k, v in fm_payload.items() if v is not None}

    fields = {
        "slug": slug,
        "frontmatter": json.dumps(fm_payload, ensure_ascii=False),
        # rebuild=0 时服务端只写 D1 + R2 媒体，聚合缓存由批次结束后统一重建
        "rebuild": "1" if rebuild else "0",
    }

    files: Dict[str, Tuple[str, bytes, str]] = {}
    asset_dir = get_asset_dir(year_month, slug)
    cover_path = asset_dir / "cover.jpg"
    video_path = asset_dir / "video.mp4"
    if media_unchanged_since_publish(fm, asset_dir):
        print(f"[publish] 媒体自上次发布未变，跳过重传：{rel_path}")
    else:
        if cover_path.exists():
            files["cover"] = ("cover.jpg", cover_path.read_bytes(), "image/jpeg")
        if video_path.exists():
            files["video"] = ("video.mp4", video_path.read_bytes(), "video/mp4")

    # 调新站
    status, resp_text = http_multipart_post(
        NEW_SITE_PUBLISH_URL, fields, files, NEW_SITE_ADMIN_SECRET
    )
    try:
        resp = json.loads(resp_text)
    except Exception:
        resp = {"raw": resp_text}

    success = status == 200 and resp.get("ok") is True

    if success:
        new_fm = update_publish_status_in_fm(
            fm,
            success=True,
            published_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            published_slug=resp.get("slug", slug),
        )
    else:
        err_msg = (resp.get("error") if isinstance(resp, dict) else None) or f"HTTP {status}"
        new_fm = update_publish_status_in_fm(fm, success=False, error=err_msg)
    # 清掉队列标记
    new_fm = clear_publish_queued_in_fm(new_fm)
    try:
        write_draft(full, new_fm, body_text, fmt)
    except Exception as e:
        return {"success": success, "warning": f"online updated but local status write failed: {e}"}

    if success:
        return {
            "success": True,
            "operation": resp.get("operation"),
            "slug": resp.get("slug"),
            "uploaded": resp.get("uploaded"),
            "revalidated": resp.get("revalidated"),
        }
    return {
        "success": False,
        "error": (resp.get("error") if isinstance(resp, dict) else None) or f"HTTP {status}",
        "status": status,
        "remote_response": resp,
    }


def _mark_failed_in_fm(rel_path: str, error_msg: str) -> None:
    """worker 兜底：把异常路径的草稿标记成 failed 状态（写 published_error + 清 publish_queued_at，md/json 通用）"""
    full = (PROJECT_ROOT / rel_path).resolve()
    if not full.exists():
        return
    try:
        draft = read_draft(full)
        if not draft:
            return
        new_fm = update_publish_status_in_fm(draft["data"], success=False, error=f"Worker exception: {error_msg}")
        new_fm = clear_publish_queued_in_fm(new_fm)
        write_draft(full, new_fm, draft["body"], draft["format"])
    except Exception as e:
        print(f"[worker] mark failed error for {rel_path}: {e}")


# 最近一次聚合重建结果（供 /api/queue 展示 + 排查）
_last_rebuild: Dict[str, Any] = {"at": None, "ok": None, "duration_ms": None, "count": 0}


def rebuild_aggregates(published_count: int = 0) -> Dict[str, Any]:
    """
    批次结束后统一重建 R2 聚合缓存（related-map / adjacent-map / counts / tag-stats ...）。

    为什么要有这一步：publish 时传了 rebuild=0，服务端只写 D1 + R2 媒体，
    如果把全站聚合留给"每条发布"，批量发 N 条就白做 N 次全站重建。
    这里整批只做一次，N 条发布的总耗时从 N×48s 降到 N×2~5s + 一次重建。
    """
    if not NEW_SITE_REBUILD_URL or not NEW_SITE_ADMIN_SECRET:
        return {"ok": False, "error": "NEW_SITE_REBUILD_URL / NEW_SITE_ADMIN_SECRET 未配置"}
    t0 = time.time()
    status = 0
    data: Any = None
    error = None
    try:
        status, data = http_post_json(NEW_SITE_REBUILD_URL, {}, NEW_SITE_ADMIN_SECRET, timeout=180)
    except Exception as e:
        error = f"{type(e).__name__}: {e}"
    duration_ms = int((time.time() - t0) * 1000)
    ok = status == 200 and isinstance(data, dict) and bool(data.get("ok"))
    info = {
        "at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "ok": ok,
        "status": status,
        "duration_ms": duration_ms,
        "count": published_count,
        "server_duration_ms": data.get("durationMs") if isinstance(data, dict) else None,
        "had_dirty_marker": data.get("hadDirtyMarker") if isinstance(data, dict) else None,
        "error": error or (None if ok else (data if isinstance(data, dict) else str(data))),
    }
    _last_rebuild.update(info)
    if ok:
        print(
            f"[worker] 聚合重建完成：{published_count} 条发布后一次重建，"
            f"耗时 {duration_ms}ms（服务端 {info['server_duration_ms']}ms）"
        )
    else:
        print(f"[worker] 聚合重建失败 status={status} {error or data}")
    return info


def worker_loop() -> None:
    """单 worker 线程：阻塞等 Event 信号，循环处理队列；启动时扫草稿做 crash recovery（md/json 通用）"""
    print("[worker] 启动，开始 crash recovery 扫描...")
    recovered = 0
    if DRAFT_CONTENT_DIR.exists():
        for mf in iter_draft_files():
            draft = read_draft(mf)
            if not draft:
                continue
            if has_publish_queued(draft["data"]):
                rel = str(mf.relative_to(PROJECT_ROOT))
                if enqueue_publish(rel):
                    recovered += 1
    if recovered:
        print(f"[worker] crash recovery: 恢复 {recovered} 个队列中的草稿")
    else:
        print("[worker] crash recovery: 无遗留任务")

    print(f"[worker] 主循环开始（批次延迟 {QUEUE_DELAY_SECONDS}s）")
    while True:
        # 计算「最早 publish_queued_at + DELAY」的过期时间，决定这次要等多久
        earliest_expires = None
        if DRAFT_CONTENT_DIR.exists():
            for mf in iter_draft_files():
                draft = read_draft(mf)
                if not draft or not has_publish_queued(draft["data"]):
                    continue
                t = _parse_iso_dt(draft["data"].get("publish_queued_at"))
                if t is None:
                    continue
                expires = (t + QUEUE_DELAY_SECONDS) if QUEUE_DELAY_SECONDS > 0 else t
                if earliest_expires is None or expires < earliest_expires:
                    earliest_expires = expires
        if earliest_expires is None:
            wait_sec = 1.0
        else:
            now = time.time()
            wait_sec = max(0.05, earliest_expires - now)
        # 阻塞到「下一次过期」或被 flush / 新入队 Event 唤醒
        _pending_event.wait(timeout=wait_sec)
        _pending_event.clear()
        # 把所有「t + DELAY ≤ now + 0.5s」的 publish_queued_at 入内存队列
        try:
            now = time.time()
            if DRAFT_CONTENT_DIR.exists():
                if QUEUE_DELAY_SECONDS <= 0:
                    for mf in iter_draft_files():
                        draft = read_draft(mf)
                        if draft and has_publish_queued(draft["data"]):
                            rel = str(mf.relative_to(PROJECT_ROOT))
                            enqueue_publish(rel)
                else:
                    for mf in iter_draft_files():
                        draft = read_draft(mf)
                        if not draft or not has_publish_queued(draft["data"]):
                            continue
                        t = _parse_iso_dt(draft["data"].get("publish_queued_at"))
                        if t is None:
                            continue
                        if (t + QUEUE_DELAY_SECONDS) <= (now + 0.5):  # 0.5s 容差
                            rel = str(mf.relative_to(PROJECT_ROOT))
                            enqueue_publish(rel)
        except Exception as e:
            print(f"[worker] 扫描 fs 时异常: {e}")
        # 串行消费
        published_ok = 0
        while True:
            path = dequeue_publish()
            if path is None:
                break
            print(f"[worker] 处理 {path}")
            t_start = time.time()
            try:
                result = publish_one(path, rebuild=not DEFER_AGGREGATE_REBUILD)
                took_ms = int((time.time() - t_start) * 1000)
                if result.get("success"):
                    published_ok += 1
                    print(f"[worker] OK {path} -> slug={result.get('slug')} ({took_ms}ms)")
                else:
                    print(f"[worker] FAIL {path} -> {result.get('error')} ({took_ms}ms)")
            except Exception as e:
                print(f"[worker] EXC {path}: {e}")
                _mark_failed_in_fm(path, str(e))
        # 整批写完后统一重建一次聚合缓存（不是每条发布重建一次）
        if published_ok and DEFER_AGGREGATE_REBUILD:
            rebuild_aggregates(published_ok)
    print("[worker] 主循环结束（不应该到这里）")


def start_worker() -> None:
    """启动 worker 守护线程（重复调用安全）"""
    global _worker_thread
    if _worker_thread is not None and _worker_thread.is_alive():
        return
    _worker_thread = threading.Thread(target=worker_loop, daemon=True, name="md-editor-publish-worker")
    _worker_thread.start()


# ============================================================
# HTTP 客户端（调新站 API）
# ============================================================
def http_multipart_post(url: str, fields: Dict[str, str], files: Dict[str, Tuple[str, bytes, str]], secret: str) -> Tuple[int, str]:
    """
    用 stdlib urllib 发 multipart POST。
    files: {field_name: (filename, content_bytes, content_type)}
    返回 (status_code, body)
    """
    boundary = f"----md-editor-{uuid.uuid4().hex}"
    body_chunks: List[bytes] = []

    for k, v in fields.items():
        body_chunks.append(f"--{boundary}\r\n".encode())
        body_chunks.append(
            f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode()
        )
        body_chunks.append(v.encode("utf-8"))
        body_chunks.append(b"\r\n")

    for k, (filename, content, content_type) in files.items():
        body_chunks.append(f"--{boundary}\r\n".encode())
        body_chunks.append(
            f'Content-Disposition: form-data; name="{k}"; filename="{filename}"\r\n'.encode()
        )
        body_chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode())
        body_chunks.append(content)
        body_chunks.append(b"\r\n")

    body_chunks.append(f"--{boundary}--\r\n".encode())
    body = b"".join(body_chunks)

    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Authorization": f"Bearer {secret}",
            # CF Bot Detection 会拦截 Python-urllib，改成真实浏览器 UA
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")
    except urllib.error.URLError as e:
        return 0, f"Network error: {e.reason}"
    except Exception as e:
        return 0, f"Unknown error: {e}"


def _http_get_json_once(url: str, secret: str, timeout: int) -> Tuple[int, Any]:
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {secret}",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw)
            except json.JSONDecodeError:
                # CF 5xx 时可能回一整页 HTML，不能当成「成功但没内容」
                return resp.status, {"error": f"非 JSON 响应: {raw[:200]}"}
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8", errors="replace"))
        except Exception:
            return e.code, {"error": e.reason}
    except urllib.error.URLError as e:
        return 0, {"error": f"Network error: {e.reason}"}
    except Exception as e:
        return 0, {"error": f"Unknown error: {e}"}


def http_get_json(
    url: str,
    secret: str,
    timeout: int = HTTP_TIMEOUT_SECONDS,
    retries: int = 1,
) -> Tuple[int, Any]:
    """GET JSON。网络类失败（code 0）会自动重试 retries 次，避免一次抖动就整条跳过。"""
    result: Tuple[int, Any] = (0, {"error": "not attempted"})
    for attempt in range(retries + 1):
        result = _http_get_json_once(url, secret, timeout)
        if result[0] != 0:
            return result
        if attempt < retries:
            time.sleep(0.4 * (attempt + 1))
    return result


def _classify_remote_check(code: int, resp: Any) -> Tuple[str, str]:
    """把 list-prompt 的返回归类成 (kind, 人类可读原因)；kind == "ok" 表示线上确认存在。

    历史上这里只报 "remote check failed: HTTP 0"，看不出到底是网络、鉴权还是 slug 不存在，
    排查全靠猜。现在带上具体原因。
    """
    detail = ""
    if isinstance(resp, dict):
        detail = str(resp.get("error") or "").strip()
        # 去掉 "Network error:" / "Unknown error:" 这类内部前缀，只留真正的原因
        detail = re.sub(r"^(Network error|Unknown error):\s*", "", detail)
    if code == 0:
        return "network", f"网络错误：{detail or '无法连接线上（检查网络 / 代理 / 防火墙）'}"
    if code == 200 and isinstance(resp, dict) and resp.get("ok"):
        return "ok", ""
    if code == 404:
        return "not_found", "线上查不到该 slug（可能已从线上删除，草稿保留）"
    if code in (401, 403):
        return "auth", f"鉴权失败（HTTP {code}）：检查 NEW_SITE_ADMIN_SECRET 是否与线上一致"
    suffix = f" — {detail}" if detail else ""
    return "http", f"线上校验失败：HTTP {code}{suffix}"


def http_post_json(url: str, payload: Any, secret: str, timeout: int = 30) -> Tuple[int, Any]:
    """发 POST JSON 请求，返回 (status_code, parsed_body)"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {secret}",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8"))
        except Exception:
            return e.code, {"raw": e.read().decode("utf-8", errors="replace")}
    except urllib.error.URLError as e:
        return 0, {"error": f"Network error: {e.reason}"}
    except Exception as e:
        return 0, {"error": f"Unknown error: {e}"}


# ============================================================
# HTTP 服务
# ============================================================
class EditorHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PROJECT_ROOT), **kwargs)

    # 抑制默认 access log（太多噪音）
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path.startswith("/media/"):
            self.handle_media(path[7:])
        elif path == "/api/files":
            self.handle_list_files()
        elif path == "/api/queue":
            self.handle_queue()
        elif path == "/api/metadata":
            self.handle_metadata(query.get("type", [""])[0])
        elif path == "/api/file":
            self.handle_read_file(query.get("path", [""])[0])
        elif path == "/api/online-prompt":
            self.handle_online_prompt(query.get("slug", [""])[0])
        elif path == "/api/health":
            self.handle_health()
        elif path.startswith("/templates/"):
            super().do_GET()
        else:
            self.serve_index()

    def do_PUT(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/file":
            self.handle_save_file()
        else:
            self.send_error(404)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/publish":
            self.handle_publish()
        elif path == "/api/cleanup":
            self.handle_cleanup()
        elif path == "/api/load-online":
            self.handle_load_online()
        elif path == "/api/delete-online":
            self.handle_delete_online()
        elif path == "/api/unpublish-online":
            self.handle_unpublish_online()
        elif path == "/api/flush-queue":
            self.handle_flush_queue()
        elif path == "/api/parse":
            self.handle_parse()
        else:
            self.send_error(404)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/file":
            self.handle_delete_file()
        else:
            self.send_error(404)

    # -------------------- 通用响应 --------------------
    def send_json(self, data, status: int = 200):
        body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def serve_index(self):
        p = PROJECT_ROOT / "tools" / "md-editor" / "templates" / "index.html"
        if not p.exists():
            self.send_error(500, "index.html not found")
            return
        body = p.read_bytes()
        self.send_response(200)
        self.send_header("Content-type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def handle_health(self):
        self.send_json({
            "ok": True,
            "project_root": str(PROJECT_ROOT),
            "publish_url": NEW_SITE_PUBLISH_URL,
            "has_secret": bool(NEW_SITE_ADMIN_SECRET),
        })

    # -------------------- 媒体代理（与原版一致） --------------------
    def handle_media(self, media_path: str):
        mime_map = {
            ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
            ".gif": "image/gif", ".webp": "image/webp", ".mp4": "video/mp4",
            ".webm": "video/webm",
        }
        # 浏览器会把 fm.image 里的非 ASCII slug（如中文推文生成的目录名）
        # 百分号编码后再发过来，这里必须先还原，否则 '%E7%94%A8...' 会被当成
        # 字面文件名：既找不到文件，长 slug 还会触发 OSError ENAMETOOLONG
        # 直接把连接打断（前端表现是"加载失败"而不是 404）。
        relative = Path(unquote(media_path).lstrip("/"))
        for root in (DRAFT_STATIC_DIR,):
            # fm.image 形如 /prompts/2026-06/xxx/cover.jpg
            # 实际文件在 DRAFT_STATIC_DIR/2026-06/xxx/cover.jpg
            # 所以要从 relative 中剥掉 'prompts/' 前缀
            parts = relative.parts
            if parts and parts[0] == "prompts":
                relative = Path(*parts[1:]) if len(parts) > 1 else Path()
            candidate = root / relative
            try:
                if not candidate.is_file():
                    continue
            except OSError:
                # 路径过长 / 非法字符等：降级成 404，不要打断连接
                continue
            ext = candidate.suffix.lower()
            self.send_response(200)
            self.send_header("Content-type", mime_map.get(ext, "application/octet-stream"))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(candidate.stat().st_size))
            self.end_headers()
            with open(candidate, "rb") as f:
                self.wfile.write(f.read())
            return
        self.send_error(404, "media not found")

    # -------------------- 文件列表（按状态分类，md/json 通用） --------------------
    def handle_list_files(self):
        files_by_status: Dict[str, List[Dict[str, Any]]] = {
            "unpublished": [],   # 包含 queued（极简：queued 也待编辑）
            "published": [],
            "failed": [],
        }
        for mf in iter_draft_files():
            draft = read_draft(mf)
            if not draft:
                continue
            fm = draft["data"]
            status = parse_publish_status_from_data(fm)
            stat = mf.stat()
            item = {
                "path": str(mf.relative_to(PROJECT_ROOT)),
                "name": mf.name,
                "format": draft["format"],
                "date": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                "status": status,
                "in_queue": has_publish_queued(fm),
                "published_at": get_published_at(fm),
                "published_slug": get_published_slug(fm),
                "published_error": get_published_error(fm),
                "title": fm.get("title", ""),
                "recovered": has_recovered_prompt(fm),
                "review_tier": get_review_tier(fm),
            }
            # queued 文件归到 unpublished tab（极简：不单独建 tab）
            bucket = "unpublished" if status == "queued" else status
            files_by_status[bucket].append(item)
        # 排序优先级：人工审核档位 A > B > 还原过提示词 > 时间倒序
        # （A 档 = 正文点名模型且含完整提示词原文，是最值得人工确认的一批）
        for k in files_by_status:
            files_by_status[k].sort(
                key=lambda x: (
                    -REVIEW_TIER_ORDER.get(x.get("review_tier") or "", 9),
                    x["recovered"],
                    x["date"],
                ),
                reverse=True,
            )

        self.send_json({
            "files": files_by_status,
            "counts": {k: len(v) for k, v in files_by_status.items()},
            "total": sum(len(v) for v in files_by_status.values()),
        })

    # -------------------- 读取单个文件（md/json 通用） --------------------
    def handle_read_file(self, file_path: str):
        if not file_path:
            self.send_error(400, "missing path")
            return
        full = (PROJECT_ROOT / file_path.lstrip("/")).resolve()
        # 安全检查：必须在 DRAFT_CONTENT_DIR 下
        try:
            full.relative_to(DRAFT_CONTENT_DIR)
        except ValueError:
            self.send_error(403, "file not in drafts dir")
            return
        if not full.exists():
            self.send_error(404, "file not found")
            return
        try:
            draft = read_draft(full)
            if not draft:
                self.send_error(404, "file not found")
                return
            fm = draft["data"]

            # tags/models 兼容（md 可能是字符串）
            if "tags" in fm and isinstance(fm["tags"], str):
                fm["tags"] = [t.strip() for t in fm["tags"].split(",")]
            if "models" in fm and isinstance(fm["models"], str):
                fm["models"] = [m.strip() for m in fm["models"].split(",")]

            self.send_json({
                "path": file_path,
                "data": fm,
                "raw": draft["raw"],
                "body": draft["body"],
                "format": draft["format"],
                "status": parse_publish_status_from_data(fm),
            })
        except Exception as e:
            self.send_error(500, str(e))

    # -------------------- 保存文件（不搬文件夹，留在 _drafts/；md/json 通用） --------------------
    def handle_save_file(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            rel_path = body.get("path", "").lstrip("/")
            if not rel_path:
                self.send_error(400, "missing path")
                return
            full = (PROJECT_ROOT / rel_path).resolve()
            try:
                full.relative_to(DRAFT_CONTENT_DIR)
            except ValueError:
                self.send_error(403, "file not in drafts dir")
                return

            fmt = detect_format(full)
            if "data" in body and "body" in body:
                content = build_content(body["data"], body.get("body", ""), fmt)
            elif "content" in body:
                content = body["content"]
            else:
                self.send_error(400, "missing data+body or content")
                return

            full.parent.mkdir(parents=True, exist_ok=True)
            # 原子写：先写 tmp 再 rename
            tmp = full.with_suffix(full.suffix + f".tmp.{uuid.uuid4().hex[:8]}")
            tmp.write_text(content, encoding="utf-8")
            tmp.replace(full)

            new_data = parse_data(content, fmt)
            self.send_json({
                "success": True,
                "path": str(full.relative_to(PROJECT_ROOT)),
                "format": fmt,
                "status": parse_publish_status_from_data(new_data),
            })
        except Exception as e:
            self.send_error(500, str(e))

    # -------------------- 删除文件（清理用） --------------------
    def handle_delete_file(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except Exception:
            body = {}
        rel_path = body.get("path", "").lstrip("/")
        if not rel_path:
            self.send_error(400, "missing path")
            return
        full = (PROJECT_ROOT / rel_path).resolve()
        try:
            full.relative_to(DRAFT_CONTENT_DIR)
        except ValueError:
            self.send_error(403, "file not in drafts dir")
            return
        if not full.exists():
            self.send_error(404, "file not found")
            return
        try:
            info = get_prompt_path_info(full)
            full.unlink()
            # 顺手删素材
            deleted_assets = False
            if info:
                ym, slug = info
                ad = get_asset_dir(ym, slug)
                if ad.exists():
                    shutil.rmtree(ad)
                    deleted_assets = True
            self.send_json({
                "success": True,
                "deleted": str(full.relative_to(PROJECT_ROOT)),
                "deleted_assets": deleted_assets,
            })
        except Exception as e:
            self.send_error(500, str(e))

    # -------------------- 发布（异步：只入队，立刻返回；md/json 通用） --------------------
    def handle_publish(self):
        if not NEW_SITE_ADMIN_SECRET:
            self.send_json({"success": False, "error": "NEW_SITE_ADMIN_SECRET not configured in .dev.vars"}, 500)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            self.send_json({"success": False, "error": f"bad request: {e}"}, 400)
            return

        rel_path = body.get("path", "").lstrip("/")
        if not rel_path:
            self.send_json({"success": False, "error": "missing path"}, 400)
            return
        full = (PROJECT_ROOT / rel_path).resolve()
        try:
            full.relative_to(DRAFT_CONTENT_DIR)
        except ValueError:
            self.send_json({"success": False, "error": "file not in drafts dir"}, 403)
            return
        if not full.exists():
            self.send_json({"success": False, "error": "file not found"}, 404)
            return

        info = get_prompt_path_info(full)
        if not info:
            self.send_json({"success": False, "error": "invalid path layout"}, 400)
            return

        # 读草稿 → 写 publish_queued_at → 入内存队列
        draft = read_draft(full)
        if not draft:
            self.send_json({"success": False, "error": "read failed"}, 500)
            return
        new_fm = set_publish_queued_in_fm(draft["data"])
        try:
            write_draft(full, new_fm, draft["body"], draft["format"])
        except Exception as e:
            self.send_json({"success": False, "error": f"write failed: {e}"}, 500)
            return

        _pending_event.set()  # 唤醒 worker 重算 earliest_expires（worker 会按 t+DELAY 决定何时入队）
        # 检查 fs 是否已经有 publish_queued_at（之前可能已入队）
        # 注：本文里 publish_queued_at 是唯一的状态源，重复点「发布」也只是再写一次时间戳
        scan = scanned_queued()
        self.send_json({
            "success": True,
            "queued": True,
            "path": rel_path,
            "delay_seconds": QUEUE_DELAY_SECONDS,
            "batch_size": scan.get("batch_size") or 1,
            "fs_queued_count": scan.get("count", 0),
            "earliest_publish_at": scan.get("earliest_publish_at"),
        })

    # -------------------- 队列状态查询 --------------------
    def handle_queue(self):
        scan = scanned_queued()
        self.send_json({
            "queue_size": len(queue_snapshot()),
            "fs_queued_count": scan["count"],
            "batch_size": scan["batch_size"],
            "earliest_publish_at": scan["earliest_publish_at"],
            "delay_seconds": QUEUE_DELAY_SECONDS,
            "now": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            "defer_rebuild": DEFER_AGGREGATE_REBUILD,
            "last_rebuild": _last_rebuild,
        })

    # -------------------- 立即发布（跳过延迟） --------------------
    def handle_flush_queue(self):
        """POST /api/flush-queue：跳过延迟，立刻发布当前批次"""
        touched = flush_queued_to_past()
        time.sleep(0.3)
        scan = scanned_queued()
        self.send_json({
            "ok": True,
            "processed": touched,
            "remaining": scan["count"],
            "flush_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        })

    # -------------------- 清理已发布草稿（md/json 通用） --------------------
    def handle_cleanup(self):
        """
        清理 published: true && published_error: null 的草稿。
        二次校验：调新站 list-prompt 确认线上真的存在，只有「线上确认存在」的才删。

        skipped 带 kind，前端据此分组显示：not_found / auth / network / missing_slug / no_secret / http
        """
        if not DRAFT_CONTENT_DIR.exists():
            self.send_json({"ok": True, "deleted": [], "skipped": [], "errors": [], "total": 0})
            return

        candidates: List[Path] = []
        for mf in iter_draft_files():
            draft = read_draft(mf)
            if not draft:
                continue
            if parse_publish_status_from_data(draft["data"]) == "published":
                candidates.append(mf)

        total = len(candidates)
        if total == 0:
            self.send_json({"ok": True, "deleted": [], "skipped": [], "errors": [], "total": 0})
            return

        def rel(mf: Path) -> str:
            try:
                return str(mf.relative_to(PROJECT_ROOT))
            except ValueError:
                return str(mf)

        def check_one(mf: Path) -> Dict[str, Any]:
            """校验一个候选；线上确认存在才删草稿 + 素材目录"""
            path_str = rel(mf)
            try:
                draft = read_draft(mf)
                if not draft:
                    return {"status": "error", "path": path_str, "error": "读取草稿失败（文件可能已不在）"}
                remote_slug = get_published_slug(draft["data"])
                if not remote_slug:
                    return {"status": "skipped", "path": path_str, "kind": "missing_slug",
                            "reason": "缺 published_slug，无法确认线上状态"}
                if not NEW_SITE_ADMIN_SECRET:
                    return {"status": "skipped", "path": path_str, "kind": "no_secret",
                            "reason": "未配置 NEW_SITE_ADMIN_SECRET（检查 .dev.vars）"}
                url = f"{NEW_SITE_LIST_PROMPT_URL}?slug={urllib.parse.quote(remote_slug)}"
                code, resp = http_get_json(url, NEW_SITE_ADMIN_SECRET)
                kind, reason = _classify_remote_check(code, resp)
                if kind != "ok":
                    return {"status": "skipped", "path": path_str, "kind": kind,
                            "reason": reason, "remote_slug": remote_slug}
                # 校验通过：删
                info = get_prompt_path_info(mf)
                mf.unlink()
                deleted_assets = False
                if info:
                    ad = get_asset_dir(info[0], info[1])
                    if ad.exists():
                        shutil.rmtree(ad)
                        deleted_assets = True
                return {"status": "deleted", "path": path_str, "remote_slug": remote_slug,
                        "deleted_assets": deleted_assets}
            except Exception as e:
                return {"status": "error", "path": path_str, "error": str(e)}

        print(f"🧹 清理开始：{total} 个已发布草稿（并发 {CLEANUP_CHECK_WORKERS} 校验线上）")
        started = time.time()
        with ThreadPoolExecutor(max_workers=CLEANUP_CHECK_WORKERS) as pool:
            results = list(pool.map(check_one, candidates))

        deleted = [r for r in results if r["status"] == "deleted"]
        skipped = [r for r in results if r["status"] == "skipped"]
        errors = [r for r in results if r["status"] == "error"]
        print(
            f"🧹 清理完成：删除 {len(deleted)} / 跳过 {len(skipped)} / 错误 {len(errors)}，"
            f"耗时 {time.time() - started:.1f}s"
        )

        self.send_json({
            "ok": True,
            "deleted": deleted,
            "skipped": skipped,
            "errors": errors,
            "total": total,
        })

    # -------------------- 从线上加载（写 json 草稿） --------------------
    def handle_load_online(self):
        """
        body: { slug: "..." }
        从线上 D1 拉一条 → 写到 _drafts/prompts/<post_date YYYY-MM>/<slug>.json
        注意：image/video 写的是 R2 公网绝对 URL（本地不落素材文件）；
        前端 updateMedia() 识别 http(s):// 直接渲染——/media/ 代理只服务
        static/_drafts 下的本地文件，不会也无法代理 R2。
        """
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            self.send_json({"success": False, "error": f"bad request: {e}"}, 400)
            return

        slug = (body.get("slug") or "").strip()
        if not slug:
            self.send_json({"success": False, "error": "missing slug"}, 400)
            return
        if not NEW_SITE_ADMIN_SECRET:
            self.send_json({"success": False, "error": "no admin secret"}, 500)
            return

        url = f"{NEW_SITE_LIST_PROMPT_URL}?slug={urllib.parse.quote(slug)}"
        code, resp = http_get_json(url, NEW_SITE_ADMIN_SECRET)
        if code != 200 or not (isinstance(resp, dict) and resp.get("ok")):
            return self.send_json({
                "success": False,
                "error": resp.get("error") if isinstance(resp, dict) else f"HTTP {code}",
            }, 200)

        prompt = resp.get("prompt", {})
        # 写 _drafts/
        post_date = prompt.get("prompt_date") or ""
        ym_match = re.match(r"^(\d{4}-\d{2})", str(post_date))
        year_month = ym_match.group(1) if ym_match else datetime.now().strftime("%Y-%m")

        # 已有？覆盖
        target_dir = DRAFT_CONTENT_DIR / year_month
        target_dir.mkdir(parents=True, exist_ok=True)
        target_path = target_dir / f"{slug}.json"
        if target_path.exists():
            return self.send_json({
                "success": False,
                "error": f"draft already exists: {target_path.relative_to(PROJECT_ROOT)}",
            }, 200)

        fm = {
            "title": prompt.get("title", ""),
            "description": prompt.get("description", ""),
            "models": prompt.get("models", []),
            "tags": prompt.get("tags", []),
            "author": prompt.get("author"),
            "source_url": prompt.get("source_url"),
            "post_date": post_date,
            "image": prompt.get("cover_url"),
            "video": prompt.get("video_url"),
            "draft": True,
            "published": True,
            "published_at": prompt.get("updated_at"),
            "published_slug": slug,
            "published_error": None,
        }
        # 去掉空值
        fm = {k: v for k, v in fm.items() if v not in (None, "", [])}

        target_path.write_text(
            json.dumps(fm, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        # 媒体不落本地：fm.image/video 保留 R2 公网 URL，前端直接渲染
        self.send_json({
            "success": True,
            "path": str(target_path.relative_to(PROJECT_ROOT)),
            "slug": slug,
        })

    # -------------------- 删除线上 prompt --------------------
    def handle_delete_online(self):
        if not NEW_SITE_ADMIN_SECRET:
            self.send_json({"ok": False, "error": "NEW_SITE_ADMIN_SECRET not configured"}, 500)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            self.send_json({"ok": False, "error": f"bad request: {e}"}, 400)
            return
        slug = (body.get("slug") or "").strip()
        if not slug:
            self.send_json({"ok": False, "error": "slug is required"}, 400)
            return

        url = f"{NEW_SITE_PUBLISH_URL.rsplit('/', 1)[0]}/delete"
        status, resp = http_post_json(url, {"slug": slug}, NEW_SITE_ADMIN_SECRET)

        if status == 200 and isinstance(resp, dict) and resp.get("ok") is True:
            self.send_json({
                "ok": True,
                "slug": slug,
                "deleted": resp.get("deleted", {}),
                "revalidated": resp.get("revalidated", []),
            })
        elif status == 404 or (isinstance(resp, dict) and "Not found" in str(resp.get("error", ""))):
            self.send_json({"ok": False, "error": f"线上不存在「{slug}」"}, 404)
        elif status == 401:
            self.send_json({"ok": False, "error": "Unauthorized"}, 401)
        else:
            err = (isinstance(resp, dict) and resp.get("error")) or (isinstance(resp, str) and resp) or f"HTTP {status}"
            self.send_json({"ok": False, "error": err}, status)

    # -------------------- 下架线上 prompt --------------------
    def handle_unpublish_online(self):
        """
        body: { slug: "..." }
        调新站 /api/admin/unpublish 把 prompt 置为 is_draft=1（逻辑下架，可恢复）。
        下架后详情页 404、列表消失；恢复方式 = 从草稿重新发布。
        """
        if not NEW_SITE_ADMIN_SECRET:
            self.send_json({"ok": False, "error": "NEW_SITE_ADMIN_SECRET not configured"}, 500)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            self.send_json({"ok": False, "error": f"bad request: {e}"}, 400)
            return
        slug = (body.get("slug") or "").strip()
        if not slug:
            self.send_json({"ok": False, "error": "slug is required"}, 400)
            return

        url = f"{NEW_SITE_PUBLISH_URL.rsplit('/', 1)[0]}/unpublish"
        status, resp = http_post_json(url, {"slug": slug}, NEW_SITE_ADMIN_SECRET)

        if status == 200 and isinstance(resp, dict) and resp.get("ok") is True:
            self.send_json({
                "ok": True,
                "slug": slug,
                "changed": resp.get("changed", True),
                "revalidated": resp.get("revalidated", []),
            })
        elif status == 404 or (isinstance(resp, dict) and "Not found" in str(resp.get("error", ""))):
            self.send_json({"ok": False, "error": f"线上不存在「{slug}」"}, 404)
        elif status == 401:
            self.send_json({"ok": False, "error": "Unauthorized"}, 401)
        else:
            err = (isinstance(resp, dict) and resp.get("error")) or (isinstance(resp, str) and resp) or f"HTTP {status}"
            self.send_json({"ok": False, "error": err}, status)

    # -------------------- 解析 source 文本（前端 source→form 切换用） --------------------
    def handle_parse(self):
        """POST /api/parse：body { content } → { success, data, format }"""
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            self.send_json({"success": False, "error": f"bad request: {e}"}, 400)
            return
        content = body.get("content", "")
        if not content.strip():
            self.send_json({"success": False, "error": "empty content"}, 400)
            return
        fmt = detect_format_from_content(content)
        data = parse_data(content, fmt)
        # tags/models 兼容（md 可能是字符串）
        if "tags" in data and isinstance(data["tags"], str):
            data["tags"] = [t.strip() for t in data["tags"].split(",")]
        if "models" in data and isinstance(data["models"], str):
            data["models"] = [m.strip() for m in data["models"].split(",")]
        self.send_json({"success": True, "data": data, "format": fmt})

    # -------------------- 单独查线上（前端 preview 用） --------------------
    def handle_online_prompt(self, slug: str):
        if not slug:
            self.send_error(400, "missing slug")
            return
        if not NEW_SITE_ADMIN_SECRET:
            self.send_json({"ok": False, "error": "no admin secret"}, 500)
            return
        url = f"{NEW_SITE_LIST_PROMPT_URL}?slug={urllib.parse.quote(slug)}"
        code, resp = http_get_json(url, NEW_SITE_ADMIN_SECRET)
        self.send_json(resp if isinstance(resp, dict) else {"ok": False, "error": "bad response"}, 200 if code == 200 else 502)

    # -------------------- metadata 兼容（models 字典） --------------------
    def handle_metadata(self, mtype: str):
        if mtype == "models":
            self.send_json(self.parse_models(DATA_DIR / "models.yaml"))
        elif mtype == "tags":
            self.send_json(self.parse_tags(DATA_DIR / "tags.yaml"))
        else:
            self.send_json({})

    def parse_models(self, yaml_path: Path) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        if not yaml_path.exists():
            return out
        try:
            data = yaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
            for slug, meta in data.items():
                if isinstance(meta, dict):
                    out[slug] = {"name": meta.get("name", slug)}
                else:
                    out[slug] = {"name": slug}
        except Exception:
            pass
        return out

    def parse_tags(self, yaml_path: Path) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        if not yaml_path.exists():
            return out
        try:
            data = yaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
            for slug, meta in data.items():
                if isinstance(meta, dict):
                    out[slug] = {"en": meta.get("en", slug)}
                else:
                    out[slug] = {"en": slug}
        except Exception:
            pass
        return out


def _verify_new_site() -> bool:
    """启动时测一次 list-prompt，提前暴露 secret 未配/URL 写错等问题"""
    if not NEW_SITE_ADMIN_SECRET:
        print("⚠ ADMIN_SECRET 未配置（.dev.vars 里 NEW_SITE_ADMIN_SECRET 为空）")
        return False
    url = f"{NEW_SITE_LIST_PROMPT_URL}?slug=__startup_test__"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {NEW_SITE_ADMIN_SECRET}",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = resp.read().decode(errors="replace")
            if resp.status == 200:
                print("✅ 新站连接正常 + Secret 验证通过")
                return True
            else:
                print(f"⚠ 新站返回意外状态 {resp.status}: {body[:200]}")
                return False
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")[:200]
        if e.code == 401:
            print("❌ Secret 验证失败（401 Unauthorized）")
            print(f"   请检查 Cloudflare Dashboard Workers → Settings → Variables 里 admin-secret 是否已设")
            print(f"   提示：Dashboard 里的 secret 名字要对应代码里的 binding（现在是 admin-secret）")
            return False
        elif e.code == 403:
            print("⚠ 新站返回 403（可能被 Cloudflare 安全策略拦截，或网络 proxy 问题）")
            print(f"   详情: {body}")
            print("   md-editor 将正常启动，请在浏览器里手动测一次 publish 确认是否正常")
            return False
        elif e.code == 404:
            # 路由存在 + auth 通过，只是 slug 不存在（正常）
            print("✅ 新站连接正常 + Secret 验证通过（slug 不存在符合预期）")
            return True
        else:
            print(f"⚠ 新站 HTTP {e.code}: {e.reason}")
            print(f"   body: {body}")
            return False
    except urllib.error.URLError as e:
        print(f"❌ 无法连接新站: {e.reason}")
        return False
    except Exception as e:
        print(f"⚠ 验证过程异常: {e}")
        return False


def run_server(port: int = 3000):
    DRAFT_CONTENT_DIR.mkdir(parents=True, exist_ok=True)
    DRAFT_STATIC_DIR.mkdir(parents=True, exist_ok=True)
    # 启动后台 publish worker（crash recovery + 队列消费）
    start_worker()
    print(f"🚀 Markdown 编辑器（新流程）启动 http://localhost:{port}")
    print(f"   项目根: {PROJECT_ROOT}")
    print(f"   草稿目录: {DRAFT_CONTENT_DIR}")
    print(f"   Publish URL: {NEW_SITE_PUBLISH_URL}")
    print(f"   Admin Secret: {'✓ configured' if NEW_SITE_ADMIN_SECRET else '✗ MISSING (set NEW_SITE_ADMIN_SECRET in .dev.vars)'}")
    print(f"   发布队列：内存 deque + 单 worker 线程（崩溃后重启自动恢复；批次延迟 {QUEUE_DELAY_SECONDS}s，可在 .dev.vars 用 MD_EDITOR_PUBLISH_DELAY_SECONDS 覆盖）")
    _verify_new_site()
    server = HTTPServer(("localhost", port), EditorHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n👋 已停止")
        server.shutdown()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
    run_server(port)
