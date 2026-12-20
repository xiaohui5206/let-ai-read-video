# -*- coding: utf-8 -*-
"""webui_jobs.py — Web UI 任务持久化（sqlite3）+ 调度（排队/取消/媒体键/错误分类）。

只被 scripts/webui.py 导入使用（同目录，靠 webui.py 的 sys.path 注入），
不参与 CLI 脚本的独立分发设计。

- JobStore：jobs 表（job_id/mode/params/status/progress/results/logs/error/
  media_key/created_at/finished_at）+ media_cache 表（同源媒体键 → run_dir/video_path）。
  标准库 sqlite3，WAL 模式；DB 文件默认 <skill>/runs/.webui_jobs.db（被 .gitignore 的
  runs/ 覆盖）。
- Scheduler：重型任务（含转写）全局并发 1、轻型（纯抽帧）并发 2；queued/running/
  cancelling/cancelled 状态机；取消时用 taskkill /T /F 杀本任务创建的整棵进程树。
- media_key：同源媒体缓存键（T03）；classify_download_error：下载失败分类（T04）。
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import threading
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import common

DB_NAME = ".webui_jobs.db"


def safe_params(params):
    """历史和 API 只暴露可重放的普通地址。其余链接须由用户重新提供。"""
    if not isinstance(params, dict):
        return None
    out = dict(params)

    def clean(value):
        if isinstance(value, dict):
            return {**value, "url": clean(value.get("url", ""))}
        if not isinstance(value, str) or not value.lower().startswith(("http://", "https://")):
            return value
        address = common.redact_url(value)
        try:
            parts = urlsplit(value)
            part = common.bili_part(value)
            if part:
                address += "?p=" + part
            if (parts.username is not None or parts.fragment or
                    any(k.lower() not in _TRACKING_PARAMS and not (part and k == "p")
                        for k, v in parse_qsl(parts.query, keep_blank_values=True))):
                out["requires_url"] = True
        except ValueError:
            out["requires_url"] = True
        return address

    if "url" in out:
        out["url"] = clean(out["url"])
    if isinstance(out.get("urls"), list):
        out["urls"] = [clean(u) for u in out["urls"]]
    return out


def safe_history(row):
    """旧记录只在读取时脱敏，避免自动重写用户已有数据库。"""
    row = dict(row)
    row["params"] = safe_params(row.get("params"))
    key = row.get("media_key")
    if key and "://" in key:
        row["media_key"] = "legacy:" + hashlib.sha256(key.encode()).hexdigest()
    for field in ("logs", "results", "error", "progress"):
        if row.get(field):
            row[field] = scrub(row[field])
    return row


def scrub(value):
    if isinstance(value, str):
        return common.redact_text_urls(value)
    if isinstance(value, list):
        return [scrub(v) for v in value]
    if isinstance(value, dict):
        return {k: scrub(v) for k, v in value.items()}
    return value


def acquire_runs_lock(root):
    """同一 runs 目录只允许一个服务，进程退出后 SQLite 自动释放锁。"""
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / ".webui_instance.lock", timeout=0)
    try:
        db.execute("BEGIN IMMEDIATE")
    except Exception:
        db.close()
        raise
    return db


def now_iso():
    return datetime.now().isoformat(timespec="seconds")


# ---------------------------------------------------------------- sqlite 持久化


class JobStore:
    """任务与媒体缓存的 sqlite 持久化。线程安全（每次调用独立连接 + 写锁）。"""

    def __init__(self, db_path):
        self._db_path = str(db_path)
        self._wlock = threading.Lock()
        Path(self._db_path).parent.mkdir(parents=True, exist_ok=True)
        with self._open() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS jobs ("
                " job_id TEXT PRIMARY KEY, mode TEXT, params TEXT, status TEXT,"
                " progress TEXT, results TEXT, logs TEXT, error TEXT,"
                " media_key TEXT, created_at TEXT, finished_at TEXT)")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS media_cache ("
                " media_key TEXT PRIMARY KEY, run_dir TEXT, video_path TEXT,"
                " updated_at TEXT)")

    def _open(self):
        """每次调用独立连接并保证关闭（sqlite 的 with 只管事务不管关闭）。"""
        conn = sqlite3.connect(self._db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        return contextlib.closing(conn)

    # ---- jobs 表 ----

    def upsert(self, rec):
        """rec: {job_id, mode, params, status, progress, results, logs, error,
        media_key, created_at, finished_at}（JSON 字段已是 dumps 后的 str）。"""
        with self._wlock, self._open() as conn, conn:
            conn.execute(
                "INSERT INTO jobs (job_id, mode, params, status, progress, results,"
                " logs, error, media_key, created_at, finished_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(job_id) DO UPDATE SET"
                " mode=excluded.mode, params=excluded.params, status=excluded.status,"
                " progress=excluded.progress, results=excluded.results,"
                " logs=excluded.logs, error=excluded.error,"
                " media_key=excluded.media_key, created_at=excluded.created_at,"
                " finished_at=excluded.finished_at",
                (rec["job_id"], rec.get("mode"), rec.get("params"), rec.get("status"),
                 rec.get("progress"), rec.get("results"), rec.get("logs"),
                 rec.get("error"), rec.get("media_key"), rec.get("created_at"),
                 rec.get("finished_at")))

    def get(self, job_id):
        with self._open() as conn:
            row = conn.execute("SELECT * FROM jobs WHERE job_id=?",
                               (job_id,)).fetchone()
        return self._row_to_dict(row) if row else None

    def list(self, limit=20, offset=0):
        with self._open() as conn:
            rows = conn.execute(
                "SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC"
                " LIMIT ? OFFSET ?", (limit, offset)).fetchall()
        return [self._row_to_dict(r) for r in rows]

    def mark_interrupted(self):
        """服务启动时调用：库里的 queued/running/cancelling 都是无法续跑的，诚实标记。"""
        with self._wlock, self._open() as conn, conn:
            cur = conn.execute(
                "UPDATE jobs SET status='interrupted', finished_at=?"
                " WHERE status IN ('queued','running','cancelling')",
                (now_iso(),))
            return cur.rowcount

    @staticmethod
    def _row_to_dict(row):
        d = dict(row)
        for key in ("params", "progress", "results", "logs"):
            try:
                d[key] = json.loads(d[key]) if d.get(key) else None
            except (TypeError, json.JSONDecodeError):
                d[key] = None
        return safe_history(d)

    # ---- media_cache 表 ----

    def media_get(self, key):
        with self._open() as conn:
            row = conn.execute(
                "SELECT * FROM media_cache WHERE media_key=?", (key,)).fetchone()
        return dict(row) if row else None

    def media_set(self, key, run_dir, video_path):
        with self._wlock, self._open() as conn, conn:
            conn.execute(
                "INSERT INTO media_cache (media_key, run_dir, video_path, updated_at)"
                " VALUES (?,?,?,?)"
                " ON CONFLICT(media_key) DO UPDATE SET"
                " run_dir=excluded.run_dir, video_path=excluded.video_path,"
                " updated_at=excluded.updated_at",
                (key, run_dir, video_path, now_iso()))


# ---------------------------------------------------------------- 调度器（T02）


def _kill_tree(proc):
    """杀本任务创建的整棵进程树。

    Windows：taskkill /PID <pid> /T /F —— 树从我们的 Popen 根（python watch.py）起，
    其下 python 子孙（frames.py 等）与 ffmpeg/whisper 全部结束；只作用于本任务
    创建的根 PID，不影响其他进程或用户自己的 ffmpeg。非 Windows 用 kill 根进程。
    """
    if proc is None or proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            result = subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                    capture_output=True, timeout=15)
            if result.returncode == 0:
                return
        except (OSError, subprocess.TimeoutExpired):
            pass
    # taskkill 不可用或被限制时，仍可通过 Popen 持有的句柄取消本任务的直接子进程。
    try:
        if proc.poll() is None:
            proc.kill()
    except OSError:
        pass


class Scheduler:
    """槽位调度：重型（含转写）并发 1、轻型（纯抽帧）并发 2；支持排队位置与取消。"""

    def __init__(self, heavy_limit=1, light_limit=2):
        self._heavy_limit = heavy_limit
        self._light_limit = light_limit
        self._cond = threading.Condition()
        self._heavy = 0
        self._light = 0
        self._waiting = []      # 排队中的 job_id（队列位置 = 下标+1）
        self._procs = {}        # job_id → 当前 Popen（用于取消时杀进程树）
        self._cancelled = set()

    @staticmethod
    def is_heavy(job):
        return bool(job.want_transcript)

    def queue_position(self, job_id):
        with self._cond:
            try:
                return self._waiting.index(job_id) + 1
            except ValueError:
                return None

    def acquire(self, job):
        """等待槽位；返回 False 表示排队中被取消。"""
        heavy = self.is_heavy(job)
        with self._cond:
            self._waiting.append(job.id)
            try:
                while True:
                    if job.id in self._cancelled:
                        return False
                    if heavy and self._heavy < self._heavy_limit:
                        self._heavy += 1
                        return True
                    if not heavy and self._light < self._light_limit:
                        self._light += 1
                        return True
                    self._cond.wait(timeout=1.0)
            finally:
                if job.id in self._waiting:
                    self._waiting.remove(job.id)

    def release(self, job):
        with self._cond:
            if self.is_heavy(job):
                self._heavy = max(0, self._heavy - 1)
            else:
                self._light = max(0, self._light - 1)
            self._procs.pop(job.id, None)
            self._cancelled.discard(job.id)
            self._cond.notify_all()

    def register_proc(self, job_id, proc):
        with self._cond:
            if proc is None:
                self._procs.pop(job_id, None)
            else:
                self._procs[job_id] = proc
            cancelled = job_id in self._cancelled
        # 取消可能发生在 Popen 和注册之间；补杀刚启动的本任务进程。
        if proc is not None and cancelled:
            _kill_tree(proc)

    def request_cancel(self, job_id):
        """queued → 标记取消（acquire 返回 False）；running → 杀当前进程树。"""
        with self._cond:
            self._cancelled.add(job_id)
            proc = self._procs.get(job_id)
            self._cond.notify_all()
        if proc is not None:
            _kill_tree(proc)
            return "running"
        return "queued"

    def is_cancelled(self, job_id):
        with self._cond:
            return job_id in self._cancelled


# ---------------------------------------------------------------- 同源媒体键（T03）

_BV_RE = re.compile(r"/(BV[0-9A-Za-z]+)")
# 只剔除明确不影响内容的跟踪参数；内容参数（p、aid、cid、id 等）一律保留
_TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "spm", "vd_source", "from_spmid", "share_source", "share_medium",
    "share_plat", "share_session_id", "share_tag", "bbid", "timestamp",
    "unique_k", "trackid", "from_source",
}


def media_key(input_value, item=None):
    """同源媒体缓存键（T03）。

    - B站链接：BV 号 + 分P（不同分P不同键，不串结果）；
    - 普通 URL 只存规范化地址的 SHA-256，保留内容参数差异。
    - 本地文件：路径 + mtime + size（内容变化键随之变化）；
    - B 站缓存目录按路径、媒体与元数据的相对路径、大小和纳秒修改时间区分。
    """
    s = str(input_value).strip()
    if s.lower().startswith(("http://", "https://")):
        parts = urlsplit(s)
        host = (parts.hostname or "").lower()
        m = _BV_RE.search(parts.path) if host == "bilibili.com" or host.endswith(".bilibili.com") else None
        if m:
            key = "bili:" + m.group(1)
            item = item or common.bili_part(s) or "1"
        else:
            try:
                parts = urlsplit(s)
                qs = sorted((k, v) for k, v in
                            parse_qsl(parts.query, keep_blank_values=True)
                            if k.lower() not in _TRACKING_PARAMS)
                key = urlunsplit((parts.scheme.lower(), parts.netloc.rsplit("@", 1)[-1].lower(),
                                  parts.path, urlencode(qs), ""))
                if parts.username is not None:
                    key += "#" + parts.netloc.split("@")[0]
            except Exception:
                key = s
            key = hashlib.sha256(key.encode("utf-8")).hexdigest()
        if item:
            key += f"#item={item}"
        # v3 隔离旧版可能错误的分 P 缓存，普通地址只持久化摘要。
        return "url:v3:" + key
    p = Path(s)
    try:
        if p.is_file():
            st = p.stat()
            return f"file:v2:{p.resolve()}:{st.st_mtime_ns}:{st.st_size}"
        if p.is_dir():
            m4s = sorted(p.rglob("*.m4s")) + sorted(p.rglob("videoInfo.json"))
            fingerprint = hashlib.sha256()
            for f in m4s:
                try:
                    st = f.stat()
                    fingerprint.update(f"{f.relative_to(p)}\0{st.st_size}\0{st.st_mtime_ns}\n".encode("utf-8"))
                except OSError:
                    pass
            return f"cache:v3:{p.resolve()}:{len(m4s)}:{fingerprint.hexdigest()}"
    except OSError:
        pass
    return f"raw:{s}"


# ---------------------------------------------------------------- 下载失败分类（T04）

_DL_PATTERNS = [
    ("no_data",
     ("did not get any data", "no data received", "0 bytes", "empty media"),
     "平台未返回数据（CDN 拒绝或访问受限）。可稍后重试，或改用本地文件 / B站缓存入口。"),
    ("connection",
     ("timed out", "timeout", "connection refused", "connection reset",
      "unexpected eof", "ssl", "name or service not known", "unreachable",
      "getaddrinfo"),
     "网络连接问题。检查网络 / 代理后重试。"),
    ("auth",
     ("sign in", "login", "cookies", "region", "not available in your country",
      "copyright", "privilege", "403", "需要登录"),
     "站点需要登录或存在地区 / 版权限制。可换公开视频，或用本地文件 / B站缓存入口。"),
    ("extractor",
     ("unsupported url", "unable to extract", "no suitable extractor",
      "not supported"),
     "当前 yt-dlp 提取器不支持该链接。升级 yt-dlp 或更换链接。"),
]
_RETRYABLE_TYPES = {"connection", "no_data"}


def classify_download_error(text):
    """yt-dlp 错误文本 → {"type", "hint"}（用户可懂的中文分类与建议）；无法归类 None。"""
    low = str(text or "").lower()
    for etype, patterns, hint in _DL_PATTERNS:
        if any(p in low for p in patterns):
            return {"type": etype, "hint": hint}
    return None


def is_retryable(classified):
    """下载阶段是否值得自动重试一次（连接错误 / 无数据）。"""
    return bool(classified) and classified["type"] in _RETRYABLE_TYPES


def export_clean_history(source, output):
    """从只读连接导出新库，仅保留处理过的任务记录。旧媒体复用表不迁移。"""
    source, output = Path(source).resolve(strict=True), Path(output).resolve()
    if output.is_relative_to(source.parent):
        raise ValueError("导出位置必须在原任务目录以外")
    with contextlib.closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src:
        src.row_factory = sqlite3.Row
        rows = src.execute("SELECT * FROM jobs ORDER BY rowid")
        # 独占创建，避免覆盖任何已有文件。所有记录在新库的同一事务写入。
        output.parent.mkdir(parents=True, exist_ok=True)
        output.touch(exist_ok=False)
        try:
            store = JobStore(output)
            count = 0
            with store._open() as dest, dest:
                for raw in rows:
                    row = JobStore._row_to_dict(raw)
                    for field in ("params", "progress", "results", "logs"):
                        row[field] = json.dumps(row.get(field), ensure_ascii=False)
                    dest.execute(
                        "INSERT INTO jobs (job_id,mode,params,status,progress,results,logs,error,"
                        "media_key,created_at,finished_at) VALUES (:job_id,:mode,:params,:status,"
                        ":progress,:results,:logs,:error,:media_key,:created_at,:finished_at)", row)
                    count += 1
            with store._open() as dest:
                if dest.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise ValueError("导出校验失败")
            return count
        except Exception:
            output.unlink(missing_ok=True)
            raise


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="只读导出经链接脱敏的历史副本，保留原库")
    parser.add_argument("--export-clean-history", required=True, metavar="SOURCE_DB")
    parser.add_argument("--output", required=True, metavar="NEW_DB")
    options = parser.parse_args()
    try:
        total = export_clean_history(options.export_clean_history, options.output)
    except (ValueError, OSError, sqlite3.Error) as exc:
        parser.error(str(exc))
    print(f"已导出 {total} 条任务。原库保留，旧媒体复用表未迁移。")
