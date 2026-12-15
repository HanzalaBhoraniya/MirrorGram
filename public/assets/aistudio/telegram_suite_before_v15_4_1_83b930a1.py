import sys
import subprocess

if sys.version_info < (3, 10):
    raise SystemExit("Python 3.10+ is required.")

# ---------------- DEPENDENCY CHECK ----------------
REQUIRED_PACKAGES = {
    "telethon": "telethon",
    "nest_asyncio": "nest_asyncio",
}


def ensure_dependencies():
    missing = []
    for import_name, package_name in REQUIRED_PACKAGES.items():
        try:
            __import__(import_name)
        except ImportError:
            missing.append(package_name)
    if missing:
        print(f"📦 Installing missing dependencies: {', '.join(missing)}")
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", *missing])
        print("✅ Dependencies ready.\n")


ensure_dependencies()


def ensure_optional_speedups():
    """cryptg accelerates Telegram file encryption by up to 10x."""
    try:
        __import__("cryptg")
        return
    except ImportError:
        pass
    print("⚡ Installing optional speed-up (cryptg)...")
    try:
        result = subprocess.run(
            [sys.executable, "-m", "pip", "install", "-q", "cryptg"],
            capture_output=True,
            text=True,
        )
        if result.returncode == 0:
            print("✅ cryptg installed.\n")
        else:
            print("ℹ️ cryptg unavailable; using standard Python encryption.\n")
    except Exception:
        print("ℹ️ cryptg unavailable; using standard Python encryption.\n")


ensure_optional_speedups()

import asyncio
import builtins
import contextlib
import contextvars
import gc
import getpass
import hashlib
import itertools
import importlib
import json
import inspect
import logging
from logging.handlers import RotatingFileHandler
import math
import os
import platform
from pathlib import Path
import random
import re
import shutil
import sqlite3
import time
import uuid

import nest_asyncio
from telethon import TelegramClient, utils as tl_utils
from telethon.tl import types as tl_types
from telethon.tl.functions.messages import SendMediaRequest
from telethon.tl.functions.upload import SaveBigFilePartRequest
from telethon.sessions import StringSession, SQLiteSession
from telethon.errors import (
    ChatAdminRequiredError,
    ChatForwardsRestrictedError,
    ChatWriteForbiddenError,
    FloodWaitError,
    MessageIdInvalidError,
    PasswordHashInvalidError,
    PhoneCodeExpiredError,
    PhoneCodeInvalidError,
    PhoneNumberBannedError,
    PhoneNumberInvalidError,
    RPCError,
    SessionPasswordNeededError,
)

try:
    from telethon.errors import FloodPremiumWaitError
except ImportError:
    class FloodPremiumWaitError(Exception):
        seconds = 0

FLOOD_ERRORS = (FloodWaitError, FloodPremiumWaitError)


class RepeatedDownloadFloodWaitError(RuntimeError):
    """A single file repeatedly hit FloodWait without byte progress."""


class DownloadStallAbortError(RuntimeError):
    """The download task could not be cancelled cleanly after a stall."""

# ================================================================
# TELEGRAM UNIVERSAL SUITE v14.0 ELITE MERGED
# SMART-ROLES / AUTO-SELECT / PROTECTED-CHANNEL RELAY
# ================================================================

VERSION = "15.4 LIVE TRANSFER PROGRESS / PIPELINED RELAY"

try:
    import cryptg  # noqa: F401
    print("⚡ Fast native encryption (cryptg) is active.")
except ImportError:
    print("🐢 cryptg not active: downloads/uploads will be slower.")

nest_asyncio.apply()


def repair_sqlite_connect_if_needed():
    """Restores standard sqlite3.connect if an older Colab cell monkey-patched it."""
    global sqlite3
    try:
        connect_fn = sqlite3.connect
        if inspect.isbuiltin(connect_fn) and getattr(connect_fn, "__module__", None) in ("_sqlite3", "sqlite3"):
            return
        print("⚠️ Detected stale sqlite3.connect patch. Repairing runtime...")
        sqlite3 = importlib.reload(sqlite3)
        if not inspect.isbuiltin(sqlite3.connect):
            raise RuntimeError("sqlite3.connect could not be restored.")
        print("✅ SQLite runtime repaired.")
    except Exception as exc:
        raise RuntimeError("Could not repair Colab sqlite3 runtime. Restart runtime.") from exc


repair_sqlite_connect_if_needed()

# ---------------- CORE PACING & HARDENING ----------------
BATCH_SIZE = 25
DELAY_MIN = 0.9
DELAY_MAX = 1.8
FORWARD_BATCH_MIN = 5
FORWARD_BATCH_MAX = 50
FORWARD_GROW_AFTER = 100
FORWARD_DELAY_FLOOR = 0.6
FORWARD_DELAY_CEILING = 4.0
REQUEST_TIMEOUT = 30.0
REQUEST_RETRIES = 3
CONNECT_RETRIES = 10
CONNECT_RETRY_DELAY = 3
DROP_AUTHOR = True
MAX_UPLOAD_BYTES = 2000 * 1024 * 1024
DRIVE_SYNC_INTERVAL = 5.0

# Anti-Collision Settings (Resolves the 16s infinite FloodWait loop)
UPLOAD_WORKERS = 1             # Keep destination uploads in source order; avoid upload bursts
RELAY_QUEUE_SIZE = 1           # Bounded producer/consumer queue: one upload can overlap the next download
RELAY_PREFETCH_LOOKAHEAD_IDS = 10  # Inspect only this many upcoming message IDs for the next protected media
RELAY_PREFETCH_MIN_BYTES = 8 * 1024 * 1024  # Prefetch only when the current/next file is large enough to overlap usefully
FLOOD_PAD = 3.0                # Buffer after Telegram's requested FloodWait
RELAY_SEND_DELAY = (0.8, 1.5)  # Human pacing between sequential relay uploads
STALL_TIMEOUT = 90.0
MAX_TRANSIENT_RETRIES = 12
RETRY_BACKOFF_START = 5.0
RETRY_BACKOFF_CAP = 300.0
MAX_JOB_RESTARTS = 20
JOB_RESTART_BACKOFF_CAP = 600.0
DOWNLOAD_CHUNK = 512 * 1024
CHUNKED_MIN_BYTES = 4 * 1024 * 1024
UPLOAD_PART_SIZE = 512 * 1024
UPLOAD_PART_TIMEOUT = 60.0
RESUMABLE_UPLOAD_MIN_BYTES = 10 * 1024 * 1024 + 1
MIN_FREE_DISK_GB = 5.0
DISK_CHECK_INTERVAL = 3.0
CURSOR_SAVE_EVERY = 200
AUDIT_LOOKBACK_DEST = 100
AUDIT_LOOKBACK_TRANSFERS = 50
PARALLEL_LANES = False
PERMISSION_REFRESH_ON_START = False
AUDIT_PROGRESS_ON_START = True
ALLOW_LEGACY_CURSOR_START = True

# Protected-channel relay / FloodWait failover
RELAY_ON_FLOOD = True
RELAY_MIN_FLOOD = 20

# UI Settings
QUIET = True
STATUS_INTERVAL = 1.0
STATUS_WIDTH = 150
DIGEST_INTERVAL = 600
STALL_SHOW_AFTER = 30
STALL_WARN_AFTER = (180,)
TIMESTAMP_LINES = True
PRINT_EVERY_SKIP = False

# Path Mapping
COLAB_DRIVE_ROOT = Path("/content/drive/MyDrive")
COLAB_BACKUP_DIR = COLAB_DRIVE_ROOT / "TelegramBackup"

if COLAB_DRIVE_ROOT.exists():
    BASE_DIR = COLAB_BACKUP_DIR
    LOCAL_DB_DIR = Path("/content/local_db")
    TEMP_FOLDER = Path("/content/temp_relay")
elif Path("/content").exists():
    try:
        from google.colab import drive
        drive.mount("/content/drive")
        BASE_DIR = COLAB_BACKUP_DIR
    except Exception:
        BASE_DIR = Path("/content/TelegramBackup")
    LOCAL_DB_DIR = Path("/content/local_db")
    TEMP_FOLDER = Path("/content/temp_relay")
else:
    BASE_DIR = Path.cwd() / "TelegramBackup"
    LOCAL_DB_DIR = BASE_DIR / "local_db"
    TEMP_FOLDER = BASE_DIR / "temp"

DRIVE_SESSIONS_DIR = BASE_DIR / "sessions"
DRIVE_DB_PATH = BASE_DIR / "tele_manager.db"
LOCAL_DB_PATH = LOCAL_DB_DIR / "tele_manager.db"
DB_BACKUP_DIR = BASE_DIR / "db_backups"
LOG_PATH = BASE_DIR / "backup.log"

for _p in (BASE_DIR, DRIVE_SESSIONS_DIR, LOCAL_DB_DIR, TEMP_FOLDER, DB_BACKUP_DIR):
    _p.mkdir(parents=True, exist_ok=True)

# ---------------- POWER-USER DIAGNOSTIC LOGGING ----------------
# Default DEBUG is intentionally detailed. Override with environment variable
# TELEGRAM_SUITE_LOG_LEVEL=INFO if you need smaller logs.
LOG_LEVEL_NAME = os.environ.get("TELEGRAM_SUITE_LOG_LEVEL", "DEBUG").strip().upper()
LOG_LEVEL = getattr(logging, LOG_LEVEL_NAME, logging.DEBUG)
LOG_MAX_BYTES = 25 * 1024 * 1024       # 25 MiB per log file
LOG_BACKUP_COUNT = 10                  # current + 10 rotated files
DIAGNOSTIC_LOGGING = os.environ.get("TELEGRAM_SUITE_DIAGNOSTICS", "1") != "0"

logger = logging.getLogger("telegram_suite")
logger.setLevel(logging.DEBUG)
logger.propagate = False

# Notebook re-runs can leave handlers alive; replace only this suite's handlers
# to prevent duplicate log lines and stale handlers.
for _old_handler in list(logger.handlers):
    logger.removeHandler(_old_handler)
    with contextlib.suppress(Exception):
        _old_handler.close()

_fmt = logging.Formatter(
    "%(asctime)s.%(msecs)03d | %(levelname)-8s | pid=%(process)d | "
    "%(name)s.%(funcName)s:%(lineno)d | %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
try:
    _fh = RotatingFileHandler(
        LOG_PATH,
        maxBytes=LOG_MAX_BYTES,
        backupCount=LOG_BACKUP_COUNT,
        encoding="utf-8",
        delay=False,
    )
    _fh.setLevel(LOG_LEVEL)
    _fh.setFormatter(_fmt)
    logger.addHandler(_fh)
except OSError as _log_setup_error:
    _fh = None
    print(f"⚠️ Cannot open detailed log file {LOG_PATH}: {_log_setup_error}")

# Capture useful Telethon warnings/errors into the SAME rotating file. Do not
# enable Telethon DEBUG: it can expose excessive protocol noise and huge logs.
for _named_logger in (logging.getLogger("telethon"), logging.getLogger("asyncio")):
    _named_logger.setLevel(logging.WARNING)
    _named_logger.propagate = False
    for _old_handler in list(_named_logger.handlers):
        _named_logger.removeHandler(_old_handler)
    if _fh is not None:
        _named_logger.addHandler(_fh)

_DIAG_RUN_ID = uuid.uuid4().hex[:12]
_DIAG_JOB_ID = contextvars.ContextVar("telegram_suite_job_id", default="-")
_DIAG_TRANSFER_ID = contextvars.ContextVar("telegram_suite_transfer_id", default="-")
_DIAG_EVENT_COUNTER = itertools.count(1)
_DIAG_SECRET_KEYS = {
    "session", "session_string", "string_session", "api_hash", "password",
    "cloud_password", "login_code", "phone_code", "auth_key", "bot_token",
    "authorization", "access_hash", "file_id", "random_id",
}


def _diag_mask_phone(value) -> str:
    text = str(value or "")
    digits = re.sub(r"\D", "", text)
    if len(digits) < 5:
        return "***"
    return "***" + digits[-4:]


def _diag_clean_text(value: str, *, max_len: int = 600) -> str:
    text = str(value).replace("\r", "\\r").replace("\n", "\\n")
    # Defensive redaction for accidental exception messages containing secrets.
    text = re.sub(r"(?i)(api[_ -]?hash|session[_ -]?string|cloud[_ -]?password|login[_ -]?code|phone[_ -]?code|bot[_ -]?token)\s*[:=]\s*[^ ,;]+",
                  r"\1=<REDACTED>", text)
    text = re.sub(r"(?i)1[A-Za-z0-9_-]{90,}", "<POSSIBLE_SESSION_REDACTED>", text)
    if len(text) > max_len:
        text = text[:max_len] + f"…<{len(text)-max_len} chars omitted>"
    return text


def _diag_value(value, key: str = "", depth: int = 0):
    """Build a safe, compact diagnostic summary; never serialize credentials."""
    key_l = str(key).lower()
    if any(secret in key_l for secret in _DIAG_SECRET_KEYS):
        return "<REDACTED>"
    if depth > 3:
        return f"<{type(value).__name__}>"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, str):
        if "phone" in key_l and value:
            return _diag_mask_phone(value)
        return _diag_clean_text(value)
    if isinstance(value, BaseException):
        return {
            "type": type(value).__name__,
            "message": _diag_clean_text(value),
            "seconds": getattr(value, "seconds", None),
            "request_hint": _diag_request_hint(value),
        }
    if isinstance(value, TelegramClient):
        return {
            "type": "TelegramClient",
            "connected": bool(value.is_connected()),
            "account": _diag_mask_phone(getattr(value, "_oai_account_phone", "")),
        }
    if isinstance(value, tl_types.Message):
        media = getattr(value, "media", None)
        file_obj = getattr(value, "file", None)
        return {
            "type": "Message",
            "message_id": getattr(value, "id", None),
            "grouped_id": getattr(value, "grouped_id", None),
            "noforwards": bool(getattr(value, "noforwards", False)),
            "media_type": type(media).__name__ if media is not None else None,
            "file_name": _diag_clean_text(getattr(file_obj, "name", "") or "", max_len=180),
            "file_size": getattr(file_obj, "size", None),
            "has_text": bool((getattr(value, "raw_text", "") or "").strip()),
        }
    if isinstance(value, dict):
        # Account objects are reduced to identity/status fields only.
        if "session_string" in value or "api_hash" in value:
            allowed = ("first_name", "username", "phone", "account_status", "status", "premium")
            return {k: _diag_value(value.get(k), k, depth + 1) for k in allowed if k in value}
        allowed_tracker = {
            "last", "byte_progress", "flood_wait_until", "status", "message_id",
            "bytes_done", "bytes_total", "size", "attempt", "consecutive_floods_without_bytes",
            "cancel_failed", "stall_retries", "flood_count", "last_logged_bytes", "request_hint",
            "download_attempt", "upload_attempt", "message_started", "file_name",
            "speed_mib_s", "_speed_sample_time", "_speed_sample_bytes",
        }
        if "byte_progress" in value or "flood_wait_until" in value or "cancel_failed" in value:
            result = {k: _diag_value(v, k, depth + 1) for k, v in value.items() if k in allowed_tracker}
            if value.get("_client") is not None:
                result["client"] = _diag_value(value.get("_client"), "client", depth + 1)
            return result
        result = {}
        for k, v in list(value.items())[:40]:
            if any(secret in str(k).lower() for secret in _DIAG_SECRET_KEYS):
                result[k] = "<REDACTED>"
            else:
                result[k] = _diag_value(v, str(k), depth + 1)
        if len(value) > 40:
            result["_omitted_keys"] = len(value) - 40
        return result
    if isinstance(value, (list, tuple, set, frozenset)):
        seq = list(value)
        return [_diag_value(item, key, depth + 1) for item in seq[:20]] + ([f"... {len(seq)-20} more"] if len(seq) > 20 else [])
    if hasattr(value, "channel_id") and hasattr(value, "access_hash"):
        return {"type": type(value).__name__, "channel_id": getattr(value, "channel_id", None), "access_hash_present": True}
    # Do not repr arbitrary Telethon protocol/session objects; repr may be huge.
    return f"<{type(value).__module__}.{type(value).__name__}>"


def _diag_request_hint(exc) -> str:
    text = str(exc or "")
    match = re.search(r"(?:caused by\s+|request\s+)([A-Za-z][A-Za-z0-9_]*Request)", text, re.I)
    return match.group(1) if match else "unknown_or_not_in_exception"


def log_diag(level: int, event: str, **fields) -> None:
    """Emit a machine-searchable, secret-redacted event to backup.log.

    This helper is fail-safe: a diagnostics failure must never break the backup.
    """
    if not DIAGNOSTIC_LOGGING:
        return
    try:
        payload = {
            "event_id": next(_DIAG_EVENT_COUNTER),
            "event": event,
            "run_id": _DIAG_RUN_ID,
            "job_id": _DIAG_JOB_ID.get(),
            "transfer_id": _DIAG_TRANSFER_ID.get(),
        }
        for key, value in fields.items():
            payload[key] = _diag_value(value, key)
        logger.log(level, "DIAG %s", json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
    except Exception:
        # Diagnostics must never crash or alter the transfer itself.
        with contextlib.suppress(Exception):
            logger.error("DIAG logging failed for event=%s", _diag_clean_text(event, max_len=100))


def _diag_arguments(func, args, kwargs):
    try:
        bound = inspect.signature(func).bind_partial(*args, **kwargs)
        return {k: _diag_value(v, k) for k, v in bound.arguments.items()}
    except Exception:
        return {"positional_count": len(args), "keyword_names": sorted(kwargs.keys())}


log_diag(
    logging.INFO,
    "logging_initialized",
    version=VERSION,
    python=sys.version.split()[0],
    platform=platform.platform(),
    pid=os.getpid(),
    log_path=str(LOG_PATH),
    log_level=LOG_LEVEL_NAME,
    log_max_bytes=LOG_MAX_BYTES,
    log_backup_count=LOG_BACKUP_COUNT,
    diagnostics_enabled=DIAGNOSTIC_LOGGING,
    base_dir=str(BASE_DIR),
    temp_dir=str(TEMP_FOLDER),
    db_path=str(LOCAL_DB_PATH),
    stall_timeout_seconds=STALL_TIMEOUT,
    download_chunk_bytes=DOWNLOAD_CHUNK,
    upload_part_bytes=UPLOAD_PART_SIZE,
    relay_queue_size=RELAY_QUEUE_SIZE,
    upload_workers=UPLOAD_WORKERS,
)


def silent_asyncio_handler(loop, context):
    exc = context.get("exception")
    if isinstance(exc, (sqlite3.OperationalError, ConnectionResetError, BrokenPipeError, asyncio.CancelledError)):
        return
    message = str(context.get("message", ""))
    if "database is locked" in message.lower():
        return
    if exc:
        logger.error("Asyncio unhandled: %s", exc)


def purge_ghost_clients():
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    for obj in list(gc.get_objects()):
        try:
            if isinstance(obj, TelegramClient) and obj.is_connected():
                with contextlib.suppress(Exception):
                    res = obj.disconnect()
                    if inspect.isawaitable(res):
                        loop.run_until_complete(res)
        except Exception:
            pass


purge_ghost_clients()

# ---------------- HELPERS & CLEANERS ----------------
def fmt_duration(seconds: float) -> str:
    seconds = max(0, int(seconds))
    hours, rem = divmod(seconds, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}h {minutes:02d}m {secs:02d}s" if hours else f"{minutes:02d}m {secs:02d}s"


_TME_LINK_RE = re.compile(r"(?:https?://)?(?:www\.)?(?:t|telegram)\.me/\S+", re.I)
_MENTION_RE = re.compile(r"(?<![\w.])@\w+")


def sanitize_caption(text: str) -> str:
    if not text:
        return ""
    cleaned = _TME_LINK_RE.sub("", text)
    cleaned = _MENTION_RE.sub("", cleaned)
    cleaned = re.sub(r"[ \t]+", " ", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


def entities_are_clean(entities) -> bool:
    for ent in entities or []:
        if isinstance(ent, tl_types.MessageEntityTextUrl) and re.search(r"(?:t|telegram)\.me/", getattr(ent, "url", "") or "", re.I):
            return False
        if isinstance(ent, (tl_types.MessageEntityMentionName, tl_types.InputMessageEntityMentionName)):
            return False
    return True


def prepare_text(msg):
    raw = msg.raw_text or ""
    cleaned = sanitize_caption(raw)
    entities = None
    if cleaned and cleaned == raw and msg.entities and entities_are_clean(msg.entities):
        entities = msg.entities
    return cleaned, entities


def flood_seconds(exc) -> int:
    try:
        return max(1, int(getattr(exc, "seconds", 0) or 0))
    except (TypeError, ValueError):
        return 5


_FATAL_ERROR_NAMES = {
    "AuthKeyUnregisteredError", "AuthKeyInvalidError", "AuthKeyDuplicatedError",
    "SessionRevokedError", "SessionExpiredError", "UserDeactivatedError",
    "PhoneNumberBannedError", "ChannelPrivateError", "ChannelInvalidError",
    "ChatWriteForbiddenError", "ChatAdminRequiredError",
}


def is_fatal_error(exc) -> bool:
    return type(exc).__name__ in _FATAL_ERROR_NAMES


def backoff_delay(attempt: int) -> float:
    base = min(RETRY_BACKOFF_CAP, RETRY_BACKOFF_START * (2 ** max(0, attempt - 1)))
    return base * random.uniform(0.9, 1.1)

# ---------------- LIVE MONITORING LAYER ----------------
_builtin_print = builtins.print


class LiveStatus:
    SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

    def __init__(self):
        self.active = False
        self.line_visible = False
        self._rendered_line_count = 0
        self._task = None
        self._tick = 0
        self.reset_session()

    def reset_session(self):
        now = time.monotonic()
        self.t0 = now
        self.phase = "Idle"
        self.action = ""
        self.hint = ""
        self.action_since = now
        self.last_progress = now
        self.wait_until = None
        self.transfer = ""
        self.extra = ""
        self.cur_id = None
        self.c = {}
        self.overall_done = None
        self.overall_total = None
        self._digest_at = now
        self._stall_stamp = None
        self._stall_done = set()
        self._rendered_line_count = 0

    def bump(self, key, n=1):
        self.c[key] = self.c.get(key, 0) + n

    def touch(self):
        self.last_progress = time.monotonic()

    def scan(self, msg_id):
        self.cur_id = msg_id
        self.c["scanned"] = self.c.get("scanned", 0) + 1

    def event(self, text):
        self.touch()

    def set_phase(self, phase, action="", hint=""):
        self.phase = phase
        self.set_action(action, hint)

    def set_action(self, action, hint="", show=True, wait=None):
        now = time.monotonic()
        if action != self.action:
            self.action = action
            self.action_since = now
            self.last_progress = now
        self.hint = hint
        self.wait_until = (now + wait) if wait else None
        if show:
            self.render()

    def wait_for(self, what, hint=""):
        text = f"waiting for Telegram: {what}"
        if text != self.action:
            self.action = text
            self.action_since = time.monotonic()
            self.hint = hint
        self.wait_until = None

    def snapshot(self):
        return (self.action, self.hint, self.action_since)

    def restore(self, snap):
        self.action, self.hint, self.action_since = snap

    async def pause(self, seconds, label, hint=""):
        seconds = max(0.0, float(seconds))
        self.set_action(label, hint, wait=seconds)
        try:
            await asyncio.sleep(seconds)
        finally:
            self.wait_until = None
            self.touch()

    def _clear_live_block(self):
        """Clear the complete one- or multi-line live status block."""
        if not self.line_visible:
            return
        count = max(1, int(self._rendered_line_count or 1))
        try:
            for index in range(count):
                sys.stdout.write("\r\033[K")
                if index < count - 1:
                    sys.stdout.write("\033[1A")
            sys.stdout.flush()
        finally:
            self.line_visible = False
            self._rendered_line_count = 0

    def render(self):
        if not self.active:
            return
        try:
            now = time.monotonic()
            self._tick += 1
            parts = [f"{self.SPINNER[self._tick % len(self.SPINNER)]} {fmt_duration(now - self.t0)}", self.phase]
            transfer_rows = [part.strip() for part in re.split(r"\s+‖\s+", str(self.transfer or "")) if part.strip()]

            if self.wait_until is not None:
                left = max(0, int(self.wait_until - now + 0.999))
                parts.append(f"💤 {self.action} {left}s")
            elif not transfer_rows and self.action:
                parts.append(self.action)

            idle = now - self.last_progress
            if idle >= STALL_SHOW_AFTER:
                parts.append(f"no progress {int(idle)}s")
            if self.extra:
                parts.append(self.extra)
            c = self.c
            if c.get("scanned") and not transfer_rows:
                parts.append(f"scan #{self.cur_id}")
            if self.overall_done and self.overall_total:
                done = self.overall_done()
                parts.append(f"{done:,}/{self.overall_total:,} ({min(done / self.overall_total * 100, 100):.1f}%)")
            if c.get("floods"):
                parts.append(f"floods {c['floods']}")

            lines = [" │ ".join(parts)]
            # Give download and upload their own rows so neither live transfer gets
            # truncated by the other when both accounts are active simultaneously.
            lines.extend(f"  {row}" for row in transfer_rows)
            lines = [line[:STATUS_WIDTH - 1] + "…" if len(line) > STATUS_WIDTH else line for line in lines]

            self._clear_live_block()
            sys.stdout.write("\n".join(lines))
            sys.stdout.flush()
            self.line_visible = True
            self._rendered_line_count = len(lines)
        except Exception:
            pass

    def _housekeeping(self, now):
        if self.wait_until is None:
            idle = now - self.last_progress
            if self._stall_stamp != self.last_progress:
                self._stall_stamp = self.last_progress
                self._stall_done = set()
            for level in STALL_WARN_AFTER:
                if idle >= level and level not in self._stall_done:
                    self._stall_done.add(level)
                    print(f"⚠️ No progress for {fmt_duration(idle)} — {self.phase} → {self.action or 'working'}.")

        if now - self._digest_at >= DIGEST_INTERVAL:
            c = self.c
            line = f"🕒 forwarded {c.get('forwarded', 0):,} · relayed {c.get('relayed', 0):,} · floods {c.get('floods', 0)}"
            if self.overall_done and self.overall_total:
                done = self.overall_done()
                line += f" · {done:,}/{self.overall_total:,} ({min(done / self.overall_total * 100, 100):.1f}%)"
            print(line)
            self._digest_at = now

    async def _beat(self):
        try:
            while self.active:
                try:
                    self._housekeeping(time.monotonic())
                except Exception:
                    pass
                self.render()
                await asyncio.sleep(STATUS_INTERVAL)
        except asyncio.CancelledError:
            pass

    def start(self, phase="Starting", reset=True):
        if reset:
            self.reset_session()
        self.phase = phase
        self.active = True
        if self._task is None or self._task.done():
            self._task = asyncio.ensure_future(self._beat())

    async def stop(self):
        self.active = False
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._clear_live_block()

    def print_summary(self, source_id=None, dest_id=None):
        c = self.c
        print("\n" + "=" * 60)
        print("📋 SESSION COMPLETE SUMMARY")
        print("=" * 60)
        print(f" Total Runtime             : {fmt_duration(time.monotonic() - self.t0)}")
        print(f" Messages Inspected        : {c.get('scanned', 0):,}")
        print(f"   ↳ Already Processed     : {c.get('already_done', 0):,}")
        print(f"   ↳ Telegram Service Msgs : {c.get('service', 0):,}")
        print(f" Native Direct Forwards    : {c.get('forwarded', 0):,}")
        print(f" Relayed (Download+Upload) : {c.get('relayed', 0):,}")
        print(f" Rate-Limit FloodWaits     : {c.get('floods', 0)} (Total wait: {fmt_duration(c.get('flood_seconds', 0))})")
        if source_id is not None and dest_id is not None:
            with contextlib.suppress(Exception):
                summary = db.summary(source_id, dest_id)
                if summary:
                    print(" Database Progress Tally   : " + ", ".join(f"{s}={n:,}" for s, n in sorted(summary.items())))
        print("=" * 60)


live = LiveStatus()

# Per-lane relay status for the two-lane protected-channel bridge.
LANE_TRANSFER: dict[str, str] = {}
ALWAYS_SHOW = ("❌", "⛔", "🎉", "🔁", "⏹", "✔", "🌉", "🕒", "🚨", "⚠️", "💾 Progress", "📋", "=", "🤖")
_last_shown = [True]


def _print(*args, sep=" ", end="\n", file=None, flush=False, force=False):
    if file is not None and file is not sys.stdout:
        _builtin_print(*args, sep=sep, end=end, file=file, flush=flush)
        return
    text = sep.join(str(a) for a in args)
    body = text.lstrip("\n")
    job_line = live.active and end == "\n" and bool(body) and not text.startswith("\r")

    if job_line:
        with contextlib.suppress(Exception):
            logger.info(" ".join(body.split()))
        if QUIET and not force:
            show = body.startswith(ALWAYS_SHOW) or (body[0] in " \t" and _last_shown[0])
            _last_shown[0] = show
            if not show:
                return
        else:
            _last_shown[0] = True

    if live.line_visible:
        live._clear_live_block()
    if job_line and TIMESTAMP_LINES:
        lead = text[:len(text) - len(body)]
        text = f"{lead}[{time.strftime('%H:%M:%S')}] {body}"
    _builtin_print(text, end=end, flush=True)


print = _print  # noqa: A001


async def watch_iter(async_iterable, what: str, set_action: bool = True):
    iterator = async_iterable.__aiter__()
    try:
        while True:
            if set_action:
                live.wait_for(what)
            try:
                item = await iterator.__anext__()
            except StopAsyncIteration:
                return
            live.touch()
            yield item
    finally:
        aclose = getattr(iterator, "aclose", None)
        if aclose is not None:
            with contextlib.suppress(Exception):
                await aclose()


async def ensure_connection(client: TelegramClient):
    if client.is_connected():
        return
    snap = live.snapshot()
    last_error = None
    for attempt in range(1, 4):
        live.set_action(f"reconnecting to Telegram (attempt {attempt}/3)")
        try:
            await client.connect()
            if client.is_connected():
                live.restore(snap)
                return
        except Exception as exc:
            last_error = exc
            if attempt < 3:
                await asyncio.sleep(2)
    live.restore(snap)
    raise ConnectionError(f"Unable to reconnect Telegram client: {last_error}")


async def countdown(seconds: float, label: str = "Cooldown"):
    seconds = max(0, int(seconds))
    if seconds <= 0:
        return
    resume_at = time.strftime("%H:%M:%S", time.localtime(time.time() + seconds))
    print(f"⏳ {label}: pausing {fmt_duration(seconds)} (resumes at ~{resume_at}).", force=seconds >= 120)
    if live.active:
        await live.pause(seconds, label, hint="Telegram rate limit wait. Pacing active.")
        return
    remaining = seconds
    while remaining > 0:
        _builtin_print(f"\r\033[K[{label}] Resuming in: {fmt_duration(remaining)}...", end="", flush=True)
        step = min(5, remaining)
        await asyncio.sleep(step)
        remaining -= step
    _builtin_print()

# ================================================================
# DATABASE STORAGE LAYER
# ================================================================
_DB_TABLES = ("accounts", "channels", "channel_access", "transfer_history", "cursors")
_DB_DRIVE_REPAIR_PENDING = False
_DB_SESSION_BACKUP_CREATED = False
_last_sync_monotonic = 0.0
_last_synced_stamp = None
_sync_refusal_warned = False
_drive_written_stamp = None


def _zero_counts() -> dict[str, int]:
    return {t: 0 for t in _DB_TABLES}


def _file_stamp(path: Path):
    st = path.stat()
    return (st.st_mtime_ns, st.st_size)


_DRIVE_SCRATCH_DIR = LOCAL_DB_DIR / "drive_scratch"
_scratch_cache: dict[str, tuple] = {}


def _on_drive(path: Path) -> bool:
    try:
        return Path(path).resolve() == DRIVE_DB_PATH.resolve()
    except OSError:
        return False


def _local_view(path: Path) -> Path:
    path = Path(path)
    if not _on_drive(path):
        return path
    stamp = _file_stamp(path)
    cached = _scratch_cache.get(str(path))
    if cached and cached[0] == stamp and cached[1].exists():
        return cached[1]

    _DRIVE_SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    dst = _DRIVE_SCRATCH_DIR / (path.name + ".scratch")
    tmp = dst.with_name(dst.name + ".tmp")
    try:
        shutil.copyfile(path, tmp)
        os.replace(tmp, dst)
    finally:
        with contextlib.suppress(OSError):
            tmp.unlink()
    _scratch_cache[str(path)] = (stamp, dst)
    return dst


@contextlib.contextmanager
def _ro_connect(path: Path, timeout: float = 15):
    real = _local_view(path)
    conn = sqlite3.connect(f"{Path(real).resolve().as_uri()}?mode=ro", uri=True, timeout=timeout)
    try:
        yield conn
    finally:
        conn.close()


def _integrity_check_result(path: Path) -> tuple[bool, str]:
    if not path.exists():
        return True, "missing"
    try:
        with _ro_connect(path) as conn:
            rows = conn.execute("PRAGMA integrity_check;").fetchall()
            messages = [str(r[0]) for r in rows if r and r[0] is not None]
            detail = " | ".join(messages) if messages else "no result"
            return detail.strip().lower() == "ok", detail
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"


def _readable_db_counts(path: Path) -> dict[str, int]:
    result = _zero_counts()
    if not path.exists():
        return result
    try:
        with _ro_connect(path) as conn:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            for table in result:
                if table in tables:
                    with contextlib.suppress(sqlite3.DatabaseError):
                        result[table] = int(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])
    except Exception as exc:
        logger.warning("DB count error: %s", exc)
    return result


def _db_has_core_data(path: Path) -> bool:
    c = _readable_db_counts(path)
    return bool(c["accounts"] or c["channels"] or c["channel_access"] or c["transfer_history"])


def _db_score(counts: dict[str, int]) -> tuple[int, int, int, int, int]:
    return (
        int(counts.get("transfer_history", 0)),
        int(counts.get("cursors", 0)),
        int(counts.get("channel_access", 0)),
        int(counts.get("channels", 0)),
        int(counts.get("accounts", 0)),
    )


def _db_signature(path: Path) -> str:
    if not path.exists():
        return ""
    digest = hashlib.sha256()
    try:
        with _ro_connect(path) as conn:
            for table in _DB_TABLES:
                exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
                if not exists:
                    digest.update(f"{table}|MISSING\n".encode())
                    continue
                columns = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
                digest.update(f"{table}|{columns}\n".encode())
                rows = [tuple(r) for r in conn.execute(f"SELECT * FROM {table}")]
                rows.sort(key=repr)
                for row in rows:
                    digest.update(repr(row).encode("utf-8", "replace") + b"\n")
    except Exception as exc:
        raise RuntimeError(f"Database hash error: {exc}") from exc
    return digest.hexdigest()


def _copy_db(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.name + ".tmp")
    with contextlib.suppress(OSError):
        tmp.unlink()
    try:
        shutil.copy2(src, tmp)
        os.replace(tmp, dst)
    finally:
        with contextlib.suppress(OSError):
            tmp.unlink()


def _snapshot_db(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    local_tmp = LOCAL_DB_DIR / (dst.name + ".snapshot.tmp")
    final_tmp = dst.with_name(dst.name + ".tmp")
    for p in (local_tmp, final_tmp):
        with contextlib.suppress(OSError):
            p.unlink()
    try:
        try:
            with _ro_connect(src, timeout=30) as source_conn:
                dest_conn = sqlite3.connect(str(local_tmp))
                try:
                    source_conn.backup(dest_conn)
                finally:
                    dest_conn.close()
        except sqlite3.Error:
            with contextlib.suppress(OSError):
                local_tmp.unlink()
            shutil.copy2(src, local_tmp)
        shutil.copyfile(local_tmp, final_tmp)
        os.replace(final_tmp, dst)
    finally:
        for p in (local_tmp, final_tmp):
            with contextlib.suppress(OSError):
                p.unlink()


def _unique_backup_path(label: str) -> Path:
    timestamp = time.strftime("%Y%m%d_%H%M%S")
    path = DB_BACKUP_DIR / f"tele_manager_{label}_{timestamp}.db"
    if path.exists():
        path = DB_BACKUP_DIR / f"tele_manager_{label}_{timestamp}_{time.time_ns() % 1_000_000:06d}.db"
    return path


def _backup_database_file(src: Path, label: str) -> Path:
    if not src.exists():
        raise FileNotFoundError(src)
    backup_path = _unique_backup_path(label)
    shutil.copy2(src, backup_path)
    backups = sorted(DB_BACKUP_DIR.glob("tele_manager_*.db"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in backups[25:]:
        with contextlib.suppress(OSError):
            old.unlink()
    print(f"🛡️ DB safety backup: {backup_path.name}")
    return backup_path


def _backup_drive_once(label: str) -> None:
    global _DB_SESSION_BACKUP_CREATED
    if _DB_SESSION_BACKUP_CREATED or not DRIVE_DB_PATH.exists():
        return
    with contextlib.suppress(Exception):
        _backup_database_file(DRIVE_DB_PATH, label)
        _DB_SESSION_BACKUP_CREATED = True


def _rebuild_indexes_on_copy(src: Path, label: str) -> Path | None:
    if not src.exists():
        return None
    candidate = _unique_backup_path(f"recovered_{label}")
    work = LOCAL_DB_DIR / (candidate.name + ".work")
    try:
        with contextlib.suppress(OSError):
            work.unlink()
        shutil.copy2(src, work)
        conn = sqlite3.connect(str(work), timeout=30)
        try:
            conn.execute("PRAGMA busy_timeout=30000;")
            conn.execute("REINDEX;")
            conn.execute("VACUUM;")
            rows = conn.execute("PRAGMA integrity_check;").fetchall()
        finally:
            conn.close()
        detail = " | ".join(str(r[0]) for r in rows if r and r[0] is not None)
        if detail.strip().lower() != "ok":
            return None
        _copy_db(work, candidate)
        print(f"✅ SQLite index recovery succeeded: {candidate.name}")
        return candidate
    except Exception as exc:
        logger.exception("SQLite recovery failed: %s", exc)
        return None
    finally:
        with contextlib.suppress(OSError):
            work.unlink()


def _prepare_database_candidate(path: Path, label: str) -> tuple[Path | None, bool]:
    if not path.exists():
        return None, False
    healthy, detail = _integrity_check_result(path)
    if healthy:
        return path, False
    print(f"⚠️ Health warning for {path.name}: {detail}. Repairing copy...")
    repaired = _rebuild_indexes_on_copy(path, label)
    return (repaired, True) if repaired else (None, False)


def prepare_local_database() -> str:
    global _DB_DRIVE_REPAIR_PENDING
    drive_candidate, drive_repaired = (
        _prepare_database_candidate(DRIVE_DB_PATH, "drive") if DRIVE_DB_PATH.exists() else (None, False)
    )
    local_candidate, local_repaired = (
        _prepare_database_candidate(LOCAL_DB_PATH, "local") if LOCAL_DB_PATH.exists() else (None, False)
    )
    if drive_repaired:
        _DB_DRIVE_REPAIR_PENDING = True

    drive_counts = _readable_db_counts(drive_candidate) if drive_candidate else _zero_counts()
    local_counts = _readable_db_counts(local_candidate) if local_candidate else _zero_counts()

    drive_has = bool(drive_candidate and _db_has_core_data(drive_candidate))
    local_has = bool(local_candidate and _db_has_core_data(local_candidate))

    def use(candidate: Path, message: str) -> str:
        if candidate != LOCAL_DB_PATH:
            _copy_db(candidate, LOCAL_DB_PATH)
        print(message)
        return str(LOCAL_DB_PATH)

    if drive_has and not local_has:
        return use(drive_candidate, "💾 Drive database restored to local runtime.")
    if local_has and not drive_has:
        return use(local_candidate, "💾 Local database selected for runtime.")

    if drive_has and local_has:
        if _db_signature(drive_candidate) == _db_signature(local_candidate):
            return use(local_candidate, "✅ Drive/local database contents match.")
        drive_score, local_score = _db_score(drive_counts), _db_score(local_counts)
        if local_score > drive_score:
            return use(local_candidate, "ℹ️ Local copy has more progress; local selected.")
        if drive_score > local_score:
            return use(drive_candidate, "✅ Drive copy has more progress; restored to local.")

        newer_is_local = LOCAL_DB_PATH.stat().st_mtime >= DRIVE_DB_PATH.stat().st_mtime
        chosen = local_candidate if newer_is_local else drive_candidate
        return use(chosen, "⚠️ Equal progress; newer file selected.")

    print("ℹ️ Initializing fresh database.")
    LOCAL_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    return str(LOCAL_DB_PATH)


def _sync_now(stamp) -> None:
    global _DB_DRIVE_REPAIR_PENDING, _last_synced_stamp, _sync_refusal_warned, _drive_written_stamp
    first = _last_synced_stamp is None

    if not DRIVE_DB_PATH.exists():
        _snapshot_db(LOCAL_DB_PATH, DRIVE_DB_PATH)
        _DB_DRIVE_REPAIR_PENDING = False
        _last_synced_stamp = stamp
        with contextlib.suppress(OSError):
            _drive_written_stamp = _file_stamp(DRIVE_DB_PATH)
        print("💾 Database mirrored to Google Drive.")
        return

    drive_unchanged = False
    if not first and not _DB_DRIVE_REPAIR_PENDING and _drive_written_stamp is not None:
        with contextlib.suppress(OSError):
            drive_unchanged = _file_stamp(DRIVE_DB_PATH) == _drive_written_stamp

    if not drive_unchanged:
        local_counts = _readable_db_counts(LOCAL_DB_PATH)
        drive_counts = _readable_db_counts(DRIVE_DB_PATH)
        if _db_score(drive_counts) > _db_score(local_counts):
            if not _sync_refusal_warned:
                print("⚠️ Sync skipped: Drive holds newer progress.")
                _sync_refusal_warned = True
            return
        _sync_refusal_warned = False

    _backup_drive_once("before_sync")
    _snapshot_db(LOCAL_DB_PATH, DRIVE_DB_PATH)
    _DB_DRIVE_REPAIR_PENDING = False
    _last_synced_stamp = stamp
    with contextlib.suppress(OSError):
        _drive_written_stamp = _file_stamp(DRIVE_DB_PATH)


def sync_database_to_drive(force: bool = False) -> None:
    global _last_sync_monotonic
    if not LOCAL_DB_PATH.exists():
        return
    now = time.monotonic()
    if not force and (now - _last_sync_monotonic) < DRIVE_SYNC_INTERVAL:
        return
    sync_started = time.monotonic()
    try:
        stamp = _file_stamp(LOCAL_DB_PATH)
        if DRIVE_DB_PATH.exists() and stamp == _last_synced_stamp and not _DB_DRIVE_REPAIR_PENDING:
            log_diag(logging.DEBUG, "database_drive_sync_skipped_unchanged", force=force,
                     local_db_stamp=stamp, drive_db_exists=True)
            return
        log_diag(logging.DEBUG, "database_drive_sync_start", force=force,
                 local_db_bytes=LOCAL_DB_PATH.stat().st_size if LOCAL_DB_PATH.exists() else 0,
                 drive_db_bytes=DRIVE_DB_PATH.stat().st_size if DRIVE_DB_PATH.exists() else 0)
        _sync_now(stamp)
        log_diag(logging.INFO, "database_drive_sync_complete", force=force,
                 elapsed_seconds=round(time.monotonic() - sync_started, 3),
                 local_db_bytes=LOCAL_DB_PATH.stat().st_size if LOCAL_DB_PATH.exists() else 0,
                 drive_db_bytes=DRIVE_DB_PATH.stat().st_size if DRIVE_DB_PATH.exists() else 0)
    except Exception as exc:
        log_diag(logging.ERROR, "database_drive_sync_failed", force=force,
                 elapsed_seconds=round(time.monotonic() - sync_started, 3),
                 exception_type=type(exc).__name__, exception_message=str(exc))
        logger.exception("Drive sync failed: %s", exc)
    finally:
        _last_sync_monotonic = time.monotonic()


def convert_disk_session_to_string(session_name: str) -> str:
    clean_name = str(session_name).replace(".session", "").strip()
    drive_file = DRIVE_SESSIONS_DIR / f"{clean_name}.session"
    if not drive_file.exists():
        return ""
    temp_base = Path(f"/tmp/mig_{random.randint(10000, 99999)}")
    temp_session_file = Path(f"{temp_base}.session")
    try:
        shutil.copy2(drive_file, temp_session_file)
        session = SQLiteSession(str(temp_base))
        try:
            str_sess = StringSession()
            str_sess._dc_id = session.dc_id
            str_sess._server_address = session.server_address
            str_sess._port = session.port
            str_sess._auth_key = session.auth_key
            return str_sess.save()
        finally:
            with contextlib.suppress(Exception):
                session.close()
    except Exception as exc:
        logger.error("Session migration failed for %s: %s", clean_name, exc)
        return ""
    finally:
        with contextlib.suppress(OSError):
            temp_session_file.unlink()

# ================================================================
# SCHEMA & ENTITY ARCHITECTURE
# ================================================================
_TABLE_DDL = {
    "accounts": """
        CREATE TABLE {t} (
            phone TEXT PRIMARY KEY,
            api_id INTEGER NOT NULL,
            api_hash TEXT NOT NULL,
            session_string TEXT NOT NULL DEFAULT '',
            username TEXT,
            first_name TEXT,
            session_name TEXT,
            account_status TEXT,
            status_detail TEXT,
            last_checked_at REAL,
            premium INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL DEFAULT 0
        )""",
    "channels": """
        CREATE TABLE {t} (
            channel_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            channel_type TEXT NOT NULL CHECK(channel_type IN ('source', 'destination')),
            username TEXT,
            active INTEGER NOT NULL DEFAULT 1,
            last_verified_at REAL,
            created_at REAL NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL DEFAULT 0,
            PRIMARY KEY(channel_id, channel_type)
        )""",
    "channel_access": """
        CREATE TABLE {t} (
            account_phone TEXT NOT NULL,
            channel_id INTEGER NOT NULL,
            channel_type TEXT NOT NULL CHECK(channel_type IN ('source', 'destination')),
            access_hash INTEGER NOT NULL,
            title TEXT,
            username TEXT,
            can_read INTEGER NOT NULL DEFAULT 1,
            can_post INTEGER NOT NULL DEFAULT 0,
            is_admin INTEGER NOT NULL DEFAULT 0,
            is_owner INTEGER NOT NULL DEFAULT 0,
            access_state TEXT NOT NULL DEFAULT 'unknown',
            permission_detail TEXT NOT NULL DEFAULT '{{}}',
            verify_error TEXT,
            last_verified_at REAL,
            updated_at REAL NOT NULL,
            PRIMARY KEY(account_phone, channel_id, channel_type),
            FOREIGN KEY(account_phone) REFERENCES accounts(phone) ON DELETE CASCADE
        )""",
    "transfer_history": """
        CREATE TABLE {t} (
            source_id INTEGER NOT NULL,
            dest_id INTEGER NOT NULL,
            msg_id INTEGER NOT NULL,
            status TEXT NOT NULL,
            detail TEXT,
            timestamp REAL NOT NULL,
            dest_msg_id INTEGER,
            method TEXT,
            account_phone TEXT,
            source_fingerprint TEXT,
            dest_fingerprint TEXT,
            verified_at REAL,
            PRIMARY KEY(source_id, dest_id, msg_id)
        )""",
    "cursors": """
        CREATE TABLE {t} (
            source_id INTEGER NOT NULL,
            dest_id INTEGER NOT NULL,
            last_scanned_id INTEGER NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL,
            last_verified_id INTEGER,
            verified_at REAL,
            PRIMARY KEY(source_id, dest_id)
        )""",
}

_TARGET_PKS = {
    "transfer_history": ["source_id", "dest_id", "msg_id"],
    "channels": ["channel_id", "channel_type"],
    "cursors": ["source_id", "dest_id"],
}


class Database:
    PROCESSED_STATUSES = (
        "completed", "skipped_service", "skipped_deleted",
        "skipped_too_large", "skipped_empty", "skipped_no_file",
        "skipped_restricted", "manually_resolved",
    )

    def __init__(self):
        self.path = prepare_local_database()
        self._migrate_legacy_schema()
        self._init_schema()

    @contextlib.contextmanager
    def connect(self):
        conn = sqlite3.connect(self.path, timeout=60, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=60000;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        try:
            yield conn
            conn.commit()
        except BaseException:
            with contextlib.suppress(Exception):
                conn.rollback()
            raise
        finally:
            conn.close()

    @staticmethod
    def _pk_columns(conn, table: str):
        rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
        return [r[1] for r in sorted((r for r in rows if r[5] > 0), key=lambda r: r[5])] if rows else None

    def _migrate_legacy_schema(self):
        path = Path(self.path)
        if not path.exists():
            return
        with _ro_connect(path) as ro:
            needs = [
                (t, self._pk_columns(ro, t), target)
                for t, target in _TARGET_PKS.items()
                if self._pk_columns(ro, t) is not None and self._pk_columns(ro, t) != target
            ]
        if not needs:
            return

        _backup_database_file(path, "before_schema_migration")
        conn = sqlite3.connect(self.path, timeout=60, isolation_level=None)
        try:
            conn.execute("BEGIN IMMEDIATE")
            for table, _, _ in needs:
                cols = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
                new_table = f"{table}__new"
                conn.execute(f"DROP TABLE IF EXISTS {new_table}")
                conn.execute(_TABLE_DDL[table].format(t=new_table))
                dest_col = "COALESCE(dest_id, 0)" if "dest_id" in cols else "0"
                if table == "transfer_history":
                    conn.execute(f"INSERT OR REPLACE INTO {new_table} (source_id, dest_id, msg_id, status, detail, timestamp) SELECT source_id, {dest_col}, msg_id, status, detail, timestamp FROM {table}")
                elif table == "cursors":
                    conn.execute(f"INSERT OR REPLACE INTO {new_table} (source_id, dest_id, last_scanned_id, updated_at) SELECT source_id, {dest_col}, last_scanned_id, updated_at FROM {table}")
                conn.execute(f"DROP TABLE {table}")
                conn.execute(f"ALTER TABLE {new_table} RENAME TO {table}")
            conn.execute("COMMIT")
            print("✅ Database schema migrated cleanly.")
        except Exception as exc:
            with contextlib.suppress(Exception):
                conn.execute("ROLLBACK")
            raise RuntimeError(f"Migration error: {exc}") from exc
        finally:
            conn.close()

    def _ensure_column(self, conn, table: str, column: str, definition: str):
        existing = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        if column not in existing:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")

    def _init_schema(self):
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode=DELETE;")
            for table, ddl in _TABLE_DDL.items():
                conn.execute(ddl.format(t=f"IF NOT EXISTS {table}"))

            self._ensure_column(conn, "accounts", "session_string", "TEXT NOT NULL DEFAULT ''")
            self._ensure_column(conn, "accounts", "username", "TEXT")
            self._ensure_column(conn, "accounts", "first_name", "TEXT")
            self._ensure_column(conn, "accounts", "session_name", "TEXT")
            self._ensure_column(conn, "accounts", "account_status", "TEXT")
            self._ensure_column(conn, "accounts", "status_detail", "TEXT")
            self._ensure_column(conn, "accounts", "last_checked_at", "REAL")
            self._ensure_column(conn, "accounts", "premium", "INTEGER NOT NULL DEFAULT 0")
            self._ensure_column(conn, "accounts", "created_at", "REAL NOT NULL DEFAULT 0")
            self._ensure_column(conn, "accounts", "updated_at", "REAL NOT NULL DEFAULT 0")
            self._ensure_column(conn, "channels", "username", "TEXT")
            self._ensure_column(conn, "channels", "active", "INTEGER NOT NULL DEFAULT 1")
            self._ensure_column(conn, "channels", "last_verified_at", "REAL")
            self._ensure_column(conn, "channels", "created_at", "REAL NOT NULL DEFAULT 0")
            self._ensure_column(conn, "channels", "updated_at", "REAL NOT NULL DEFAULT 0")
            self._ensure_column(conn, "channel_access", "can_read", "INTEGER NOT NULL DEFAULT 1")
            self._ensure_column(conn, "channel_access", "can_post", "INTEGER NOT NULL DEFAULT 0")
            self._ensure_column(conn, "channel_access", "is_admin", "INTEGER NOT NULL DEFAULT 0")
            self._ensure_column(conn, "channel_access", "is_owner", "INTEGER NOT NULL DEFAULT 0")
            self._ensure_column(conn, "channel_access", "access_state", "TEXT NOT NULL DEFAULT 'unknown'")
            self._ensure_column(conn, "channel_access", "permission_detail", "TEXT NOT NULL DEFAULT '{}'")
            self._ensure_column(conn, "channel_access", "verify_error", "TEXT")
            self._ensure_column(conn, "channel_access", "last_verified_at", "REAL")
            self._ensure_column(conn, "transfer_history", "dest_msg_id", "INTEGER")
            self._ensure_column(conn, "transfer_history", "method", "TEXT")
            self._ensure_column(conn, "transfer_history", "account_phone", "TEXT")
            self._ensure_column(conn, "transfer_history", "source_fingerprint", "TEXT")
            self._ensure_column(conn, "transfer_history", "dest_fingerprint", "TEXT")
            self._ensure_column(conn, "transfer_history", "verified_at", "REAL")
            self._ensure_column(conn, "cursors", "last_verified_id", "INTEGER")
            self._ensure_column(conn, "cursors", "verified_at", "REAL")

            rows = conn.execute("SELECT phone, session_name FROM accounts WHERE COALESCE(session_string, '') = '' AND COALESCE(session_name, '') <> ''").fetchall()
            for row in rows:
                converted = convert_disk_session_to_string(row["session_name"])
                if converted:
                    conn.execute("UPDATE accounts SET session_string=? WHERE phone=?", (converted, row["phone"]))

    def add_account(self, phone, api_id, api_hash, session_string, username, first_name):
        now = time.time()
        with self.connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO accounts (phone, api_id, api_hash, session_string, username, first_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (phone, api_id, api_hash, session_string, username, first_name, now, now),
            )
            conn.execute(
                "UPDATE accounts SET api_id=?, api_hash=?, session_string=?, username=?, first_name=?, updated_at=? WHERE phone=?",
                (api_id, api_hash, session_string, username, first_name, now, phone),
            )

    def list_accounts(self) -> list[dict]:
        with self.connect() as conn:
            return [dict(r) for r in conn.execute("SELECT * FROM accounts ORDER BY first_name, phone")]

    def delete_account(self, phone: str):
        with self.connect() as conn:
            conn.execute("DELETE FROM accounts WHERE phone=?", (phone,))

    def add_channel(self, channel_id, title, channel_type, username=None):
        channel_id = int(channel_id)
        now = time.time()
        with self.connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO channels (channel_id, title, channel_type, username, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
                (channel_id, title or "Untitled Channel", channel_type, username or None, now, now),
            )
            conn.execute(
                "UPDATE channels SET title=?, username=COALESCE(?, username), active=1, updated_at=? WHERE channel_id=? AND channel_type=?",
                (title or "Untitled Channel", username or None, now, channel_id, channel_type),
            )

    def replace_channel_identity(self, old_channel_id, channel_type, new_channel_id, title, username=None):
        old_id, new_id = int(old_channel_id), int(new_channel_id)
        if old_id != new_id:
            with self.connect() as conn:
                conn.execute(
                    "UPDATE channels SET active=0 WHERE channel_id=? AND channel_type=?",
                    (old_id, channel_type),
                )
        self.add_channel(new_id, title, channel_type, username=username)

    def get_channel(self, channel_id, channel_type):
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM channels WHERE channel_id=? AND channel_type=? LIMIT 1", (int(channel_id), channel_type)).fetchone()
            return dict(row) if row else None

    def list_channels(self, channel_type=None) -> list[dict]:
        with self.connect() as conn:
            if channel_type:
                rows = conn.execute("SELECT * FROM channels WHERE channel_type=? AND active=1 ORDER BY title", (channel_type,)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM channels WHERE active=1 ORDER BY channel_type, title").fetchall()
            return [dict(r) for r in rows]

    def save_channel_access(
        self, account_phone, channel_id, channel_type, access_hash,
        title="", username=None, can_read=1, can_post=0,
        is_admin=0, is_owner=0, access_state="verified",
        permission_detail=None, verify_error="",
    ):
        channel_id, access_hash, now = int(channel_id), int(access_hash or 0), time.time()
        permission_detail = permission_detail or {}
        if not isinstance(permission_detail, str):
            permission_detail = json.dumps(permission_detail, sort_keys=True, default=str)
        with self.connect() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO channel_access
                    (account_phone, channel_id, channel_type, access_hash, title, username,
                     can_read, can_post, is_admin, is_owner, access_state, permission_detail,
                     verify_error, last_verified_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (account_phone, channel_id, channel_type, access_hash, title or "", username or None,
                 int(can_read), int(can_post), int(is_admin), int(is_owner), access_state,
                 permission_detail, verify_error or None, now if access_state == "verified" else None, now),
            )
            conn.execute(
                """
                UPDATE channel_access
                SET access_hash=?, title=?, username=COALESCE(?, username), can_read=?, can_post=?,
                    is_admin=?, is_owner=?, access_state=?, permission_detail=?, verify_error=?,
                    last_verified_at=?, updated_at=?
                WHERE account_phone=? AND channel_id=? AND channel_type=?
                """,
                (access_hash, title or "", username or None, int(can_read), int(can_post),
                 int(is_admin), int(is_owner), access_state, permission_detail, verify_error or None,
                 now if access_state == "verified" else None, now, account_phone, channel_id, channel_type),
            )

    def get_channel_access(self, account_phone, channel_id, channel_type):
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM channel_access WHERE account_phone=? AND channel_id=? AND channel_type=? LIMIT 1", (account_phone, int(channel_id), channel_type)).fetchone()
            return dict(row) if row else None

    def list_channel_access(self, account_phone=None):
        with self.connect() as conn:
            if account_phone:
                rows = conn.execute("SELECT * FROM channel_access WHERE account_phone=? ORDER BY title, channel_id", (account_phone,)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM channel_access ORDER BY account_phone, title, channel_id").fetchall()
            return [dict(r) for r in rows]

    def load_progress(self, source_id: int, dest_id: int):
        placeholders = ", ".join("?" for _ in self.PROCESSED_STATUSES)
        params = [int(source_id), int(dest_id), *self.PROCESSED_STATUSES]
        with self.connect() as conn:
            done = {
                r[0] for r in conn.execute(
                    f"SELECT msg_id FROM transfer_history WHERE source_id=? AND dest_id=? AND status IN ({placeholders})",
                    params,
                )
            }
            row = conn.execute("SELECT last_scanned_id FROM cursors WHERE source_id=? AND dest_id=? LIMIT 1", (int(source_id), int(dest_id))).fetchone()
            cursor = int(row[0]) if row else 0
            return done, cursor

    def set_cursor(self, source_id: int, dest_id: int, last_id: int):
        now = time.time()
        log_diag(logging.INFO, "database_cursor_set_requested", source_id=source_id,
                 destination_id=dest_id, requested_cursor=last_id)
        sid, did, lid = int(source_id), int(dest_id), int(last_id)
        with self.connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO cursors (source_id, dest_id, last_scanned_id, updated_at) VALUES (?, ?, ?, ?)",
                (sid, did, lid, now),
            )
            conn.execute(
                "UPDATE cursors SET last_scanned_id=MAX(last_scanned_id, ?), updated_at=? WHERE source_id=? AND dest_id=?",
                (lid, now, sid, did),
            )
        log_diag(logging.INFO, "database_cursor_set_complete", source_id=sid,
                 destination_id=did, cursor=lid)

    def rewind_cursor(self, source_id: int, dest_id: int, to_id: int):
        log_diag(logging.WARNING, "database_cursor_rewind_requested", source_id=source_id,
                 destination_id=dest_id, requested_cursor=to_id)
        with self.connect() as conn:
            conn.execute("UPDATE cursors SET last_scanned_id=MIN(last_scanned_id, ?), updated_at=? WHERE source_id=? AND dest_id=?", (max(0, int(to_id)), time.time(), int(source_id), int(dest_id)))
        log_diag(logging.WARNING, "database_cursor_rewind_complete", source_id=source_id,
                 destination_id=dest_id, cursor=to_id)

    def mark_batch(self, source_id: int, dest_id: int, msg_ids: list[int], status: str, detail: str = ""):
        if not msg_ids:
            return
        now = time.time()
        sid, did = int(source_id), int(dest_id)
        with self.connect() as conn:
            conn.executemany("INSERT OR IGNORE INTO transfer_history (source_id, dest_id, msg_id, status, detail, timestamp) VALUES (?, ?, ?, ?, ?, ?)", [(sid, did, int(m), status, detail, now) for m in msg_ids])
            conn.executemany("UPDATE transfer_history SET status=?, detail=?, timestamp=? WHERE source_id=? AND dest_id=? AND msg_id=?", [(status, detail, now, sid, did, int(m)) for m in msg_ids])

    def mark_single(self, source_id, dest_id, msg_id, status, detail=""):
        self.mark_batch(source_id, dest_id, [msg_id], status, detail)

    def summary(self, source_id: int, dest_id: int) -> dict[str, int]:
        with self.connect() as conn:
            return {r[0]: r[1] for r in conn.execute("SELECT status, COUNT(*) FROM transfer_history WHERE source_id=? AND dest_id=? GROUP BY status", (int(source_id), int(dest_id)))}

    def get_uncertain_records(self, source_id=None, dest_id=None) -> list[dict]:
        query = "SELECT * FROM transfer_history WHERE status='uncertain'"
        params = []
        if source_id is not None and dest_id is not None:
            query += " AND source_id=? AND dest_id=?"
            params += [int(source_id), int(dest_id)]
        query += " ORDER BY timestamp DESC LIMIT 100"
        with self.connect() as conn:
            return [dict(r) for r in conn.execute(query, params)]

    def has_uncertain(self, source_id: int, dest_id: int) -> bool:
        with self.connect() as conn:
            return conn.execute("SELECT 1 FROM transfer_history WHERE source_id=? AND dest_id=? AND status='uncertain' LIMIT 1", (int(source_id), int(dest_id))).fetchone() is not None

    def resolve_uncertain(self, source_id: int, dest_id: int, msg_id: int, action: str):
        with self.connect() as conn:
            if action == "skip":
                conn.execute("UPDATE transfer_history SET status='manually_resolved', detail='Resolved manually', timestamp=? WHERE source_id=? AND dest_id=? AND msg_id=?", (time.time(), int(source_id), int(dest_id), int(msg_id)))
            elif action == "retry":
                conn.execute("DELETE FROM transfer_history WHERE source_id=? AND dest_id=? AND msg_id=?", (int(source_id), int(dest_id), int(msg_id)))
        if action == "retry":
            self.rewind_cursor(source_id, dest_id, int(msg_id) - 1)


try:
    db = Database()
    sync_database_to_drive(force=True)
except Exception as _db_startup_error:
    log_diag(logging.CRITICAL, "database_startup_failed", exception_type=type(_db_startup_error).__name__,
             exception_message=str(_db_startup_error), local_db_path=str(LOCAL_DB_PATH),
             drive_db_path=str(DRIVE_DB_PATH))
    logger.exception("Critical database initialization failure")
    raise

_startup_counts = _readable_db_counts(Path(db.path))
print(f"[DB] Ready: {db.path} | Accounts: {_startup_counts['accounts']} | Channels: {_startup_counts['channels']}")
try:
    _disk = shutil.disk_usage(TEMP_FOLDER)
    _disk_fields = {"total_bytes": _disk.total, "used_bytes": _disk.used, "free_bytes": _disk.free,
                    "free_gib": round(_disk.free / (1024 ** 3), 3)}
except Exception as _disk_exc:
    _disk_fields = {"error": f"{type(_disk_exc).__name__}: {_disk_exc}"}
log_diag(logging.INFO, "database_initialized", database_path=db.path,
         startup_counts=_startup_counts, drive_db_exists=DRIVE_DB_PATH.exists(),
         drive_db_bytes=DRIVE_DB_PATH.stat().st_size if DRIVE_DB_PATH.exists() else 0,
         local_db_bytes=LOCAL_DB_PATH.stat().st_size if LOCAL_DB_PATH.exists() else 0,
         temp_disk=_disk_fields)


def make_string_client(session_string: str, api_id: int, api_hash: str) -> TelegramClient:
    if not session_string:
        raise ValueError("Empty StringSession. Re-register account.")
    client = TelegramClient(
        StringSession(session_string),
        int(api_id),
        api_hash,
        connection_retries=CONNECT_RETRIES,
        retry_delay=CONNECT_RETRY_DELAY,
        auto_reconnect=True,
        request_retries=REQUEST_RETRIES,
    )
    client.flood_sleep_threshold = 0
    return client


def get_account_label(acc: dict) -> str:
    name = acc.get("first_name") or ""
    username = f"@{acc['username']}" if acc.get("username") else ""
    phone = acc.get("phone") or ""
    if name and username:
        return f"{name} ({username}) | {phone}"
    return f"{name or 'Account'} | {phone}"


ST_ACTIVE = "active"
ST_LOGGED_OUT = "logged_out"
ST_UNREACHABLE = "unreachable"
ACCOUNT_CHECK_TIMEOUT = 25.0
ACCOUNT_STATUS: dict[str, dict] = {}

def _account_label_base(acc: dict) -> str:
    name = acc.get("first_name") or ""
    username = f"@{acc['username']}" if acc.get("username") else ""
    phone = acc.get("phone") or ""
    if name and username:
        return f"{name} ({username}) | {phone}"
    if name:
        return f"{name} | {phone}"
    if username:
        return f"{username} | {phone}"
    return f"Account ({phone})"

def _status_of(phone) -> str | None:
    return ACCOUNT_STATUS.get(phone, {}).get("status")

def account_badge(phone) -> str:
    return {
        ST_ACTIVE: "✅ active",
        ST_LOGGED_OUT: "❌ logged out",
        ST_UNREACHABLE: "⚠️ unreachable",
    }.get(_status_of(phone), "❔ not checked")

def _active_info(me) -> dict:
    return {
        "status": ST_ACTIVE,
        "detail": "",
        "premium": bool(getattr(me, "premium", False)),
        "checked_at": time.time(),
    }

def _persist_account_health(acc: dict, info: dict) -> None:
    now = time.time()
    with contextlib.suppress(Exception):
        with db.connect() as conn:
            conn.execute(
                "UPDATE accounts SET account_status=?, status_detail=?, last_checked_at=?, premium=?, updated_at=? WHERE phone=?",
                (
                    info.get("status"),
                    info.get("detail", "")[:500],
                    info.get("checked_at", now),
                    int(bool(info.get("premium"))),
                    now,
                    acc["phone"],
                ),
            )


async def check_account_session(acc: dict) -> dict:
    """
    Check the saved StringSession without deleting or replacing it.
    A successful session stays saved until the user explicitly removes it.
    """
    phone = acc["phone"]
    info = {"status": ST_UNREACHABLE, "detail": "", "premium": False, "checked_at": time.time()}

    if not acc.get("session_string"):
        info.update(status=ST_LOGGED_OUT, detail="no saved session")
        ACCOUNT_STATUS[phone] = info
        _persist_account_health(acc, info)
        return info

    client = None
    try:
        client = make_string_client(acc["session_string"], acc["api_id"], acc["api_hash"])

        async def probe():
            await client.connect()
            if not await client.is_user_authorized():
                return None
            return await client.get_me()

        me = await asyncio.wait_for(probe(), timeout=ACCOUNT_CHECK_TIMEOUT)
        if me is None:
            info.update(status=ST_LOGGED_OUT, detail="session revoked or expired")
        else:
            info = _active_info(me)
    except FLOOD_ERRORS as exc:
        info.update(detail=f"Telegram asked to wait {flood_seconds(exc)}s")
    except asyncio.TimeoutError:
        info.update(detail=f"no answer within {ACCOUNT_CHECK_TIMEOUT:.0f}s")
    except Exception as exc:
        if is_fatal_error(exc):
            info.update(status=ST_LOGGED_OUT, detail=type(exc).__name__)
        else:
            info.update(detail=f"{type(exc).__name__}: {exc}"[:120])
    finally:
        if client is not None:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(client.disconnect(), timeout=10)

    ACCOUNT_STATUS[phone] = info
    _persist_account_health(acc, info)
    return info


async def refresh_account_statuses(only_phone: str | None = None) -> None:
    """Check all saved accounts (in parallel) and refresh the cached status."""
    accounts = db.list_accounts()
    for stale in [p for p in ACCOUNT_STATUS if p not in {a["phone"] for a in accounts}]:
        ACCOUNT_STATUS.pop(stale, None)
    if only_phone:
        accounts = [a for a in accounts if a["phone"] == only_phone]
    if not accounts:
        return

    print(f"\n🔎 Checking {len(accounts)} saved account session(s) with Telegram...")
    started = time.monotonic()
    await asyncio.gather(*(check_account_session(a) for a in accounts), return_exceptions=True)
    print(f"✅ Account check finished in {time.monotonic() - started:.1f}s.")

def print_account_health() -> None:
    accounts = db.list_accounts()
    total = len(accounts)
    active = sum(1 for a in accounts if _status_of(a["phone"]) == ST_ACTIVE)
    out = sum(1 for a in accounts if _status_of(a["phone"]) == ST_LOGGED_OUT)
    unreach = sum(1 for a in accounts if _status_of(a["phone"]) == ST_UNREACHABLE)
    unknown = total - active - out - unreach

    line = f"Accounts: {total} registered | ✅ {active} active"
    if out:
        line += f" | ❌ {out} need re-login"
    if unreach:
        line += f" | ⚠️ {unreach} unreachable"
    if unknown:
        line += f" | ❔ {unknown} not checked"
    print(line)

    for index, acc in enumerate(accounts, 1):
        info = ACCOUNT_STATUS.get(acc["phone"], {})
        extra = ""
        if info.get("status") == ST_ACTIVE and info.get("premium"):
            extra = "  ⭐ Premium"
        elif info.get("status") in (ST_LOGGED_OUT, ST_UNREACHABLE) and info.get("detail"):
            extra = f"  ({info['detail']})"
        print(f"   {index}. {_account_label_base(acc)} → {account_badge(acc['phone'])}{extra}")
    if out:
        print("   👉 Use option 10 (Manage Accounts) to re-login or remove the logged-out account(s).")

async def ensure_accounts_usable(primary_acc: dict, relay_acc: dict | None) -> bool:
    """Verify the accounts picked for a job right before it starts. False = do not start."""
    chosen = [("Primary", primary_acc)] + ([("Relay", relay_acc)] if relay_acc else [])
    print("\n🔎 Verifying the selected account session(s)...")
    results = await asyncio.gather(*(check_account_session(a) for _, a in chosen))
    ok = True
    for (role, acc), info in zip(chosen, results):
        label = _account_label_base(acc)
        if info["status"] == ST_ACTIVE:
            print(f"   ✅ {role}: {label} is logged in.")
        elif info["status"] == ST_LOGGED_OUT:
            print(f"   ❌ {role}: {label} is logged out ({info['detail']}). "
                  "Re-login it with menu option 10, or pick another account.")
            ok = False
        else:
            print(f"   ⚠️ {role}: {label} could not be verified ({info['detail']}). Trying anyway...")
    return ok


def safe_int_input(prompt: str, min_val: int | None = None, max_val: int | None = None, allow_cancel: bool = True):
    while True:
        try:
            raw = input(prompt).strip()
        except (KeyboardInterrupt, EOFError):
            return None
        if allow_cancel and raw.lower() == "cancel":
            return None
        try:
            val = int(raw)
        except ValueError:
            print("❌ Invalid input. Enter a number or 'cancel'.")
            continue
        if min_val is not None and val < min_val:
            print(f"❌ Must be at least {min_val}.")
        elif max_val is not None and val > max_val:
            print(f"❌ Must not exceed {max_val}.")
        else:
            return val


# At most one future protected file is prefetched per source/destination pair.
# Prefetching changes no transfer status and never advances the cursor.
PREFETCHED_RELAY_CACHE: dict[tuple[int, int, int], dict] = {}
PREFETCH_RELAY_ACTIVE_DIRS: set[str] = set()


def cleanup_temp_files(keep_partial: bool = True):
    now = time.time()
    preserved_dirs = {
        str(Path(entry["path"]).parent.resolve())
        for entry in PREFETCHED_RELAY_CACHE.values()
        if entry.get("path")
    }
    preserved_dirs.update(PREFETCH_RELAY_ACTIVE_DIRS)
    for path in TEMP_FOLDER.glob("*"):
        with contextlib.suppress(OSError):
            if str(path.resolve()) in preserved_dirs:
                log_diag(logging.DEBUG, "temporary_cleanup_preserved_prefetched_relay_file",
                         directory=str(path), reason="cached or actively-prefetched relay media")
                continue
            if path.is_file():
                path.unlink()
            elif path.is_dir():
                has_part = any(child.suffix == ".part" for child in path.iterdir())
                if keep_partial and has_part and (now - path.stat().st_mtime) < 86400:
                    continue
                shutil.rmtree(path, ignore_errors=True)


async def wait_for_relay_disk_space() -> None:
    warned = False
    while True:
        try:
            free_gb = shutil.disk_usage(TEMP_FOLDER).free / (1024 ** 3)
        except OSError:
            return
        if free_gb >= MIN_FREE_DISK_GB:
            return
        if not warned:
            print(f"\n⚠️ Disk low ({free_gb:.1f} GB free). Pausing until uploads finish...")
            warned = True
        live.touch()
        await asyncio.sleep(DISK_CHECK_INTERVAL)

# ================================================================
# FORWARDING & RELAY ENGINES
# ================================================================
class RestrictedForward(RuntimeError):
    """Telegram refused to forward because the source is "Restrict saving content"."""
    def __init__(self, ids):
        super().__init__(f"forwarding blocked for {len(ids)} message(s)")
        self.ids = list(ids)


async def forward_batch_safe(client, source, dest, source_id, dest_id, ids):
    """Fast native forwarding with conservative retries and exact result capture."""
    if not ids:
        return [], [], {}
    span = f"{ids[0]}-{ids[-1]}" if len(ids) > 1 else f"{ids[0]}"
    attempt = 0
    log_diag(logging.DEBUG, "native_forward_batch_start", source_id=source_id,
             destination_id=dest_id, message_ids=ids, message_count=len(ids),
             message_id_span=span, batch_drop_author=DROP_AUTHOR, client=client,
             request_hint="messages.ForwardMessagesRequest")
    while True:
        try:
            await ensure_connection(client)
            live.set_action(f"forwarding {len(ids)} msg(s) {span}")
            result = await asyncio.wait_for(
                client.forward_messages(dest, ids, from_peer=source, drop_author=DROP_AUTHOR),
                timeout=REQUEST_TIMEOUT,
            )
            sent = list(result) if isinstance(result, (list, tuple)) else [result]
            sent_map = {int(mid): sent[i] for i, mid in enumerate(ids) if i < len(sent) and isinstance(sent[i], tl_types.Message)}
            log_diag(logging.DEBUG, "native_forward_batch_success", source_id=source_id,
                     destination_id=dest_id, message_ids=ids, returned_count=len(sent),
                     verified_message_objects=len(sent_map), attempt=attempt,
                     request_hint="messages.ForwardMessagesRequest")
            return list(ids), [], sent_map
        except FLOOD_ERRORS:
            raise
        except ChatForwardsRestrictedError as exc:
            log_diag(logging.WARNING, "native_forward_batch_restricted", source_id=source_id,
                     destination_id=dest_id, message_ids=ids, exception_type=type(exc).__name__,
                     exception_message=str(exc), request_hint="messages.ForwardMessagesRequest",
                     fallback="isolate_messages_and_target_relay_protected_items")
            raise RestrictedForward(ids) from exc
        except MessageIdInvalidError:
            print(f"\n⚠️ Deleted message in batch {span}. Isolating...")
            await ensure_connection(client)
            existing = await client.get_messages(source, ids=ids)
            if not isinstance(existing, (list, tuple)):
                existing = [existing]
            valid_ids, missing_ids = [], []
            for mid, m in zip(ids, existing):
                (missing_ids if m is None else valid_ids).append(mid)
            if missing_ids:
                db.mark_batch(source_id, dest_id, missing_ids, "skipped_deleted", "Deleted from source")
            if not valid_ids:
                return [], missing_ids, {}
            result = await asyncio.wait_for(
                client.forward_messages(dest, valid_ids, from_peer=source, drop_author=DROP_AUTHOR),
                timeout=REQUEST_TIMEOUT,
            )
            sent = list(result) if isinstance(result, (list, tuple)) else [result]
            sent_map = {int(mid): sent[i] for i, mid in enumerate(valid_ids) if i < len(sent) and isinstance(sent[i], tl_types.Message)}
            return valid_ids, missing_ids, sent_map
        except (ConnectionError, OSError, asyncio.TimeoutError) as exc:
            attempt += 1
            live.bump("retries")
            if attempt >= MAX_TRANSIENT_RETRIES:
                for mid in ids:
                    _upsert_transfer_record(source_id, dest_id, mid, "uncertain", "Forward network outcome is uncertain")
                sync_database_to_drive(force=True)
                raise RuntimeError(f"Forward UNCERTAIN for {span}.") from exc
            delay = backoff_delay(attempt)
            await live.pause(delay, f"network retry {attempt}/{MAX_TRANSIENT_RETRIES}")
        except RPCError:
            raise



def _transfer_progress_update(label: str, tracker: dict, done: int, total: int, now=None) -> float:
    """Update a tracker with a live filename, percent, MB counters and sampled MB/s."""
    now = time.monotonic() if now is None else float(now)
    done = max(0, int(done or 0))
    total = max(0, int(total or 0))
    sample_time = float(tracker.get("_speed_sample_time", 0.0) or 0.0)
    sample_bytes = int(tracker.get("_speed_sample_bytes", done) or 0)
    speed = float(tracker.get("speed_mib_s", 0.0) or 0.0)

    if sample_time <= 0:
        tracker["_speed_sample_time"] = now
        tracker["_speed_sample_bytes"] = done
        speed = 0.0
    elif now - sample_time >= 0.35 or (total > 0 and done >= total):
        delta_bytes = max(0, done - sample_bytes)
        speed = delta_bytes / max(now - sample_time, 1e-6) / (1024 * 1024)
        tracker["speed_mib_s"] = speed
        tracker["_speed_sample_time"] = now
        tracker["_speed_sample_bytes"] = done

    tracker["bytes_done"] = done
    tracker["bytes_total"] = total
    tracker["speed_mib_s"] = speed
    tracker["last"] = now
    tracker["byte_progress"] = now

    raw_name = tracker.get("file_name") or tracker.get("filename") or ""
    file_name = re.sub(r"\s+", " ", str(raw_name)).strip()
    if len(file_name) > 36:
        file_name = file_name[:33] + "…"
    title = str(label or "Transfer").strip()
    if file_name:
        title += f" [{file_name}]"

    if total > 0:
        percent = min(100.0, done * 100.0 / total)
        progress = f"{percent:5.1f}% · {done / (1024 * 1024):.1f}/{total / (1024 * 1024):.1f} MB"
    else:
        progress = f"{done / (1024 * 1024):.1f} MB"
    tracker["status"] = f"{title} · {progress} · {speed:.1f} MB/s"
    return speed


def make_progress_cb(label: str, tracker: dict):
    started = time.monotonic()
    mb = 1024 * 1024
    last_logged_bytes = int(tracker.get("diag_last_logged_bytes", 0) or 0)
    last_logged_time = float(tracker.get("diag_last_logged_time", started) or started)
    last_logged_pct = int(tracker.get("diag_last_logged_pct", -1) or -1)

    def cb(done, total):
        nonlocal last_logged_bytes, last_logged_time, last_logged_pct
        now = time.monotonic()
        # These clocks only move on real callback byte movement.
        speed = _transfer_progress_update(label, tracker, int(done or 0), int(total or 0), now=now)
        pct_value = (int(done * 100 / total) if total else -1)
        should_log = (
            done <= 0 or (total and done >= total)
            or done - last_logged_bytes >= 8 * mb
            or (pct_value >= 0 and pct_value >= last_logged_pct + 5)
            or now - last_logged_time >= 15
        )
        if should_log and (done != last_logged_bytes or now - last_logged_time >= 15):
            log_diag(
                logging.INFO,
                "transfer_byte_progress",
                operation="download_or_upload_callback",
                label=label,
                bytes_done=int(done or 0),
                bytes_total=int(total or 0),
                percent=round(done * 100 / total, 2) if total else None,
                average_mib_per_second=round(int(done or 0) / max(now - started, 1e-6) / mb, 3),
                live_sample_mib_per_second=round(speed, 3),
                elapsed_seconds=round(now - started, 3),
                time_since_previous_progress_log_seconds=round(now - last_logged_time, 3),
                message_id=tracker.get("message_id"),
            )
            last_logged_bytes, last_logged_time = int(done or 0), now
            if pct_value >= 0:
                last_logged_pct = pct_value
            tracker["diag_last_logged_bytes"] = last_logged_bytes
            tracker["diag_last_logged_time"] = last_logged_time
            tracker["diag_last_logged_pct"] = last_logged_pct

    return cb



async def run_with_stall_watchdog(factory, tracker: dict, what: str):
    """Watch for byte-transfer inactivity, while respecting explicit Telegram FloodWaits."""
    started = time.monotonic()
    tracker["last"] = started
    tracker.setdefault("byte_progress", started)
    checkpoints = {15, 30, 60, int(STALL_TIMEOUT)}
    emitted_checkpoints = set()
    log_diag(
        logging.DEBUG,
        "watchdog_start",
        operation=what,
        stall_timeout_seconds=STALL_TIMEOUT,
        initial_bytes_done=tracker.get("bytes_done", 0),
        initial_bytes_total=tracker.get("bytes_total", 0),
        message_id=tracker.get("message_id"),
        tracker=tracker,
    )
    task = asyncio.ensure_future(factory())
    poll = min(5.0, max(0.2, STALL_TIMEOUT / 4))

    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=poll)
            if done:
                result = task.result()
                log_diag(
                    logging.DEBUG,
                    "watchdog_task_completed",
                    operation=what,
                    elapsed_seconds=round(time.monotonic() - started, 3),
                    bytes_done=tracker.get("bytes_done"),
                    bytes_total=tracker.get("bytes_total"),
                    message_id=tracker.get("message_id"),
                )
                return result

            now = time.monotonic()
            flood_until = float(tracker.get("flood_wait_until", 0.0) or 0.0)
            if flood_until:
                # An explicit Telegram cooldown is expected waiting, not a hung
                # transfer. Resume the watchdog clock when that cooldown ends.
                if now < flood_until:
                    continue
                tracker["flood_wait_until"] = 0.0
                tracker["last"] = now

            last_progress = float(tracker.get("last", now))
            idle_seconds = now - last_progress
            for checkpoint in sorted(checkpoints):
                if idle_seconds >= checkpoint and checkpoint not in emitted_checkpoints:
                    emitted_checkpoints.add(checkpoint)
                    log_diag(
                        logging.WARNING if checkpoint >= STALL_TIMEOUT else logging.INFO,
                        "watchdog_no_byte_progress_checkpoint",
                        operation=what,
                        no_byte_progress_seconds=round(idle_seconds, 3),
                        checkpoint_seconds=checkpoint,
                        stall_timeout_seconds=STALL_TIMEOUT,
                        flood_wait_active=bool(float(tracker.get("flood_wait_until", 0.0) or 0.0)),
                        message_id=tracker.get("message_id"),
                        bytes_done=tracker.get("bytes_done"),
                        bytes_total=tracker.get("bytes_total"),
                        tracker=tracker,
                    )
            if idle_seconds >= STALL_TIMEOUT:
                message = (
                    f"{what} made no byte progress for "
                    f"{now - last_progress:.0f}s; cancelling this attempt."
                )
                print(f"\n🧯 STALL WATCHDOG: {message}", force=True)
                log_diag(
                    logging.ERROR,
                    "watchdog_timeout_firing",
                    operation=what,
                    message=message,
                    elapsed_seconds=round(time.monotonic() - started, 3),
                    message_id=tracker.get("message_id"),
                    bytes_done=tracker.get("bytes_done"),
                    bytes_total=tracker.get("bytes_total"),
                    client=tracker.get("_client"),
                )
                logger.warning(message)
                task.cancel()

                done, _ = await asyncio.wait({task}, timeout=5.0)
                if not done:
                    client = tracker.get("_client")
                    if client is not None:
                        with contextlib.suppress(Exception):
                            await asyncio.wait_for(client.disconnect(), timeout=5.0)
                    done, _ = await asyncio.wait({task}, timeout=5.0)

                if not done:
                    tracker["cancel_failed"] = True
                    log_diag(
                        logging.CRITICAL,
                        "watchdog_cancel_failed",
                        operation=what,
                        message_id=tracker.get("message_id"),
                        client=tracker.get("_client"),
                        task_done=task.done(),
                    )
                    raise DownloadStallAbortError(
                        f"{what} stalled and the underlying Telegram request did not cancel. "
                        "The job must stop rather than start a duplicate concurrent request."
                    )

                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
                log_diag(
                    logging.WARNING,
                    "watchdog_cancelled_stalled_task",
                    operation=what,
                    elapsed_seconds=round(time.monotonic() - started, 3),
                    message_id=tracker.get("message_id"),
                    bytes_done=tracker.get("bytes_done"),
                    bytes_total=tracker.get("bytes_total"),
                    partial_file=tracker.get("partial_file"),
                )
                raise asyncio.TimeoutError(message)

    except asyncio.CancelledError:
        task.cancel()
        done, _ = await asyncio.wait({task}, timeout=5.0)
        if not done:
            client = tracker.get("_client")
            if client is not None:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(client.disconnect(), timeout=5.0)
        raise



async def wait_out_flood(exc, tracker: dict, who: str):
    """Honor Telegram's requested cooldown without falsely reporting byte progress."""
    asked = flood_seconds(exc)
    seconds = asked + FLOOD_PAD
    tracker["flood_count"] = int(tracker.get("flood_count", 0) or 0) + 1
    now_mono = time.monotonic()
    byte_stamp = float(tracker.get("byte_progress", tracker.get("last", now_mono)) or now_mono)
    log_diag(
        logging.WARNING,
        "telegram_flood_wait_begin",
        operation=who,
        exception_type=type(exc).__name__,
        exception_message=str(exc),
        request_hint=(tracker.get("request_hint") or _diag_request_hint(exc)),
        requested_seconds=asked,
        configured_padding_seconds=FLOOD_PAD,
        total_wait_seconds=seconds,
        message_id=tracker.get("message_id"),
        bytes_done=tracker.get("bytes_done"),
        bytes_total=tracker.get("bytes_total"),
        seconds_since_actual_byte_progress=round(max(0.0, now_mono - byte_stamp), 3),
        consecutive_flood_count=tracker.get("consecutive_floods_without_bytes"),
        tracker=tracker,
    )
    live.bump("floods")
    live.bump("flood_seconds", seconds)
    print(
        f"⏳ {who}: Telegram rate limit {asked}s (+{FLOOD_PAD:.1f}s buffer). Waiting...",
        force=seconds >= 60,
    )
    wait_started = time.monotonic()
    end = wait_started + seconds
    tracker["flood_wait_until"] = end
    tracker["status"] = f"⏳ {who} FloodWait {seconds}s"
    live.set_action(
        f"⏳ Telegram FloodWait ({who})",
        hint=f"Waiting {fmt_duration(seconds)}; the current message remains pending.",
        show=False,
        wait=seconds,
    )
    try:
        while True:
            rem = end - time.monotonic()
            if rem <= 0:
                break
            tracker["status"] = f"⏳ {who} FloodWait {int(rem + 0.99)}s"
            # Do NOT update tracker['last'] here. It represents the watchdog's
            # transfer-progress clock, not a timer heartbeat.
            await asyncio.sleep(min(1.0, rem))
    finally:
        tracker["status"] = ""
        tracker["flood_wait_until"] = 0.0
        tracker["last"] = time.monotonic()  # begin a fresh timeout window after the wait
        log_diag(
            logging.INFO,
            "telegram_flood_wait_end",
            operation=who,
            exception_type=type(exc).__name__,
            requested_seconds=asked,
            configured_padding_seconds=FLOOD_PAD,
            actual_wait_seconds=round(time.monotonic() - wait_started, 3),
            message_id=tracker.get("message_id"),
            bytes_done=tracker.get("bytes_done"),
            bytes_total=tracker.get("bytes_total"),
            next_action="retry_same_operation",
        )
        live.set_action(f"retrying {who} after FloodWait", show=False)



async def download_resumable(client, message, workdir: Path, tracker: dict, label: str) -> Path:
    """Resume large downloads, but stop safely after repeated FloodWaits without bytes."""
    file_obj = message.file
    size = int(getattr(file_obj, "size", 0) or 0)
    raw_name = getattr(file_obj, "name", None) or f"{message.id}{getattr(file_obj, 'ext', '') or ''}"
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(raw_name)).strip() or f"{message.id}.bin"

    workdir.mkdir(parents=True, exist_ok=True)
    final = workdir / name
    part = workdir / (name + ".part")
    tracker["message_id"] = int(message.id)
    tracker["file_name"] = name
    tracker["bytes_total"] = size
    tracker["partial_file"] = str(part)
    tracker["request_hint"] = "GetFileRequest via iter_download"

    if final.exists() and size and final.stat().st_size == size:
        log_diag(logging.INFO, "download_existing_complete_file_reused", message_id=message.id,
                 path=str(final), bytes_done=final.stat().st_size, bytes_total=size)
        return final

    mb = 1024 * 1024
    consecutive_floods_without_bytes = 0
    last_logged_bytes = -1
    last_logged_pct = -1
    download_overall_started = time.monotonic()
    tracker["bytes_done"] = part.stat().st_size if part.exists() else 0
    tracker["speed_mib_s"] = 0.0
    tracker["_speed_sample_time"] = time.monotonic()
    tracker["_speed_sample_bytes"] = tracker["bytes_done"]
    _transfer_progress_update(label, tracker, tracker["bytes_done"], size, now=tracker["_speed_sample_time"])
    log_diag(
        logging.INFO,
        "resumable_download_start",
        message_id=message.id,
        file_name=name,
        expected_size_bytes=size,
        workdir=str(workdir),
        final_path=str(final),
        partial_path=str(part),
        existing_partial_bytes=part.stat().st_size if part.exists() else 0,
        chunk_bytes=DOWNLOAD_CHUNK,
        request_hint="GetFileRequest via iter_download",
        media_type=type(getattr(message, "media", None)).__name__,
        client=client,
    )
    while True:
        offset = (part.stat().st_size // DOWNLOAD_CHUNK) * DOWNLOAD_CHUNK if part.exists() else 0
        session_start, started, done = offset, time.monotonic(), offset
        tracker["speed_mib_s"] = 0.0
        tracker["_speed_sample_time"] = started
        tracker["_speed_sample_bytes"] = offset
        _transfer_progress_update(label, tracker, offset, size, now=started)
        log_diag(
            logging.INFO,
            "resumable_download_attempt_start",
            message_id=message.id,
            request_hint="GetFileRequest via iter_download",
            attempt_offset_bytes=offset,
            existing_partial_bytes=part.stat().st_size if part.exists() else 0,
            expected_size_bytes=size,
            attempt_number=tracker.get("download_attempt", 0) + 1,
        )
        tracker["download_attempt"] = int(tracker.get("download_attempt", 0) or 0) + 1

        with open(part, "r+b" if part.exists() else "wb") as fh:
            fh.truncate(offset)
            fh.seek(offset)
            try:
                async for chunk in client.iter_download(
                    message.media, offset=offset, request_size=DOWNLOAD_CHUNK, file_size=size or None
                ):
                    fh.write(chunk)
                    done += len(chunk)
                    now = time.monotonic()
                    tracker["last"] = now
                    tracker["byte_progress"] = now
                    consecutive_floods_without_bytes = 0
                    speed = _transfer_progress_update(label, tracker, done, size, now=now)
                    pct_value = int(done * 100 / size) if size else -1
                    if (done - last_logged_bytes >= 8 * mb) or (pct_value >= 0 and pct_value >= last_logged_pct + 5) or (size and done >= size):
                        log_diag(
                            logging.INFO,
                            "resumable_download_byte_progress",
                            message_id=message.id,
                            bytes_done=done,
                            bytes_total=size,
                            percent=round(done * 100 / size, 2) if size else None,
                            current_attempt_mib_per_second=round(speed, 3),
                            total_elapsed_seconds=round(now - started, 3),
                            partial_file=str(part),
                            request_hint="GetFileRequest via iter_download",
                        )
                        last_logged_bytes = done
                        if pct_value >= 0:
                            last_logged_pct = pct_value
            except FLOOD_ERRORS as exc:
                fh.flush()
                consecutive_floods_without_bytes += 1
                tracker["consecutive_floods_without_bytes"] = consecutive_floods_without_bytes
                log_diag(
                    logging.WARNING,
                    "resumable_download_flood_received",
                    message_id=message.id,
                    exception_type=type(exc).__name__,
                    exception_message=str(exc),
                    request_hint=_diag_request_hint(exc) if _diag_request_hint(exc) != "unknown_or_not_in_exception" else "GetFileRequest",
                    requested_seconds=flood_seconds(exc),
                    consecutive_floods_without_bytes=consecutive_floods_without_bytes,
                    bytes_done=part.stat().st_size if part.exists() else 0,
                    bytes_total=size,
                    partial_path=str(part),
                )
                if consecutive_floods_without_bytes >= 4:
                    log_diag(logging.ERROR, "resumable_download_aborted_repeated_floods",
                             message_id=message.id, consecutive_floods_without_bytes=consecutive_floods_without_bytes,
                             bytes_done=part.stat().st_size if part.exists() else 0, bytes_total=size,
                             decision="stop_without_marking_message_processed")
                    raise RepeatedDownloadFloodWaitError(
                        f"Msg {message.id} received 4 consecutive FloodWait responses "
                        "without downloading any new bytes. The message was left pending; "
                        "no cursor was advanced. Try again later."
                    ) from exc
                await wait_out_flood(exc, tracker, "Download")
                continue
        break

    if size and part.stat().st_size != size:
        log_diag(logging.ERROR, "resumable_download_incomplete", message_id=message.id,
                 bytes_done=part.stat().st_size, bytes_total=size, partial_path=str(part), final_path=str(final))
        raise OSError(f"Incomplete download: Msg {message.id}: {part.stat().st_size}/{size} bytes")
    os.replace(part, final)
    log_diag(logging.INFO, "resumable_download_complete", message_id=message.id, path=str(final),
             bytes_done=final.stat().st_size, bytes_total=size,
             total_elapsed_seconds=round(time.monotonic() - download_overall_started, 3))
    return final



async def upload_resumable(client, path, tracker: dict, label: str, state: dict):
    size = os.path.getsize(path)
    part_size = UPLOAD_PART_SIZE
    part_count = max(1, math.ceil(size / part_size))
    file_id = state.setdefault("file_id", random.getrandbits(63))
    done: set = state.setdefault("done", set())
    name = os.path.basename(path)
    mb = 1024 * 1024

    def completed_upload_bytes() -> int:
        # Count the final, smaller chunk accurately even if it completes before other parts.
        return sum(
            min(part_size, max(0, size - idx * part_size))
            for idx in done
            if isinstance(idx, int) and 0 <= idx < part_count
        )

    tracker["file_name"] = name
    tracker["bytes_total"] = size
    tracker["bytes_done"] = completed_upload_bytes()
    tracker["speed_mib_s"] = 0.0
    tracker["_speed_sample_time"] = time.monotonic()
    tracker["_speed_sample_bytes"] = tracker["bytes_done"]
    tracker["request_hint"] = "SaveBigFilePartRequest"
    _transfer_progress_update(label, tracker, tracker["bytes_done"], size, now=tracker["_speed_sample_time"])
    log_diag(
        logging.INFO,
        "resumable_upload_start",
        file_name=name,
        path=str(path),
        size_bytes=size,
        part_size_bytes=part_size,
        part_count=part_count,
        parts_already_done=len(done),
        parts_pending=max(0, part_count - len(done)),
        workers=UPLOAD_WORKERS,
        request_hint="SaveBigFilePartRequest",
        client=client,
    )

    pending: asyncio.Queue = asyncio.Queue()
    for i in range(part_count):
        if i not in done:
            pending.put_nowait(i)

    start_done_bytes, started = completed_upload_bytes(), time.monotonic()
    gate = {"until": 0.0}

    def refresh():
        now = time.monotonic()
        got = completed_upload_bytes()
        _transfer_progress_update(label, tracker, got, size, now=now)

    def throttle(exc, idx, attempt):
        asked = flood_seconds(exc)
        secs = asked + FLOOD_PAD
        now = time.monotonic()
        gate["until"] = max(gate["until"], now + secs)
        tracker["flood_count"] = int(tracker.get("flood_count", 0) or 0) + 1
        log_diag(
            logging.WARNING,
            "resumable_upload_part_flood_wait",
            part_index=idx,
            part_count=part_count,
            attempt=attempt,
            exception_type=type(exc).__name__,
            exception_message=str(exc),
            request_hint="SaveBigFilePartRequest",
            requested_seconds=asked,
            configured_padding_seconds=FLOOD_PAD,
            wait_seconds=secs,
            gate_remaining_seconds=round(max(0.0, gate["until"] - now), 3),
            completed_parts=len(done),
            total_parts=part_count,
            bytes_completed=completed_upload_bytes(),
            file_size_bytes=size,
        )

    async def worker():
        with open(path, "rb") as fh:
            while True:
                try:
                    idx = pending.get_nowait()
                except asyncio.QueueEmpty:
                    return
                fh.seek(idx * part_size)
                data = fh.read(part_size)
                attempt = 0
                while True:
                    wait = gate["until"] - time.monotonic()
                    if wait > 0:
                        if not tracker.get("upload_gate_log_active"):
                            log_diag(logging.INFO, "upload_gate_wait_start", part_index=idx,
                                     request_hint="SaveBigFilePartRequest", wait_seconds=round(wait, 3),
                                     completed_parts=len(done), total_parts=part_count)
                            tracker["upload_gate_log_active"] = True
                        tracker["status"] = f"⏳ upload throttled {int(wait) + 1}s"
                        # This is a timer heartbeat, not byte progress: do not reset tracker['last'].
                        await asyncio.sleep(min(wait, 1.0))
                        continue
                    tracker.pop("upload_gate_log_active", None)
                    part_started = time.monotonic()
                    try:
                        await ensure_connection(client)
                        req = SaveBigFilePartRequest(file_id, idx, part_count, data)
                        log_diag(logging.DEBUG, "upload_part_request_start", part_index=idx,
                                 part_count=part_count, attempt=attempt + 1,
                                 part_bytes=len(data), request_hint="SaveBigFilePartRequest",
                                 timeout_seconds=UPLOAD_PART_TIMEOUT, completed_parts=len(done))
                        ok = await asyncio.wait_for(client(req), timeout=UPLOAD_PART_TIMEOUT)
                        if not ok:
                            raise ConnectionError("Part rejected")
                        log_diag(logging.DEBUG, "upload_part_request_success", part_index=idx,
                                 part_count=part_count, attempt=attempt + 1,
                                 part_bytes=len(data), elapsed_seconds=round(time.monotonic() - part_started, 3),
                                 request_hint="SaveBigFilePartRequest", completed_parts_before=len(done))
                        break
                    except FLOOD_ERRORS as exc:
                        throttle(exc, idx, attempt + 1)
                    except Exception as exc:
                        log_diag(logging.ERROR if is_fatal_error(exc) else logging.WARNING,
                                 "upload_part_request_error", part_index=idx, part_count=part_count,
                                 attempt=attempt + 1, exception_type=type(exc).__name__,
                                 exception_message=str(exc), request_hint="SaveBigFilePartRequest",
                                 elapsed_seconds=round(time.monotonic() - part_started, 3),
                                 fatal=is_fatal_error(exc))
                        if is_fatal_error(exc):
                            raise
                        attempt += 1
                        live.bump("retries")
                        if attempt >= MAX_TRANSIENT_RETRIES:
                            raise
                        delay = backoff_delay(attempt)
                        log_diag(logging.WARNING, "upload_part_retry_scheduled", part_index=idx,
                                 part_count=part_count, attempt=attempt, max_attempts=MAX_TRANSIENT_RETRIES,
                                 retry_delay_seconds=round(delay, 3), exception_type=type(exc).__name__)
                        await asyncio.sleep(delay)
                done.add(idx)
                refresh()
                tracker["bytes_done"] = completed_upload_bytes()
                if len(done) == part_count or len(done) % max(1, int(16 * mb / part_size)) == 0:
                    log_diag(logging.INFO, "resumable_upload_progress", file_name=name,
                             completed_parts=len(done), total_parts=part_count,
                             bytes_done=tracker["bytes_done"], bytes_total=size,
                             percent=round(len(done) * 100 / part_count, 2),
                             average_mib_per_second=round((completed_upload_bytes() - start_done_bytes) / max(time.monotonic() - started, 1e-6) / mb, 3))

    tasks = [asyncio.ensure_future(worker()) for _ in range(UPLOAD_WORKERS)]
    try:
        await asyncio.gather(*tasks)
    except BaseException:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise

    tracker["status"] = ""
    log_diag(logging.INFO, "resumable_upload_complete", file_name=name, path=str(path),
             bytes_done=size, bytes_total=size, completed_parts=len(done), total_parts=part_count,
             elapsed_seconds=round(time.monotonic() - started, 3), request_hint="SaveBigFilePartRequest")
    return tl_types.InputFileBig(file_id, part_count, name)


async def run_relay_pipeline(
    primary_client,
    relay_client,
    source_peer,
    relay_dest_peer,
    source_id: int,
    dest_id: int,
    processed_set: set,
    resume_offset: int,
    cooldown_seconds: int,
    continuous: bool = False,
    only_ids: list[int] | None = None,
    cleanup: bool = True,
    lane: str = "",
    prefetch_next: bool = False,
):
    """
    Relay either everything after `resume_offset`, or (only_ids) just those message IDs.
    `primary_client` DOWNLOADS from `source_peer`; `relay_client` UPLOADS to `relay_dest_peer`.
    In only_ids mode the cursor is never advanced here; the caller owns it.
    `lane` ("A"/"B") is used when two pipelines run at the same time.
    Returns the longest FloodWait (seconds) seen by either account, or 0."""
    if relay_client is None:
        raise RuntimeError("Relay mode requires a second Telegram account.")

    prev_phase = live.phase
    live.set_phase(
        "RELAY BRIDGE" if only_ids is None else "TARGETED RELAY · protected msg",
        ("starting exact-message download + upload" if only_ids is not None else "starting download + upload workers"),
    )

    log_diag(
        logging.INFO,
        "relay_pipeline_start",
        mode="targeted_exact_ids" if only_ids is not None else ("continuous" if continuous else "cooldown_fallback"),
        source_id=source_id,
        destination_id=dest_id,
        exact_message_ids=only_ids,
        resume_offset=resume_offset,
        cooldown_seconds=cooldown_seconds,
        primary_client=primary_client,
        relay_client=relay_client,
        queue_size=RELAY_QUEUE_SIZE,
        source_scanning_allowed=only_ids is None,
        prefetch_next_protected_media=bool(prefetch_next and only_ids is not None),
        prefetch_lookahead_ids=RELAY_PREFETCH_LOOKAHEAD_IDS if prefetch_next else 0,
    )
    if only_ids is not None:
        print(f"\n🎯 [Targeted Relay] Fetching exact protected message ID(s): {', '.join(map(str, only_ids))}")
        print("   No source-channel scan is performed for these IDs.")
    else:
        print("\n🚀 [Relay Engine Active] Primary downloads ➜ Relay uploads")
        print(f"[Relay] Bounded producer/consumer queue: {RELAY_QUEUE_SIZE} | "
              f"Disk reserve: {MIN_FREE_DISK_GB:.1f} GB | "
              "download/upload overlap enabled")
        if continuous:
            print("Restricted-content relay mode: running until source is exhausted or stopped.")
        else:
            print(f"Fallback bridge active for: {fmt_duration(cooldown_seconds)}")

    queue: asyncio.Queue = asyncio.Queue(maxsize=RELAY_QUEUE_SIZE)
    stop_signal = asyncio.Event()    # stop fetching NEW messages
    abort_upload = asyncio.Event()   # discard already-queued items (FloodWait / uncertain)
    wake_time = float("inf") if (continuous or only_ids is not None) else time.time() + max(0, cooldown_seconds)
    # Targeted relay has an explicit message ID, so it must never be blocked by
    # the normal cooldown gate. It fetches only those IDs and returns immediately
    # after their upload(s) finish.
    state = {"flood": 0, "failed": None}
    dl = {"last": time.monotonic(), "byte_progress": time.monotonic(), "flood_wait_until": 0.0, "status": "", "_client": primary_client}   # downloader progress
    ul = {"last": time.monotonic(), "byte_progress": time.monotonic(), "flood_wait_until": 0.0, "status": "", "_client": relay_client}   # uploader progress
    enqueued: set[int] = set()       # guards against re-queueing after a downloader restart
    tag = f"[{lane}] " if lane else ""

    def record_skip(msg_id: int, status: str, detail: str):
        # Cursor deliberately NOT advanced here: earlier messages may still be in the queue.
        db.mark_single(source_id, dest_id, msg_id, status, detail)
        processed_set.add(msg_id)
        live.bump("service" if status == "skipped_service" else "skipped")
        live.event(f"skipped Msg {msg_id}")
        if PRINT_EVERY_SKIP or only_ids is not None:
            print(f"   ↷ {tag}Skipped Msg {msg_id}: {detail}")

    async def message_source():
        if only_ids is not None:
            ids = list(only_ids)
            # Never submit thousands of IDs in one get_messages() call.
            # Keep metadata lookups bounded and watchdog-protected.
            for start in range(0, len(ids), BATCH_SIZE):
                chunk = ids[start:start + BATCH_SIZE]
                results = []

                for attempt in range(1, 4):
                    try:
                        await ensure_connection(primary_client)
                        live.set_action(
                            f"fetching exact protected message ID(s): {', '.join(map(str, chunk))}",
                            show=False,
                        )
                        request_started = time.monotonic()
                        log_diag(logging.DEBUG, "targeted_get_messages_request_start",
                                 message_ids=chunk, source_id=source_id, destination_id=dest_id,
                                 request_hint="messages.GetMessagesRequest", timeout_seconds=REQUEST_TIMEOUT,
                                 client=primary_client)
                        results = await asyncio.wait_for(
                            primary_client.get_messages(source_peer, ids=chunk),
                            timeout=REQUEST_TIMEOUT,
                        )
                        log_diag(logging.DEBUG, "targeted_get_messages_request_success",
                                 message_ids=chunk, elapsed_seconds=round(time.monotonic() - request_started, 3),
                                 result_count=len(results) if isinstance(results, (list, tuple)) else (1 if results else 0),
                                 client=primary_client)
                        break
                    except FLOOD_ERRORS as exc:
                        log_diag(logging.WARNING, "targeted_get_messages_flood_wait",
                                 message_ids=chunk, exception_type=type(exc).__name__,
                                 requested_seconds=flood_seconds(exc), request_hint=_diag_request_hint(exc),
                                 attempt=attempt, client=primary_client)
                        await wait_out_flood(exc, dl, "Fetching message metadata")
                    except (ConnectionError, OSError, asyncio.TimeoutError) as exc:
                        logger.warning(
                            "Metadata lookup failed for %s-%s (%s), attempt %d/3",
                            chunk[0], chunk[-1], exc, attempt,
                        )
                        live.bump("retries")
                        if attempt >= 3:
                            raise
                        await asyncio.sleep(backoff_delay(attempt))
                if not isinstance(results, (list, tuple)):
                    results = [results]
                for mid, found in zip(chunk, results):
                    if found is None:
                        record_skip(mid, "skipped_deleted", "Deleted or unavailable in source")
                    else:
                        yield found
        else:
            async for found in primary_client.iter_messages(
                source_peer, offset_id=resume_offset, reverse=True
            ):
                yield found

    async def fetch_media(message):
        """Download one message; repeated throttling or stalls fail closed, never skip the ID."""
        size = int(getattr(message.file, "size", 0) or 0)
        workdir = TEMP_FOLDER / f"{source_id}_{message.id}"
        label = f"↓ Msg {message.id}"
        dl["message_id"] = int(message.id)
        dl["file_name"] = getattr(message.file, "name", None) or f"message_{message.id}"
        dl["bytes_done"] = 0
        dl["bytes_total"] = size
        dl["speed_mib_s"] = 0.0
        dl["_speed_sample_time"] = time.monotonic()
        dl["_speed_sample_bytes"] = 0
        dl["message_started"] = time.monotonic()
        _transfer_progress_update(label, dl, 0, size, now=dl["_speed_sample_time"])
        log_diag(logging.INFO, "relay_download_message_start", message_id=message.id,
                 source_id=source_id, destination_id=dest_id, expected_size_bytes=size,
                 file_name=getattr(message.file, "name", None), media_type=type(getattr(message, "media", None)).__name__,
                 noforwards=bool(getattr(message, "noforwards", False)), downloader=primary_client,
                 request_path="resumable_iter_download" if message.document is not None and size >= CHUNKED_MIN_BYTES else "download_media_callback")
        attempt = 0
        consecutive_floods_without_bytes = 0
        last_byte_progress = float(dl.get("byte_progress", 0.0) or 0.0)
        dl["_client"] = primary_client

        while not stop_signal.is_set():
            try:
                await wait_for_relay_disk_space()
                await ensure_connection(primary_client)
                if message.document is not None and size >= CHUNKED_MIN_BYTES:
                    path = await run_with_stall_watchdog(
                        lambda: download_resumable(primary_client, message, workdir, dl, label),
                        dl,
                        label,
                    )
                else:
                    dl["request_hint"] = "GetFileRequest via download_media"
                    workdir.mkdir(parents=True, exist_ok=True)
                    cb = make_progress_cb(label, dl)
                    path = await run_with_stall_watchdog(
                        lambda: primary_client.download_media(
                            message, file=str(workdir) + os.sep, progress_callback=cb
                        ),
                        dl,
                        label,
                    )
                dl["status"] = ""
                final_size = os.path.getsize(path) if path and os.path.exists(path) else None
                log_diag(logging.INFO, "relay_download_message_success", message_id=message.id,
                         file_path=path, file_size_bytes=final_size, expected_size_bytes=size,
                         elapsed_seconds=round(time.monotonic() - float(dl.get("message_started", time.monotonic())), 3),
                         downloader=primary_client)
                return path

            except (RepeatedDownloadFloodWaitError, DownloadStallAbortError) as exc:
                state["failed"] = f"Download of Msg {message.id} stopped safely: {exc}"
                stop_signal.set()
                logger.error(state["failed"])
                print(
                    f"\n⛔ {state['failed']}\n"
                    "   The message remains pending; it will not be marked skipped or completed."
                , force=True)
                return None

            except FLOOD_ERRORS as exc:
                current_byte_progress = float(dl.get("byte_progress", 0.0) or 0.0)
                if current_byte_progress > last_byte_progress:
                    consecutive_floods_without_bytes = 0
                    last_byte_progress = current_byte_progress
                consecutive_floods_without_bytes += 1
                if consecutive_floods_without_bytes >= 4:
                    log_diag(logging.ERROR, "relay_download_stopped_after_repeated_floods",
                             message_id=message.id, consecutive_floods_without_bytes=consecutive_floods_without_bytes,
                             bytes_done=dl.get("bytes_done"), bytes_total=size,
                             decision="message_pending_cursor_not_advanced", exception_type=type(exc).__name__,
                             request_hint=_diag_request_hint(exc))
                    state["failed"] = (
                        f"Download of Msg {message.id} stopped after 4 FloodWait responses "
                        "without byte progress. The message remains pending."
                    )
                    stop_signal.set()
                    logger.error(state["failed"])
                    print(f"\n⛔ {state['failed']}", force=True)
                    return None
                await wait_out_flood(exc, dl, "Download")

            except (ConnectionError, OSError, asyncio.TimeoutError, RPCError) as exc:
                dl["status"] = ""
                if isinstance(exc, RPCError) and getattr(exc, "seconds", 0):
                    await wait_out_flood(exc, dl, "Download")
                    continue
                attempt += 1
                live.bump("retries")
                if isinstance(exc, asyncio.TimeoutError) and "no byte progress" in str(exc).lower():
                    state["stall_retries"] = int(state.get("stall_retries", 0)) + 1
                    if state["stall_retries"] >= 2:
                        state["failed"] = (
                            f"Download of Msg {message.id} stalled twice. "
                            "The message remains pending; no cursor was advanced."
                        )
                        stop_signal.set()
                        logger.error(state["failed"])
                        print(f"\n⛔ {state['failed']}", force=True)
                        return None
                if is_fatal_error(exc) or attempt >= MAX_TRANSIENT_RETRIES:
                    state["failed"] = (
                        f"Download of Msg {message.id} failed ({attempt} attempts): "
                        f"{type(exc).__name__}: {exc}"
                    )
                    stop_signal.set()
                    return None
                if "FileReference" in type(exc).__name__:
                    with contextlib.suppress(Exception):
                        fresh = await primary_client.get_messages(source_peer, ids=message.id)
                        if fresh:
                            message = fresh
                delay = backoff_delay(attempt)
                logger.warning(
                    "Download failure on Msg %s (%s), retry %d/%d in %.0fs",
                    message.id, exc, attempt, MAX_TRANSIENT_RETRIES, delay,
                )
                print(
                    f"⚠️ {tag}Download of Msg {message.id} failed ({type(exc).__name__}). "
                    f"Retry {attempt}/{MAX_TRANSIENT_RETRIES} in {int(delay)}s."
                )
                dl["status"] = f"⚠️ {type(exc).__name__}: retry {attempt}/{MAX_TRANSIENT_RETRIES} in {int(delay)}s"
                await asyncio.sleep(delay)
                dl["status"] = ""
        return None


    async def download_worker():
        try:
            iter_errors = 0
            while not stop_signal.is_set() and time.time() < wake_time:
                try:
                    await ensure_connection(primary_client)
                    async for message in watch_iter(message_source(), "next message from source", set_action=False):
                        if stop_signal.is_set() or time.time() >= wake_time:
                            break
                        live.scan(message.id)
                        _source_file = getattr(message, "file", None)
                        log_diag(
                            logging.DEBUG,
                            "relay_source_message_examined",
                            source_id=source_id,
                            destination_id=dest_id,
                            message_id=message.id,
                            already_processed=message.id in processed_set,
                            already_enqueued=message.id in enqueued,
                            service_message=message.action is not None,
                            noforwards=bool(getattr(message, "noforwards", False)),
                            grouped_id=getattr(message, "grouped_id", None),
                            media_type=type(getattr(message, "media", None)).__name__,
                            file_name=getattr(_source_file, "name", None),
                            file_size_bytes=getattr(_source_file, "size", None),
                            has_text=bool((getattr(message, "raw_text", "") or "").strip()),
                            resume_offset=resume_offset,
                            downloader=primary_client,
                        )
                        if message.id in processed_set or message.id in enqueued:
                            live.bump("already_done")
                            continue
                        if lane in ("A", "B") and only_ids is None:
                            wanted_parity = 0 if lane == "A" else 1
                            if int(message.id) % 2 != wanted_parity:
                                continue
                        iter_errors = 0

                        if message.action is not None:
                            record_skip(message.id, "skipped_service", "Telegram service action")
                            continue

                        is_preview = isinstance(message.media, tl_types.MessageMediaWebPage)
                        file_obj = None if is_preview else message.file

                        if file_obj is None:
                            if (message.raw_text or "").strip():
                                enqueued.add(message.id)
                                log_diag(logging.INFO, "relay_queue_item_enqueue_start", message_id=message.id,
                                         item_type="text", queue_size_before=queue.qsize(), queue_maxsize=RELAY_QUEUE_SIZE)
                                await queue.put({"type": "text", "msg": message})
                                log_diag(logging.DEBUG, "relay_queue_item_enqueued", message_id=message.id,
                                         queue_size_after=queue.qsize(), queue_maxsize=RELAY_QUEUE_SIZE)
                            else:
                                record_skip(
                                    message.id, "skipped_no_file", "No text or downloadable media"
                                )
                            continue

                        file_size = getattr(file_obj, "size", 0) or 0
                        if file_size > MAX_UPLOAD_BYTES:
                            record_skip(message.id, "skipped_too_large", f"Size: {file_size} bytes")
                            print(
                                f"⚠️ [Relay] Skipped Msg {message.id}: "
                                f"{file_size / (1024 * 1024):.1f} MB exceeds configured limit."
                            )
                            continue

                        print(
                            f"\n[Primary] {tag}Downloading Msg {message.id} "
                            f"({file_size / (1024 * 1024):.1f} MB)..."
                        )
                        dl_started = time.monotonic()
                        cache_key = (int(source_id), int(dest_id), int(message.id))
                        cached_entry = PREFETCHED_RELAY_CACHE.pop(cache_key, None)
                        if (cached_entry and cached_entry.get("path")
                                and os.path.exists(cached_entry["path"])):
                            file_path = Path(cached_entry["path"])
                            log_diag(logging.INFO, "relay_prefetched_file_reused_by_pipeline",
                                     message_id=message.id, source_id=source_id, destination_id=dest_id,
                                     file_path=str(file_path), file_size_bytes=os.path.getsize(file_path),
                                     downloader=primary_client)
                        else:
                            file_path = await fetch_media(message)
                        if file_path:
                            print(f"[Primary] {tag}Downloaded Msg {message.id} in "
                                  f"{fmt_duration(time.monotonic() - dl_started)}.")
                            enqueued.add(message.id)
                            queue_item = {"type": "media", "msg": message, "path": str(file_path)}
                            log_diag(logging.INFO, "relay_queue_item_enqueue_start", message_id=message.id,
                                     item_type="media", file_path=str(file_path),
                                     file_size_bytes=os.path.getsize(file_path), queue_size_before=queue.qsize(),
                                     queue_maxsize=RELAY_QUEUE_SIZE)
                            await queue.put(queue_item)
                            log_diag(logging.DEBUG, "relay_queue_item_enqueued", message_id=message.id,
                                     queue_size_after=queue.qsize(), queue_maxsize=RELAY_QUEUE_SIZE)
                        elif not stop_signal.is_set():
                            record_skip(
                                message.id, "skipped_no_file", "Telethon returned no downloadable file."
                            )
                    break  # source exhausted (or stop requested)

                except FLOOD_ERRORS as exc:
                    await wait_out_flood(exc, dl, "Reading source")
                except (asyncio.CancelledError, KeyboardInterrupt):
                    raise
                except (ConnectionError, OSError, asyncio.TimeoutError, RPCError) as exc:
                    iter_errors += 1
                    live.bump("retries")
                    if is_fatal_error(exc) or iter_errors >= MAX_TRANSIENT_RETRIES:
                        state["failed"] = (
                            f"Reading the source failed ({iter_errors} attempts): "
                            f"{type(exc).__name__}: {exc}"
                        )
                        stop_signal.set()
                        break
                    delay = backoff_delay(iter_errors)
                    logger.warning(
                        "Relay downloader error (%d/%d): %s; retry in %.0fs",
                        iter_errors, MAX_TRANSIENT_RETRIES, exc, delay,
                    )
                    print(f"⚠️ {tag}Reading the source failed ({type(exc).__name__}). "
                          f"Retry {iter_errors}/{MAX_TRANSIENT_RETRIES} in {int(delay)}s.")
                    dl["status"] = f"⚠️ {type(exc).__name__}: retry in {int(delay)}s"
                    await asyncio.sleep(delay)
                    dl["status"] = ""
        finally:
            with contextlib.suppress(asyncio.CancelledError):
                await queue.put(None)

    async def upload_worker():
        nonlocal resume_offset

        while True:
            item = await queue.get()
            try:
                if item is None:
                    return
                if abort_upload.is_set():
                    continue  # leave it unmarked: it will be retried on the next run

                msg = item["msg"]
                item_path = item.get("path")
                ul["message_id"] = int(msg.id)
                ul["file_name"] = (os.path.basename(item_path) if item_path else f"message_{msg.id}")
                ul["bytes_done"] = 0
                ul["bytes_total"] = os.path.getsize(item_path) if item_path and os.path.exists(item_path) else 0
                ul["speed_mib_s"] = 0.0
                ul["_speed_sample_time"] = time.monotonic()
                ul["_speed_sample_bytes"] = 0
                ul["request_hint"] = "SendMediaRequest or send_file"
                log_diag(logging.INFO, "relay_queue_item_dequeued", message_id=msg.id,
                         item_type=item.get("type"), file_path=item_path,
                         file_size_bytes=ul["bytes_total"], queue_size=queue.qsize(),
                         destination_id=dest_id, uploader=relay_client)
                status, detail = "completed", "relay_transfer"
                attempt = 0

                while True:
                    try:
                        await ensure_connection(relay_client)
                        cleaned, entities = prepare_text(msg)
                        up_started = time.monotonic()
                        send_result = None

                        if item["type"] == "text":
                            if not cleaned:
                                status, detail = "skipped_empty", "Empty after sanitization"
                            else:
                                print(f"[Relay] {tag}Sending text Msg {msg.id} to destination...")
                                send_result = await relay_client.send_message(
                                    relay_dest_peer, cleaned, parse_mode=None, formatting_entities=entities
                                )
                        else:
                            if not item_path or not os.path.exists(item_path):
                                raise FileNotFoundError(f"Relay file missing for Msg {msg.id}: {item_path}")
                            label = f"↑ Msg {msg.id}"
                            file_size = os.path.getsize(item_path)
                            doc = getattr(msg, "document", None)

                            if doc is not None and file_size >= RESUMABLE_UPLOAD_MIN_BYTES:
                                # ---- big file: parts are uploaded one by one and never restarted ----
                                if "handle" not in item:
                                    print(f"⬆️ {tag}Msg {msg.id}: {file_size / 1048576:.0f} MB — resumable upload "
                                          "(throttled parts are retried, the file is never restarted)",
                                          force=True)
                                    item["handle"] = await upload_resumable(
                                        relay_client, item_path, ul, label,
                                        item.setdefault("upload_state", {}),
                                    )
                                media = tl_types.InputMediaUploadedDocument(
                                    file=item["handle"],
                                    mime_type=doc.mime_type or "application/octet-stream",
                                    attributes=list(doc.attributes or []),
                                )
                                # Same random_id on every retry => Telegram never sends it twice.
                                random_id = item.setdefault("random_id", random.getrandbits(63))
                                ul["status"] = f"{label} [{ul.get('file_name') or 'file'}] · 100.0% · {ul.get('bytes_total', 0) / (1024 * 1024):.1f}/{ul.get('bytes_total', 0) / (1024 * 1024):.1f} MB · sending to destination"
                                ul["last"] = time.monotonic()
                                send_result = await asyncio.wait_for(
                                    relay_client(
                                        SendMediaRequest(
                                            peer=relay_dest_peer,
                                            media=media,
                                            message=cleaned or "",
                                            random_id=random_id,
                                            entities=entities,
                                        )
                                    ),
                                    timeout=120,
                                )
                            else:
                                print(f"[Relay] {tag}Uploading Msg {msg.id} to destination...")
                                _transfer_progress_update(label, ul, 0, file_size)
                                cb = make_progress_cb(label, ul)
                                send_result = await run_with_stall_watchdog(
                                    lambda: relay_client.send_file(
                                        relay_dest_peer,
                                        item_path,
                                        caption=cleaned or None,
                                        parse_mode=None,
                                        formatting_entities=entities,
                                        supports_streaming=bool(getattr(msg, "video", None)),
                                        voice_note=bool(getattr(msg, "voice", None)),
                                        video_note=bool(getattr(msg, "video_note", None)),
                                        progress_callback=cb,
                                    ),
                                    ul,
                                    label,
                                )
                            ul["status"] = ""

                        if status == "completed":
                            sent_msg = extract_sent_message(send_result)
                            if sent_msg is None:
                                sent_msg = await find_recent_destination_match(
                                    relay_client, relay_dest_peer, msg,
                                    limit=min(50, AUDIT_LOOKBACK_DEST),
                                    minimum_timestamp=up_started - 5,
                                )
                            if sent_msg is None:
                                _upsert_transfer_record(
                                    source_id, dest_id, msg.id, "uncertain",
                                    "Relay upload returned but destination verification failed.",
                                    method="relay", account_phone=getattr(relay_client, "_oai_account_phone", None),
                                    source_fingerprint=message_fingerprint(msg),
                                )
                                stop_signal.set()
                                abort_upload.set()
                                break
                            _upsert_transfer_record(
                                source_id, dest_id, msg.id, "completed", detail,
                                dest_msg_id=int(sent_msg.id), method="relay",
                                account_phone=getattr(relay_client, "_oai_account_phone", None),
                                source_fingerprint=message_fingerprint(msg),
                                dest_fingerprint=message_fingerprint(sent_msg), verified=True,
                            )
                        else:
                            db.mark_single(source_id, dest_id, msg.id, status, detail)
                        processed_set.add(msg.id)
                        log_diag(logging.INFO, "relay_upload_destination_verified_complete",
                                 message_id=msg.id, source_id=source_id, destination_id=dest_id,
                                 destination_message_id=getattr(sent_msg, "id", None),
                                 upload_elapsed_seconds=round(time.monotonic() - up_started, 3),
                                 file_size_bytes=ul.get("bytes_total"), status=status,
                                 verified=status == "completed", uploader=relay_client)
                        if status == "completed":
                            live.bump("relayed")
                        else:
                            live.bump("skipped")
                        live.event(f"relayed Msg {msg.id}")
                        if only_ids is None and not lane:
                            resume_offset = max(resume_offset, msg.id)
                            db.set_cursor(source_id, dest_id, resume_offset)
                        sync_database_to_drive()
                        took = time.monotonic() - up_started
                        # Only uploads of 30s+ appear on screen; quick ones stay in backup.log.
                        print(f"{'✔' if took >= 30 else '·'} {tag}Relayed Msg {msg.id} in {fmt_duration(took)}")
                        await asyncio.sleep(random.uniform(*RELAY_SEND_DELAY))
                        break

                    except FLOOD_ERRORS as exc:
                        await wait_out_flood(exc, ul, "Upload")  # same file/handle is retried afterwards

                    except FileNotFoundError as exc:
                        logger.error("%s", exc)
                        record_skip(msg.id, "skipped_no_file", str(exc))
                        break

                    except (ConnectionError, OSError, asyncio.TimeoutError, RPCError) as exc:
                        ul["status"] = ""
                        if isinstance(exc, RPCError) and getattr(exc, "seconds", 0):
                            await wait_out_flood(exc, ul, "Upload")
                            continue
                        if is_fatal_error(exc):
                            state["failed"] = f"Upload of Msg {msg.id} impossible: {type(exc).__name__}: {exc}"
                            stop_signal.set()
                            abort_upload.set()
                            break
                        attempt += 1
                        live.bump("retries")
                        if attempt >= MAX_TRANSIENT_RETRIES:
                            logger.error("Upload failed for Msg %s: %s", msg.id, exc)
                            db.mark_single(
                                source_id, dest_id, msg.id, "uncertain",
                                "Relay upload outcome is uncertain; manual review required.",
                            )
                            sync_database_to_drive(force=True)
                            stop_signal.set()
                            abort_upload.set()
                            break
                        delay = backoff_delay(attempt)
                        logger.warning(
                            "Upload failure on Msg %s (%s), retry %d/%d in %.0fs",
                            msg.id, exc, attempt, MAX_TRANSIENT_RETRIES, delay,
                        )
                        print(f"⚠️ {tag}Upload of Msg {msg.id} failed ({type(exc).__name__}). "
                              f"Retry {attempt}/{MAX_TRANSIENT_RETRIES} in {int(delay)}s.")
                        ul["status"] = (
                            f"⚠️ {type(exc).__name__}: retry {attempt}/{MAX_TRANSIENT_RETRIES} in {int(delay)}s"
                        )
                        await asyncio.sleep(delay)
                        ul["status"] = ""

                    except Exception as exc:
                        logger.exception("Unexpected relay error on Msg %s: %s", msg.id, exc)
                        db.mark_single(
                            source_id, dest_id, msg.id, "uncertain", f"Unexpected relay error: {exc}"
                        )
                        sync_database_to_drive(force=True)
                        stop_signal.set()
                        abort_upload.set()
                        break

            except (asyncio.CancelledError, KeyboardInterrupt):
                raise
            finally:
                queue.task_done()
                if item is not None and item.get("path"):
                    with contextlib.suppress(OSError):
                        os.remove(item["path"])
                    with contextlib.suppress(OSError):
                        os.rmdir(os.path.dirname(item["path"]))

    # ------------------------------------------------------------------
    # FAST TARGETED RELAY PATH
    # ------------------------------------------------------------------
    # When the caller already knows the exact protected message ID(s), DO NOT
    # start the generic producer/consumer pipeline and DO NOT iterate the
    # source channel. Fetch those IDs directly, transfer them, and return.
    # This path is intentionally isolated from the full-channel relay logic.
    if only_ids is not None:
        exact_ids = []
        seen_exact = set()
        for raw_id in only_ids:
            try:
                mid = int(raw_id)
            except (TypeError, ValueError):
                continue
            if mid > 0 and mid not in seen_exact:
                seen_exact.add(mid)
                exact_ids.append(mid)

        if not exact_ids:
            print("⚠️ [Targeted Relay] No valid message IDs were supplied.")
            return 0

        print(f"\n🎯 [FAST TARGETED RELAY] Exact message ID(s): {', '.join(map(str, exact_ids))}")
        if prefetch_next:
            print(
                "   ✅ No source-channel iteration. Bounded exact-ID lookahead may pre-download "
                "one upcoming protected file; uploads remain in source order."
            )
        else:
            print("   ✅ Direct get_messages() only — source-channel iteration is disabled.")

        async def direct_upload_message(message, file_path=None):
            """Upload exactly one already-selected message, with retry protection."""
            ul["message_id"] = int(message.id)
            ul["file_name"] = (os.path.basename(file_path) if file_path else f"message_{message.id}")
            ul["bytes_done"] = 0
            ul["bytes_total"] = os.path.getsize(file_path) if file_path and os.path.exists(file_path) else 0
            ul["speed_mib_s"] = 0.0
            ul["_speed_sample_time"] = time.monotonic()
            ul["_speed_sample_bytes"] = 0
            message_upload_started = time.monotonic()
            log_diag(logging.INFO, "relay_upload_message_start", message_id=message.id,
                     source_id=source_id, destination_id=dest_id, file_path=file_path,
                     file_size_bytes=ul["bytes_total"], media_type=type(getattr(message, "media", None)).__name__,
                     uploader=relay_client, request_hint="SendMediaRequest or send_file")
            cleaned, entities = prepare_text(message)
            status, detail = "completed", "relay_transfer"
            attempt = 0
            item = {"type": "media" if file_path else "text", "msg": message, "path": file_path}

            if _needs_recovery_check(source_id, dest_id, message.id):
                recovered = await find_recent_destination_match(
                    relay_client, relay_dest_peer, message,
                    limit=AUDIT_LOOKBACK_DEST,
                )
                if recovered is not None:
                    _upsert_transfer_record(
                        source_id, dest_id, message.id, "completed",
                        "Recovered existing destination copy during relay retry audit",
                        dest_msg_id=int(recovered.id), method="reconciled_existing_copy",
                        account_phone=getattr(relay_client, "_oai_account_phone", None),
                        source_fingerprint=message_fingerprint(message),
                        dest_fingerprint=message_fingerprint(recovered), verified=True,
                    )
                    processed_set.add(message.id)
                    live.bump("relayed")
                    live.event(f"recovered Msg {message.id}")
                    return True

            while True:
                try:
                    await ensure_connection(relay_client)
                    up_started = time.monotonic()
                    send_result = None

                    if file_path is None:
                        if not cleaned:
                            status, detail = "skipped_empty", "Empty after sanitization"
                        else:
                            ul["status"] = f"↑ Msg {message.id} · sending text"
                            ul["last"] = time.monotonic()
                            send_result = await asyncio.wait_for(
                                relay_client.send_message(
                                    relay_dest_peer,
                                    cleaned,
                                    parse_mode=None,
                                    formatting_entities=entities,
                                ),
                                timeout=120,
                            )
                    else:
                        if not os.path.exists(file_path):
                            raise FileNotFoundError(f"Relay file missing for Msg {message.id}: {file_path}")

                        label = f"↑ Msg {message.id}"
                        file_size = os.path.getsize(file_path)
                        doc = getattr(message, "document", None)

                        if doc is not None and file_size >= RESUMABLE_UPLOAD_MIN_BYTES:
                            print(
                                f"⬆️ Msg {message.id}: {file_size / 1048576:.0f} MB — "
                                "resumable targeted upload",
                                force=True,
                            )
                            handle = await upload_resumable(
                                relay_client,
                                file_path,
                                ul,
                                label,
                                item.setdefault("upload_state", {}),
                            )
                            media = tl_types.InputMediaUploadedDocument(
                                file=handle,
                                mime_type=doc.mime_type or "application/octet-stream",
                                attributes=list(doc.attributes or []),
                            )
                            random_id = item.setdefault("random_id", random.getrandbits(63))
                            ul["status"] = f"{label} [{ul.get('file_name') or 'file'}] · 100.0% · {ul.get('bytes_total', 0) / (1024 * 1024):.1f}/{ul.get('bytes_total', 0) / (1024 * 1024):.1f} MB · sending to destination"
                            ul["last"] = time.monotonic()
                            send_result = await asyncio.wait_for(
                                relay_client(
                                    SendMediaRequest(
                                        peer=relay_dest_peer,
                                        media=media,
                                        message=cleaned or "",
                                        random_id=random_id,
                                        entities=entities,
                                    )
                                ),
                                timeout=120,
                            )
                        else:
                            _transfer_progress_update(label, ul, 0, file_size)
                            cb = make_progress_cb(label, ul)
                            send_result = await run_with_stall_watchdog(
                                lambda: relay_client.send_file(
                                    relay_dest_peer,
                                    file_path,
                                    caption=cleaned or None,
                                    parse_mode=None,
                                    formatting_entities=entities,
                                    supports_streaming=bool(getattr(message, "video", None)),
                                    voice_note=bool(getattr(message, "voice", None)),
                                    video_note=bool(getattr(message, "video_note", None)),
                                    progress_callback=cb,
                                ),
                                ul,
                                label,
                            )

                    ul["status"] = ""
                    if status == "completed":
                        sent_msg = extract_sent_message(send_result)
                        if sent_msg is None:
                            sent_msg = await find_recent_destination_match(
                                relay_client, relay_dest_peer, message,
                                limit=min(50, AUDIT_LOOKBACK_DEST),
                                minimum_timestamp=up_started - 5,
                            )
                        if sent_msg is None:
                            _upsert_transfer_record(
                                source_id, dest_id, message.id, "uncertain",
                                "Targeted relay upload returned but destination verification failed.",
                                method="relay", account_phone=getattr(relay_client, "_oai_account_phone", None),
                                source_fingerprint=message_fingerprint(message),
                            )
                            raise RuntimeError(f"Targeted relay destination verification failed for Msg {message.id}")
                        _upsert_transfer_record(
                            source_id, dest_id, message.id, "completed", detail,
                            dest_msg_id=int(sent_msg.id), method="relay",
                            account_phone=getattr(relay_client, "_oai_account_phone", None),
                            source_fingerprint=message_fingerprint(message),
                            dest_fingerprint=message_fingerprint(sent_msg), verified=True,
                        )
                    else:
                        db.mark_single(source_id, dest_id, message.id, status, detail)
                    processed_set.add(message.id)
                    log_diag(logging.INFO, "targeted_relay_upload_destination_verified_complete",
                             message_id=message.id, source_id=source_id, destination_id=dest_id,
                             destination_message_id=getattr(sent_msg, "id", None) if status == "completed" else None,
                             file_size_bytes=ul.get("bytes_total"), status=status,
                             elapsed_seconds=round(time.monotonic() - message_upload_started, 3),
                             verified=status == "completed", uploader=relay_client)
                    if status == "completed":
                        live.bump("relayed")
                    else:
                        live.bump("skipped")
                    live.event(f"relayed Msg {message.id}")
                    sync_database_to_drive()
                    took = time.monotonic() - up_started
                    print(f"✔ Targeted relay Msg {message.id} completed in {fmt_duration(took)}")
                    return True

                except FLOOD_ERRORS as exc:
                    await wait_out_flood(exc, ul, "Targeted upload")
                except FileNotFoundError as exc:
                    record_skip(message.id, "skipped_no_file", str(exc))
                    return False
                except (ConnectionError, OSError, asyncio.TimeoutError, RPCError) as exc:
                    ul["status"] = ""
                    if isinstance(exc, RPCError) and getattr(exc, "seconds", 0):
                        await wait_out_flood(exc, ul, "Targeted upload")
                        continue
                    if is_fatal_error(exc):
                        raise RuntimeError(
                            f"Targeted upload of Msg {message.id} impossible: "
                            f"{type(exc).__name__}: {exc}"
                        ) from exc
                    attempt += 1
                    live.bump("retries")
                    if attempt >= MAX_TRANSIENT_RETRIES:
                        db.mark_single(
                            source_id,
                            dest_id,
                            message.id,
                            "uncertain",
                            "Targeted relay upload outcome is uncertain; manual review required.",
                        )
                        sync_database_to_drive(force=True)
                        raise RuntimeError(
                            f"Targeted upload of Msg {message.id} failed after "
                            f"{attempt} attempts."
                        ) from exc
                    delay = backoff_delay(attempt)
                    print(
                        f"⚠️ Targeted upload of Msg {message.id} failed "
                        f"({type(exc).__name__}). Retry {attempt}/{MAX_TRANSIENT_RETRIES} "
                        f"in {int(delay)}s."
                    )
                    await asyncio.sleep(delay)

        async def prefetch_next_protected(after_id: int, current_file_size: int):
            """Download at most one *future* protected media item while the current item uploads.

            It does not upload anything, mark history, add to processed_set, or advance a cursor.
            The normal scanner remains responsible for output ordering. The lookahead is opt-in
            because standalone exact-ID calls must remain truly exact by default.
            """
            if not prefetch_next:
                return
            if int(current_file_size or 0) < RELAY_PREFETCH_MIN_BYTES:
                log_diag(logging.DEBUG, "relay_prefetch_skipped_current_file_too_small",
                         current_upload_message_id=after_id, current_file_size_bytes=current_file_size,
                         minimum_bytes=RELAY_PREFETCH_MIN_BYTES,
                         decision="avoid_lookahead_overhead_for_short_upload")
                return

            pair = (int(source_id), int(dest_id))
            # Remove stale cache entries before checking whether this pair already has one.
            for stale_key, stale_entry in list(PREFETCHED_RELAY_CACHE.items()):
                if stale_key[:2] == pair and (
                    not stale_entry.get("path") or not os.path.exists(stale_entry["path"])
                ):
                    PREFETCHED_RELAY_CACHE.pop(stale_key, None)
            if any(k[:2] == pair for k in PREFETCHED_RELAY_CACHE):
                log_diag(logging.DEBUG, "relay_prefetch_skipped_cache_already_occupied",
                         current_message_id=after_id, source_id=source_id, destination_id=dest_id,
                         cache_message_ids=[k[2] for k in PREFETCHED_RELAY_CACHE if k[:2] == pair])
                return

            probe_ids = list(range(int(after_id) + 1,
                                   int(after_id) + 1 + RELAY_PREFETCH_LOOKAHEAD_IDS))
            if not probe_ids:
                return

            probe_started = time.monotonic()
            log_diag(logging.INFO, "relay_prefetch_scan_start",
                     current_upload_message_id=after_id, source_id=source_id,
                     destination_id=dest_id, probe_ids=[probe_ids[0], probe_ids[-1]],
                     requested_id_count=len(probe_ids), downloader=primary_client,
                     concurrent_operation="current_message_upload_on_relay_account")
            try:
                await ensure_connection(primary_client)
                raw = await asyncio.wait_for(
                    primary_client.get_messages(source_peer, ids=probe_ids),
                    timeout=REQUEST_TIMEOUT,
                )
            except Exception as exc:
                log_diag(logging.WARNING, "relay_prefetch_metadata_failed",
                         current_upload_message_id=after_id, source_id=source_id,
                         destination_id=dest_id, request_hint=_diag_request_hint(exc),
                         exception_type=type(exc).__name__, exception_message=str(exc),
                         elapsed_seconds=round(time.monotonic() - probe_started, 3),
                         decision="skip_prefetch_current_transfer_unaffected", downloader=primary_client)
                return

            if not isinstance(raw, (list, tuple)):
                raw = [raw]
            candidates = sorted(
                {int(m.id): m for m in raw
                 if m is not None and getattr(m, "id", None) is not None
                 and int(m.id) > int(after_id)}.values(),
                key=lambda m: int(m.id),
            )
            log_diag(logging.DEBUG, "relay_prefetch_scan_complete",
                     current_upload_message_id=after_id, source_id=source_id,
                     destination_id=dest_id, candidates_returned=len(candidates),
                     elapsed_seconds=round(time.monotonic() - probe_started, 3),
                     downloader=primary_client)

            for candidate in candidates:
                mid = int(candidate.id)
                cache_key = (int(source_id), int(dest_id), mid)
                if mid in processed_set or cache_key in PREFETCHED_RELAY_CACHE:
                    continue
                if getattr(candidate, "action", None) is not None:
                    continue
                if not bool(getattr(candidate, "noforwards", False)):
                    continue
                if getattr(candidate, "grouped_id", None) is not None:
                    log_diag(logging.DEBUG, "relay_prefetch_album_member_skipped",
                             current_upload_message_id=after_id, candidate_message_id=mid,
                             grouped_id=getattr(candidate, "grouped_id", None),
                             decision="avoid_prefetching_grouped_media")
                    continue

                is_preview = isinstance(getattr(candidate, "media", None), tl_types.MessageMediaWebPage)
                file_obj = None if is_preview else getattr(candidate, "file", None)
                if file_obj is None:
                    continue
                size = int(getattr(file_obj, "size", 0) or 0)
                if size < RELAY_PREFETCH_MIN_BYTES or size > MAX_UPLOAD_BYTES:
                    log_diag(logging.DEBUG, "relay_prefetch_candidate_skipped_size",
                             current_upload_message_id=after_id, candidate_message_id=mid,
                             file_size_bytes=size, min_bytes=RELAY_PREFETCH_MIN_BYTES,
                             max_bytes=MAX_UPLOAD_BYTES)
                    continue

                # Keep at least the configured free-space reserve after storing the next file.
                try:
                    free_bytes = shutil.disk_usage(TEMP_FOLDER).free
                except OSError:
                    free_bytes = 0
                reserve_bytes = int(MIN_FREE_DISK_GB * (1024 ** 3))
                if free_bytes < size + reserve_bytes:
                    log_diag(logging.WARNING, "relay_prefetch_skipped_disk_reserve",
                             current_upload_message_id=after_id, candidate_message_id=mid,
                             expected_file_bytes=size, free_bytes=free_bytes,
                             required_reserve_bytes=reserve_bytes,
                             decision="skip_prefetch_keep_main_relay_sequential")
                    return

                workdir = TEMP_FOLDER / f"{source_id}_{mid}"
                active_dir = str(workdir.resolve())
                PREFETCH_RELAY_ACTIVE_DIRS.add(active_dir)
                # The current message is already downloaded, so reuse the download
                # display tracker for this one-file lookahead while Account 2 uploads.
                tracker = dl
                sample_now = time.monotonic()
                tracker.update({
                    "last": sample_now,
                    "byte_progress": sample_now,
                    "flood_wait_until": 0.0,
                    "status": "",
                    "_client": primary_client,
                    "message_id": mid,
                    "file_name": getattr(candidate.file, "name", None) or f"message_{mid}",
                    "bytes_total": size,
                    "bytes_done": 0,
                    "speed_mib_s": 0.0,
                    "_speed_sample_time": sample_now,
                    "_speed_sample_bytes": 0,
                    "request_hint": "GetFileRequest via iter_download",
                    "message_started": sample_now,
                })
                label = f"↓ Prefetch Msg {mid}"
                _transfer_progress_update(label, tracker, 0, size, now=sample_now)
                log_diag(logging.INFO, "relay_prefetch_download_start",
                         current_upload_message_id=after_id, message_id=mid,
                         source_id=source_id, destination_id=dest_id,
                         file_name=getattr(file_obj, "name", None), file_size_bytes=size,
                         request_hint="GetFileRequest via iter_download" if candidate.document is not None and size >= CHUNKED_MIN_BYTES else "GetFileRequest via download_media",
                         downloader=primary_client)
                try:
                    await ensure_connection(primary_client)
                    if candidate.document is not None and size >= CHUNKED_MIN_BYTES:
                        path = await run_with_stall_watchdog(
                            lambda: download_resumable(primary_client, candidate, workdir, tracker, label),
                            tracker,
                            label,
                        )
                    else:
                        workdir.mkdir(parents=True, exist_ok=True)
                        cb = make_progress_cb(label, tracker)
                        path = await run_with_stall_watchdog(
                            lambda: primary_client.download_media(
                                candidate, file=str(workdir) + os.sep, progress_callback=cb
                            ),
                            tracker,
                            label,
                        )

                    if not path or not os.path.exists(path):
                        log_diag(logging.WARNING, "relay_prefetch_download_returned_no_file",
                                 current_upload_message_id=after_id, candidate_message_id=mid,
                                 decision="continue_without_prefetch")
                        return

                    actual_size = os.path.getsize(path)
                    if size and actual_size != size:
                        log_diag(logging.WARNING, "relay_prefetch_download_size_mismatch",
                                 current_upload_message_id=after_id, candidate_message_id=mid,
                                 expected_size_bytes=size, actual_size_bytes=actual_size,
                                 path=str(path), decision="do_not_cache_incomplete_file")
                        return

                    PREFETCHED_RELAY_CACHE[cache_key] = {
                        "message": candidate,
                        "path": str(path),
                        "size": actual_size,
                        "created_at": time.time(),
                        "prefetched_during_message_id": int(after_id),
                    }
                    log_diag(logging.INFO, "relay_prefetch_download_cached",
                             current_upload_message_id=after_id, message_id=mid,
                             source_id=source_id, destination_id=dest_id,
                             file_path=str(path), file_size_bytes=actual_size,
                             elapsed_seconds=round(time.monotonic() - tracker["message_started"], 3),
                             decision="wait_for_main_scanner_to_upload_in_source_order",
                             downloader=primary_client)
                    print(f"📥 Prefetched protected Msg {mid} while Msg {after_id} uploads.")
                    return

                except Exception as exc:
                    log_diag(logging.WARNING, "relay_prefetch_download_failed",
                             current_upload_message_id=after_id, candidate_message_id=mid,
                             exception_type=type(exc).__name__, exception_message=str(exc),
                             elapsed_seconds=round(time.monotonic() - tracker["message_started"], 3),
                             decision="do_not_mark_candidate_processed; main scanner retries normally",
                             downloader=primary_client)
                    # A speculative download failure must never poison the current transfer state.
                    return
                finally:
                    PREFETCH_RELAY_ACTIVE_DIRS.discard(active_dir)
                    tracker["status"] = ""

            log_diag(logging.DEBUG, "relay_prefetch_no_candidate_found",
                     current_upload_message_id=after_id, source_id=source_id,
                     destination_id=dest_id, lookahead_ids=len(probe_ids),
                     decision="main_scan_continues_normally")

        async def targeted_status_heartbeat():
            try:
                while True:
                    transfer_text = "  ‖  ".join(text for text in (dl.get("status"), ul.get("status")) if text)
                    if lane:
                        LANE_TRANSFER[lane] = f"[{lane}] {transfer_text}" if transfer_text else f"[{lane}] exact protected relay active"
                        live.transfer = "  ‖  ".join(value for value in LANE_TRANSFER.values() if value)
                    else:
                        live.transfer = transfer_text
                    live.last_progress = max(live.last_progress, float(dl.get("last", 0.0) or 0.0), float(ul.get("last", 0.0) or 0.0))
                    await asyncio.sleep(STATUS_INTERVAL)
            except asyncio.CancelledError:
                raise

        targeted_status_task = asyncio.create_task(targeted_status_heartbeat())
        try:
            # One exact-ID lookup. No iter_messages(), no cursor walk, no source scan.
            cached_entries = {
                mid: PREFETCHED_RELAY_CACHE.get((int(source_id), int(dest_id), int(mid)))
                for mid in exact_ids
            }
            cached_ids = [
                mid for mid, entry in cached_entries.items()
                if entry and entry.get("message") is not None
                and entry.get("path") and os.path.exists(entry["path"])
            ]
            ids_to_lookup = [mid for mid in exact_ids if mid not in cached_ids]
            messages_by_id = {}

            if ids_to_lookup:
                await ensure_connection(primary_client)
                live.set_action(
                    f"🎯 exact lookup: {', '.join(map(str, ids_to_lookup))}",
                    show=False,
                )
                _lookup_started = time.monotonic()
                log_diag(logging.INFO, "targeted_exact_lookup_start", message_ids=ids_to_lookup,
                         prefetched_message_ids=cached_ids, source_id=source_id, destination_id=dest_id,
                         request_hint="messages.GetMessagesRequest", timeout_seconds=REQUEST_TIMEOUT,
                         client=primary_client)
                try:
                    lookup = await asyncio.wait_for(
                        primary_client.get_messages(source_peer, ids=ids_to_lookup),
                        timeout=REQUEST_TIMEOUT,
                    )
                except Exception as _lookup_error:
                    log_diag(logging.ERROR, "targeted_exact_lookup_exception", message_ids=ids_to_lookup,
                             source_id=source_id, destination_id=dest_id,
                             request_hint="messages.GetMessagesRequest",
                             exception_type=type(_lookup_error).__name__,
                             exception_message=str(_lookup_error),
                             elapsed_seconds=round(time.monotonic() - _lookup_started, 3),
                             client=primary_client)
                    raise
                log_diag(logging.INFO, "targeted_exact_lookup_complete", message_ids=ids_to_lookup,
                         source_id=source_id, destination_id=dest_id,
                         request_hint="messages.GetMessagesRequest",
                         elapsed_seconds=round(time.monotonic() - _lookup_started, 3),
                         raw_result_count=len(lookup) if isinstance(lookup, (list, tuple)) else (1 if lookup else 0),
                         client=primary_client)
                if not isinstance(lookup, (list, tuple)):
                    lookup = [lookup]
                messages_by_id.update({int(m.id): m for m in lookup
                                       if m is not None and getattr(m, "id", None) is not None})

            for mid in cached_ids:
                messages_by_id[int(mid)] = cached_entries[mid]["message"]
                log_diag(logging.INFO, "targeted_exact_lookup_satisfied_from_prefetch_cache",
                         message_id=mid, source_id=source_id, destination_id=dest_id,
                         cache_age_seconds=round(time.time() - float(cached_entries[mid].get("created_at", time.time())), 3),
                         file_path=cached_entries[mid]["path"], downloader=primary_client)

            for mid in exact_ids:
                live.scan(mid)
                if mid in processed_set:
                    live.bump("already_done")
                    print(f"⏭️ Targeted relay Msg {mid}: already completed; nothing to do.")
                    continue

                message = messages_by_id.get(mid)
                if message is None:
                    record_skip(mid, "skipped_deleted", "Deleted or unavailable in source")
                    continue

                if message.action is not None:
                    record_skip(mid, "skipped_service", "Telegram service action")
                    continue

                live.set_action(f"🎯 exact Msg {mid} · preparing transfer", show=False)

                is_preview = isinstance(message.media, tl_types.MessageMediaWebPage)
                file_obj = None if is_preview else message.file

                if file_obj is None:
                    if (message.raw_text or "").strip():
                        print(f"📝 Targeted relay Msg {mid}: text-only message")
                        await direct_upload_message(message, None)
                    else:
                        record_skip(mid, "skipped_no_file", "No text or downloadable media")
                    continue

                file_size = int(getattr(file_obj, "size", 0) or 0)
                if file_size > MAX_UPLOAD_BYTES:
                    record_skip(mid, "skipped_too_large", f"Size: {file_size} bytes")
                    continue

                cache_key = (int(source_id), int(dest_id), int(mid))
                cached_entry = PREFETCHED_RELAY_CACHE.pop(cache_key, None)
                dl_started = time.monotonic()
                if (cached_entry and cached_entry.get("path")
                        and os.path.exists(cached_entry["path"])):
                    file_path = Path(cached_entry["path"])
                    log_diag(logging.INFO, "relay_prefetched_file_reused_for_upload",
                             message_id=mid, source_id=source_id, destination_id=dest_id,
                             file_path=str(file_path), file_size_bytes=os.path.getsize(file_path),
                             prefetched_during_message_id=cached_entry.get("prefetched_during_message_id"),
                             decision="upload_now_in_source_order", downloader=primary_client)
                    print(f"📦 Reusing prefetched file for Msg {mid} ({os.path.getsize(file_path) / 1048576:.1f} MB).")
                else:
                    print(f"⬇️ Targeted relay Msg {mid}: downloading exact message ({file_size / 1048576:.1f} MB)")
                    live.set_action(f"🎯 exact Msg {mid} · downloading", show=False)
                    file_path = await fetch_media(message)
                if not file_path:
                    if state.get("failed"):
                        raise RuntimeError(state["failed"])
                    record_skip(mid, "skipped_no_file", "Telethon returned no downloadable file")
                    continue

                prefetch_task = None
                try:
                    # The current file is already downloaded. Now start downloading the next
                    # known-protected media on Account 1 while Account 2 uploads this file.
                    if prefetch_next:
                        prefetch_task = asyncio.create_task(prefetch_next_protected(mid, os.path.getsize(file_path)))
                    print(f"⬆️ Targeted relay Msg {mid}: uploading to destination")
                    live.set_action(f"🎯 exact Msg {mid} · uploading", show=False)
                    await direct_upload_message(message, str(file_path))
                    if prefetch_task is not None:
                        await prefetch_task
                    print(
                        f"✅ Targeted relay Msg {mid} finished in "
                        f"{fmt_duration(time.monotonic() - dl_started)}"
                    )
                except BaseException:
                    if prefetch_task is not None and not prefetch_task.done():
                        prefetch_task.cancel()
                        await asyncio.gather(prefetch_task, return_exceptions=True)
                    raise
                finally:
                    with contextlib.suppress(OSError):
                        os.remove(file_path)
                    with contextlib.suppress(OSError):
                        os.rmdir(os.path.dirname(file_path))

            return state["flood"]

        finally:
            targeted_status_task.cancel()
            await asyncio.gather(targeted_status_task, return_exceptions=True)
            if lane:
                LANE_TRANSFER.pop(lane, None)
                live.transfer = "  ‖  ".join(value for value in LANE_TRANSFER.values() if value)
            else:
                live.transfer = ""
            with contextlib.suppress(Exception):
                cleanup_temp_files()
            sync_database_to_drive(force=True)
            live.extra = ""

    producer = asyncio.create_task(download_worker())
    consumer = asyncio.create_task(upload_worker())

    try:
        while not producer.done() or not consumer.done():
            if not continuous:
                remaining = int(wake_time - time.time())
                if remaining <= 0:
                    stop_signal.set()
                    live.extra = "cooldown over — finishing in-flight file"
                else:
                    live.extra = f"bridge ends in {fmt_duration(remaining)}"
            elif not lane:
                live.extra = ""

            if dl["status"]:
                d_state = "downloading"
            elif only_ids is not None:
                d_state = "exact message fetched" if producer.done() else "fetching exact message"
            elif queue.full():
                d_state = "waiting for uploader"
            else:
                d_state = "reading source"
            if ul["status"]:
                u_state = "uploading"
            elif queue.empty():
                u_state = "idle"
            else:
                u_state = "preparing upload"
            if not lane:
                if only_ids is not None:
                    live.set_action(f"🎯 exact ID → ↓ {d_state} · ↑ {u_state}", show=False)
                else:
                    live.set_action(f"↓ {d_state} · ↑ {u_state}", show=False)

            txt = "  ‖  ".join(t for t in (dl["status"], ul["status"]) if t)
            if lane:
                LANE_TRANSFER[lane] = f"[{lane}] {txt}" if txt else f"[{lane}] ↓ {d_state} · ↑ {u_state}"
                live.transfer = "  ‖  ".join(v for v in LANE_TRANSFER.values() if v)
            else:
                live.transfer = txt
            live.last_progress = max(live.last_progress, dl["last"], ul["last"])
            await asyncio.sleep(1)

        await producer
        await consumer

    except (asyncio.CancelledError, KeyboardInterrupt):
        stop_signal.set()
        abort_upload.set()
        producer.cancel()
        consumer.cancel()
        await asyncio.gather(producer, consumer, return_exceptions=True)
        raise
    finally:
        if lane:
            LANE_TRANSFER.pop(lane, None)
            live.transfer = "  ‖  ".join(v for v in LANE_TRANSFER.values() if v)
        else:
            live.transfer = ""
        live.extra = ""
        live.phase = prev_phase
        live.set_action("cleaning up temporary relay files", show=False)
        if cleanup:
            cleanup_temp_files()
        sync_database_to_drive(force=True)

    if only_ids is None:
        print("\n[Relay Cycle Concluded]")
    if state["failed"]:
        raise RuntimeError(state["failed"])
    return state["flood"]


# ================================================================
# SMART ENTITY & PERMISSION DISCOVERY
# ================================================================
class ChannelResolutionError(RuntimeError):
    pass


def analyze_channel_id(channel_id: int) -> dict:
    try:
        marked = int(channel_id)
        raw_id, peer_type = tl_utils.resolve_id(marked)
    except Exception as exc:
        raise ChannelResolutionError(f"Invalid channel ID {channel_id}: {exc}") from exc
    return {"marked_id": marked, "raw_id": int(raw_id), "peer_type": peer_type}


def marked_channel_id(entity) -> int | None:
    try:
        peer_id = int(tl_utils.get_peer_id(entity, add_mark=True))
        return peer_id if peer_id < -1000000000000 else None
    except Exception:
        return None


async def resolve_channel_for_account(client, account: dict, channel: dict, role: str):
    marked_id = int(channel["channel_id"])
    info = analyze_channel_id(marked_id)
    raw_id = info["raw_id"]
    phone = account["phone"]

    # 1. Stored Access Hash
    cached = db.get_channel_access(phone, marked_id, channel["channel_type"])
    if cached and cached.get("access_hash") is not None:
        try:
            peer = tl_types.InputPeerChannel(channel_id=raw_id, access_hash=int(cached["access_hash"]))
            await client.get_entity(peer)
            return peer
        except Exception:
            pass

    # 2. In-Memory Session Cache
    try:
        peer = await client.get_input_entity(marked_id)
        if isinstance(peer, tl_types.InputPeerChannel):
            db.save_channel_access(phone, marked_id, channel["channel_type"], int(peer.access_hash), title=channel.get("title", ""))
            return peer
    except Exception:
        pass

    # 3. Full Dialog Sweep
    async for d in client.iter_dialogs(limit=None):
        if d.is_channel and marked_channel_id(d.entity) == marked_id:
            input_peer = getattr(d, "input_entity", None) or await client.get_input_entity(d.entity)
            if isinstance(input_peer, tl_types.InputPeerChannel):
                db.save_channel_access(phone, marked_id, channel["channel_type"], int(input_peer.access_hash), title=d.name)
                return input_peer

    raise ChannelResolutionError(f"{role}: Account {account.get('first_name')} cannot resolve {marked_id}. Ensure account is inside the channel.")


def rights_from_entity(entity) -> dict:
    """Return a detailed, JSON-safe snapshot of this account's channel rights."""
    is_owner = bool(getattr(entity, "creator", False))
    admin = getattr(entity, "admin_rights", None)
    banned = getattr(entity, "banned_rights", None)
    default_banned = getattr(entity, "default_banned_rights", None)
    broadcast = bool(getattr(entity, "broadcast", False))
    left = bool(getattr(entity, "left", False))

    if is_owner:
        can_post = True
    elif admin:
        can_post = bool(getattr(admin, "post_messages", False)) if broadcast else True
    elif broadcast:
        can_post = False
    else:
        can_post = (
            not left
            and not getattr(banned, "send_messages", False)
            and not getattr(default_banned, "send_messages", False)
        )

    admin_detail = {}
    if admin:
        for name in dir(admin):
            if name.startswith("_"):
                continue
            with contextlib.suppress(Exception):
                value = getattr(admin, name)
                if isinstance(value, bool):
                    admin_detail[name] = value

    banned_detail = {}
    if banned:
        for name in dir(banned):
            if name.startswith("_"):
                continue
            with contextlib.suppress(Exception):
                value = getattr(banned, name)
                if isinstance(value, bool):
                    banned_detail[name] = value

    return {
        "can_read": bool((not left) or bool(getattr(entity, "username", None))),
        "can_post": bool(can_post),
        "is_admin": bool(admin) or is_owner,
        "is_owner": is_owner,
        "restricted": bool(getattr(entity, "noforwards", False)),
        "broadcast": broadcast,
        "left": left,
        "admin_rights": admin_detail,
        "banned_rights": banned_detail,
        "title": getattr(entity, "title", None),
        "username": getattr(entity, "username", None),
        "entity_type": type(entity).__name__,
    }



async def inspect_account_rights(client, peer) -> dict:
    try:
        return rights_from_entity(await client.get_entity(peer))
    except Exception:
        return {"can_read": False, "can_post": False, "is_admin": False, "is_owner": False, "restricted": False}

# ================================================================
# SMART ZERO-PROMPT JOB INITIATOR
# ================================================================
def acc_name(acc) -> str:
    return (acc.get("first_name") or acc.get("phone")) if acc else "—"


def describe_rights(r) -> str:
    if not r:
        return "no access"
    tag = ("👑 owner" if r.get("is_owner") else "🛡️ admin" if r.get("is_admin")
           else "✍️ can post" if r.get("can_post") else "👁️ read-only" if r.get("can_read") else "no access")
    details = r.get("admin_rights") or {}
    enabled = [k for k, v in details.items() if v]
    extra = f" [{','.join(enabled[:6])}{'…' if len(enabled) > 6 else ''}]" if enabled else ""
    return tag + extra + (" 🔒protected" if r.get("restricted") else "")



def access_index() -> dict:
    """(channel_id, channel_type) -> list of per-account permission rows."""
    names = {a["phone"]: acc_name(a) for a in db.list_accounts()}
    idx: dict = {}
    for r in db.list_channel_access():
        idx.setdefault((r["channel_id"], r["channel_type"]), []).append(
            {**r, "who": names.get(r["account_phone"], r["account_phone"])}
        )
    return idx


def access_badges(chan: dict, ctype: str, idx: dict) -> str:
    parts = []
    for r in idx.get((chan["channel_id"], ctype), []):
        tag = ("👑 owner" if r["is_owner"] else "🛡️ admin" if r["is_admin"]
               else "✍️ post" if r["can_post"] else "👁️ read")
        parts.append(f"{r['who']}: {tag}")
    return " | ".join(parts)


def cursor_activity(dest_id: int) -> dict:
    """source_id -> last update time, for jobs that already have saved progress."""
    with db.connect() as conn:
        return {r[0]: r[1] for r in conn.execute(
            "SELECT source_id, updated_at FROM cursors WHERE dest_id=?", (int(dest_id),))}


def pick_channel(kind: str, channels: list[dict], rules: list, idx: dict, ctype: str):
    """Zero-prompt when unambiguous. `rules` = [(reason, predicate)], first rule leaving exactly one wins."""
    if len(channels) == 1:
        c = channels[0]
        print(f"🤖 [Auto-Selected] {kind}: {c['title']} ({c['channel_id']}) — only one registered")
        return c
    for reason, pred in rules:
        matches = [c for c in channels if pred(c)]
        if len(matches) == 1:
            c = matches[0]
            print(f"🤖 [Auto-Selected] {kind}: {c['title']} ({c['channel_id']}) — {reason}")
            return c
    print(f"\nSelect {kind}:")
    for i, c in enumerate(channels, 1):
        b = access_badges(c, ctype, idx)
        print(f"  {i}. {c['title']} ({c['channel_id']})" + (f"   [{b}]" if b else ""))
    n = safe_int_input(f"{kind} #: ", 1, len(channels))
    return None if n is None else channels[n - 1]



# ================================================================
# TRANSFER AUDIT / FINGERPRINT / SAFE-PROGRESS LAYER
# ================================================================
def _normalize_for_fingerprint(text: str | None) -> str:
    text = re.sub(r"\s+", " ", (text or "")).strip()
    return text[:4000]


def message_fingerprint(message) -> str:
    """Stable-ish content fingerprint that works for native forwards AND relay uploads."""
    h = hashlib.sha256()
    h.update(_normalize_for_fingerprint(sanitize_caption(getattr(message, "raw_text", ""))).encode("utf-8", "replace"))
    media = getattr(message, "media", None)
    h.update(type(media).__name__.encode())
    file_obj = getattr(message, "file", None)
    if file_obj is not None:
        for value in (
            getattr(file_obj, "size", 0),
            getattr(file_obj, "name", "") or "",
            getattr(file_obj, "mime_type", "") or "",
            getattr(file_obj, "ext", "") or "",
        ):
            h.update(str(value).encode("utf-8", "replace"))
    for obj_name in ("video", "photo", "document"):
        obj = getattr(message, obj_name, None)
        if obj is not None:
            for field in ("w", "h", "duration"):
                value = getattr(obj, field, None)
                if value is not None:
                    h.update(f"{obj_name}:{field}:{value}".encode())
    return h.hexdigest()


def extract_sent_message(result):
    """Best-effort extraction of a Message from Telethon send/forward results."""
    if result is None:
        return None
    if isinstance(result, (list, tuple)):
        for item in result:
            msg = extract_sent_message(item)
            if msg is not None:
                return msg
        return None
    if isinstance(result, tl_types.Message):
        return result
    for attr in ("message",):
        value = getattr(result, attr, None)
        if isinstance(value, tl_types.Message):
            return value
    for upd in getattr(result, "updates", []) or []:
        value = getattr(upd, "message", None)
        if isinstance(value, tl_types.Message):
            return value
    return None


def _upsert_transfer_record(
    source_id: int,
    dest_id: int,
    msg_id: int,
    status: str,
    detail: str = "",
    *,
    dest_msg_id: int | None = None,
    method: str | None = None,
    account_phone: str | None = None,
    source_fingerprint: str | None = None,
    dest_fingerprint: str | None = None,
    verified: bool = False,
):
    now = time.time()
    log_diag(
        logging.INFO if status in ("uncertain", "skipped_restricted", "skipped_deleted") else logging.DEBUG,
        "transfer_record_write_start",
        source_id=source_id, destination_id=dest_id, message_id=msg_id,
        status=status, detail=detail, destination_message_id=dest_msg_id,
        method=method, account=_diag_mask_phone(account_phone) if account_phone else None,
        verified=verified,
        source_fingerprint_prefix=(source_fingerprint[:12] if source_fingerprint else None),
        destination_fingerprint_prefix=(dest_fingerprint[:12] if dest_fingerprint else None),
    )
    write_started = time.monotonic()
    with db.connect() as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO transfer_history
                (source_id, dest_id, msg_id, status, detail, timestamp,
                 dest_msg_id, method, account_phone, source_fingerprint, dest_fingerprint, verified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                int(source_id), int(dest_id), int(msg_id), status, detail or "", now,
                None if dest_msg_id is None else int(dest_msg_id), method, account_phone,
                source_fingerprint, dest_fingerprint, now if verified else None,
            ),
        )
        conn.execute(
            """
            UPDATE transfer_history SET status=?, detail=?, timestamp=?,
                dest_msg_id=COALESCE(?, dest_msg_id),
                method=COALESCE(?, method),
                account_phone=COALESCE(?, account_phone),
                source_fingerprint=COALESCE(?, source_fingerprint),
                dest_fingerprint=COALESCE(?, dest_fingerprint),
                verified_at=?
            WHERE source_id=? AND dest_id=? AND msg_id=?
            """,
            (
                status, detail or "", now,
                None if dest_msg_id is None else int(dest_msg_id),
                method, account_phone, source_fingerprint, dest_fingerprint,
                now if verified else None,
                int(source_id), int(dest_id), int(msg_id),
            ),
        )
    log_diag(logging.DEBUG, "transfer_record_write_complete", source_id=source_id,
             destination_id=dest_id, message_id=msg_id, status=status,
             elapsed_seconds=round(time.monotonic() - write_started, 4), verified=verified,
             destination_message_id=dest_msg_id)


def _transfer_rows(source_id: int, dest_id: int, limit: int = AUDIT_LOOKBACK_TRANSFERS):
    with db.connect() as conn:
        return [
            dict(r)
            for r in conn.execute(
                """
                SELECT * FROM transfer_history
                WHERE source_id=? AND dest_id=? AND status='completed'
                ORDER BY msg_id DESC LIMIT ?
                """,
                (int(source_id), int(dest_id), int(limit)),
            )
        ]


def _mark_cursor_verified(source_id: int, dest_id: int, msg_id: int):
    with db.connect() as conn:
        conn.execute(
            "UPDATE cursors SET last_verified_id=?, verified_at=?, updated_at=? WHERE source_id=? AND dest_id=?",
            (int(msg_id), time.time(), time.time(), int(source_id), int(dest_id)),
        )



def _get_transfer_row(source_id: int, dest_id: int, msg_id: int):
    with db.connect() as conn:
        row = conn.execute(
            "SELECT * FROM transfer_history WHERE source_id=? AND dest_id=? AND msg_id=? LIMIT 1",
            (int(source_id), int(dest_id), int(msg_id)),
        ).fetchone()
        return dict(row) if row else None


def _needs_recovery_check(source_id: int, dest_id: int, msg_id: int) -> bool:
    row = _get_transfer_row(source_id, dest_id, msg_id)
    return bool(row and row.get("status") in {"uncertain", "audit_invalid"})


async def find_recent_destination_match(client, dest_peer, source_message, *, limit: int = AUDIT_LOOKBACK_DEST, minimum_timestamp: float | None = None):
    """Find a unique recent destination message with the same content fingerprint."""
    expected = message_fingerprint(source_message)
    messages = await client.get_messages(dest_peer, limit=limit)
    if not messages:
        return None
    if not isinstance(messages, (list, tuple)):
        messages = [messages]
    matches = []
    for message in messages:
        if message is None:
            continue
        if minimum_timestamp is not None and getattr(message, "date", None) is not None:
            with contextlib.suppress(Exception):
                if message.date.timestamp() < minimum_timestamp:
                    continue
        if message_fingerprint(message) == expected:
            matches.append(message)
    return matches[0] if len(matches) == 1 else None


async def verify_transfer_pair(primary_client, source_peer, dest_client, dest_peer, source_id: int, dest_id: int, row: dict) -> bool:
    """Verify one recorded completed transfer against both source and destination."""
    try:
        source_msg = await primary_client.get_messages(source_peer, ids=int(row["msg_id"]))
        if isinstance(source_msg, (list, tuple)):
            source_msg = source_msg[0] if source_msg else None
        if source_msg is None:
            return False
        expected = message_fingerprint(source_msg)
        recorded_source = row.get("source_fingerprint")
        if recorded_source and recorded_source != expected:
            return False
        dest_msg = None
        if row.get("dest_msg_id"):
            dest_msg = await dest_client.get_messages(dest_peer, ids=int(row["dest_msg_id"]))
            if isinstance(dest_msg, (list, tuple)):
                dest_msg = dest_msg[0] if dest_msg else None
        if dest_msg is None:
            dest_msg = await find_recent_destination_match(dest_client, dest_peer, source_msg)
        if dest_msg is None:
            return False
        actual = message_fingerprint(dest_msg)
        if actual != expected:
            return False
        _upsert_transfer_record(
            source_id, dest_id, int(row["msg_id"]), "completed", "verified",
            dest_msg_id=int(dest_msg.id), method=row.get("method") or "unknown",
            account_phone=row.get("account_phone"), source_fingerprint=expected,
            dest_fingerprint=actual, verified=True,
        )
        return True
    except Exception as exc:
        logger.warning("Transfer audit failed for msg %s: %s", row.get("msg_id"), exc)
        return False


async def reconcile_progress_against_destination(
    primary_client,
    source_peer,
    dest_client,
    dest_peer,
    source_id: int,
    dest_id: int,
):
    """Conservative startup audit. Rewinds only to a verified point; never guesses."""
    done, cursor = db.load_progress(source_id, dest_id)
    log_diag(logging.INFO, "startup_destination_audit_begin", source_id=source_id,
             destination_id=dest_id, db_cursor=cursor, processed_ids=len(done),
             transfer_audit_limit=AUDIT_LOOKBACK_TRANSFERS,
             destination_lookback=AUDIT_LOOKBACK_DEST,
             allow_legacy_cursor=ALLOW_LEGACY_CURSOR_START)
    if cursor <= 0:
        log_diag(logging.INFO, "startup_destination_audit_no_cursor", source_id=source_id, destination_id=dest_id)
        return True, 0

    print(f"\n🔍 Startup progress audit: DB cursor = #{cursor:,}")
    rows = _transfer_rows(source_id, dest_id)
    if rows:
        for row in rows:
            if await verify_transfer_pair(primary_client, source_peer, dest_client, dest_peer, source_id, dest_id, row):
                verified_id = int(row["msg_id"])
                log_diag(logging.INFO, "startup_destination_audit_anchor_verified",
                         source_id=source_id, destination_id=dest_id,
                         db_cursor=cursor, verified_source_message_id=verified_id,
                         destination_message_id=row.get("dest_msg_id"), method=row.get("method"),
                         status=row.get("status"), verified=bool(row.get("verified_at")))
                if verified_id < cursor:
                    print(f"⚠️ DB cursor was ahead of the latest verified destination record. Rewinding to #{verified_id}.")
                    # Messages after the verified anchor become uncertain rather than silently retried.
                    with db.connect() as conn:
                        conn.execute(
                            "UPDATE transfer_history SET status='uncertain', detail='Startup audit: destination verification failed after this anchor', verified_at=NULL WHERE source_id=? AND dest_id=? AND msg_id>? AND status='completed'",
                            (int(source_id), int(dest_id), verified_id),
                        )
                    log_diag(logging.WARNING, "startup_audit_cursor_mismatch_rewind",
                             source_id=source_id, destination_id=dest_id,
                             previous_cursor=cursor, verified_anchor=verified_id,
                             action="mark_later_completed_records_uncertain_and_rewind")
                    db.rewind_cursor(source_id, dest_id, verified_id)
                _mark_cursor_verified(source_id, dest_id, verified_id)
                print(f"✅ Destination audit verified source message #{verified_id}.")
                return True, verified_id

    # Legacy audit: old rows may not have destination message IDs/fingerprints.
    # We inspect a bounded window rather than guessing from a single caption.
    if not ALLOW_LEGACY_CURSOR_START:
        print("❌ No verifiable transfer anchor exists in the database.")
        return False, 0

    source_window = []
    async for msg in primary_client.iter_messages(source_peer, max_id=cursor + 1, limit=min(AUDIT_LOOKBACK_TRANSFERS, cursor), reverse=True):
        if msg is not None and msg.action is None:
            source_window.append(msg)
    if not source_window:
        print("⚠️ Could not read the source window around the cursor.")
        return False, 0

    dest_window = await dest_client.get_messages(dest_peer, limit=AUDIT_LOOKBACK_DEST)
    if not isinstance(dest_window, (list, tuple)):
        dest_window = [dest_window]

    matches = []
    dest_fp = {}
    for dmsg in dest_window:
        if dmsg is not None:
            dest_fp.setdefault(message_fingerprint(dmsg), []).append(dmsg)

    for smsg in source_window:
        found = dest_fp.get(message_fingerprint(smsg), [])
        if len(found) == 1:
            matches.append((int(smsg.id), found[0]))

    if not matches:
        log_diag(logging.ERROR, "startup_destination_audit_failed_no_unique_anchor",
                 source_id=source_id, destination_id=dest_id, db_cursor=cursor,
                 source_window_count=len(source_window), destination_window_count=len(dest_window),
                 decision="do_not_advance_cursor")
        print("❌ Startup audit could not prove that the database cursor matches the destination.")
        print("   The script will NOT guess and will not advance the cursor.")
        print("   Resolve the transfer history before starting a destructive resume.")
        return False, 0

    matches.sort(key=lambda x: x[0])
    verified_id, dest_msg = matches[-1]
    log_diag(logging.INFO, "startup_legacy_audit_anchor_found", source_id=source_id,
             destination_id=dest_id, previous_cursor=cursor,
             verified_source_message_id=verified_id, destination_message_id=dest_msg.id,
             match_method="unique_message_fingerprint", matches=len(matches))
    print(f"✅ Legacy destination audit found a unique matching anchor at source #{verified_id:,} → destination #{dest_msg.id:,}.")
    with db.connect() as conn:
        conn.execute(
            "UPDATE cursors SET last_verified_id=?, verified_at=?, updated_at=? WHERE source_id=? AND dest_id=?",
            (verified_id, time.time(), time.time(), int(source_id), int(dest_id)),
        )
        conn.execute(
            "UPDATE transfer_history SET dest_msg_id=?, method=COALESCE(method,'legacy-audit'), source_fingerprint=?, dest_fingerprint=?, verified_at=? WHERE source_id=? AND dest_id=? AND msg_id=?",
            (int(dest_msg.id), message_fingerprint(next(m for m in source_window if int(m.id) == verified_id)), message_fingerprint(dest_msg), time.time(), int(source_id), int(dest_id), verified_id),
        )
    if verified_id < cursor:
        with db.connect() as conn:
            conn.execute(
                "UPDATE transfer_history SET status='uncertain', detail='Startup legacy audit found an earlier verified anchor', verified_at=NULL WHERE source_id=? AND dest_id=? AND msg_id>? AND status='completed'",
                (int(source_id), int(dest_id), verified_id),
            )
        db.rewind_cursor(source_id, dest_id, verified_id)
        print(f"↩️ Cursor conservatively rewound from #{cursor:,} to #{verified_id:,}.")
    return True, verified_id


async def refresh_all_channel_permissions() -> None:
    """Live-verify every saved account against every saved channel and refresh DB state."""
    accounts = db.list_accounts()
    channels = db.list_channels()
    if not accounts or not channels:
        print("❌ Need at least one account and one saved channel.")
        return

    print("\n" + "=" * 70)
    print("🔄 FULL ACCOUNT × CHANNEL PERMISSION REFRESH")
    print("=" * 70)
    total = len(accounts) * len(channels)
    completed = 0
    started = time.monotonic()

    for acc in accounts:
        client = make_string_client(acc["session_string"], acc["api_id"], acc["api_hash"])
        try:
            log_diag(logging.INFO, "permission_refresh_account_start", account=acc,
                     channel_count=len(channels), total_pairs=total)
            try:
                await asyncio.wait_for(client.connect(), timeout=30)
                authorized = await asyncio.wait_for(client.is_user_authorized(), timeout=15)
            except Exception as exc:
                authorized = False
                print(f"⚠️ {acc_name(acc)}: account unavailable ({type(exc).__name__}).")

            if not authorized:
                for chan in channels:
                    log_diag(logging.WARNING, "permission_refresh_account_unavailable",
                             account=acc, exception_type="unauthorized_or_connect_failed",
                             channels_marked="unreachable", channel_count=len(channels))
                    db.save_channel_access(
                        acc["phone"], chan["channel_id"], chan["channel_type"], 0,
                        title=chan.get("title", ""), username=chan.get("username"),
                        can_read=0, can_post=0, is_admin=0, is_owner=0,
                        access_state="unreachable", permission_detail={}, verify_error="Account session unavailable",
                    )
                    completed += 1
                continue

            for chan in channels:
                completed += 1
                log_diag(logging.DEBUG, "permission_refresh_pair_start", account=acc,
                         channel=chan, completed_pairs=completed, total_pairs=total)
                try:
                    peer = await resolve_channel_for_account(client, acc, chan, "Permission Refresh")
                    rights = await inspect_account_rights(client, peer)
                    log_diag(logging.INFO, "permission_refresh_pair_verified",
                             account=acc, channel=chan, rights=rights,
                             access_hash_present=bool(getattr(peer, "access_hash", None)),
                             access_state="verified", completed_pairs=completed, total_pairs=total)
                    db.save_channel_access(
                        acc["phone"], chan["channel_id"], chan["channel_type"], int(peer.access_hash),
                        title=chan.get("title", ""), username=chan.get("username"),
                        can_read=int(rights["can_read"]), can_post=int(rights["can_post"]),
                        is_admin=int(rights["is_admin"]), is_owner=int(rights["is_owner"]),
                        access_state="verified", permission_detail=rights,
                    )
                    print(
                        f"✅ [{completed}/{total}] {acc_name(acc)} × {chan['title']} → "
                        f"{describe_rights(rights)}"
                    )
                except ChannelResolutionError as exc:
                    log_diag(logging.WARNING, "permission_refresh_pair_no_access",
                             account=acc, channel=chan, exception_type=type(exc).__name__,
                             exception_message=str(exc), access_state="no_access",
                             completed_pairs=completed, total_pairs=total)
                    db.save_channel_access(
                        acc["phone"], chan["channel_id"], chan["channel_type"], 0,
                        title=chan.get("title", ""), username=chan.get("username"),
                        can_read=0, can_post=0, is_admin=0, is_owner=0,
                        access_state="no_access", permission_detail={}, verify_error=str(exc),
                    )
                    print(f"🚫 [{completed}/{total}] {acc_name(acc)} × {chan['title']} → no access")
                except Exception as exc:
                    log_diag(logging.ERROR, "permission_refresh_pair_failed",
                             account=acc, channel=chan, exception_type=type(exc).__name__,
                             exception_message=str(exc), access_state="unreachable",
                             completed_pairs=completed, total_pairs=total)
                    logger.exception("Permission refresh failed for account/channel pair")
                    db.save_channel_access(
                        acc["phone"], chan["channel_id"], chan["channel_type"], 0,
                        title=chan.get("title", ""), username=chan.get("username"),
                        can_read=0, can_post=0, is_admin=0, is_owner=0,
                        access_state="unreachable", permission_detail={}, verify_error=str(exc)[:500],
                    )
                    print(f"⚠️ [{completed}/{total}] {acc_name(acc)} × {chan['title']} → {type(exc).__name__}")
        finally:
            with contextlib.suppress(Exception):
                await client.disconnect()

    sync_database_to_drive(force=True)
    print(f"\n✅ Permission refresh finished in {time.monotonic() - started:.1f}s.")


def change_channel_type(channel_id: int, old_type: str, new_type: str):
    if old_type == new_type:
        return
    if old_type not in ("source", "destination") or new_type not in ("source", "destination"):
        raise ValueError("Invalid channel type")
    channel_id = int(channel_id)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT * FROM channels WHERE channel_id=? AND channel_type=? AND active=1",
            (channel_id, old_type),
        ).fetchone()
        if not row:
            raise ValueError("Active channel not found")
        existing = conn.execute(
            "SELECT 1 FROM channels WHERE channel_id=? AND channel_type=? AND active=1",
            (channel_id, new_type),
        ).fetchone()
        if existing:
            raise ValueError("The channel is already registered with the target status")
        now = time.time()
        conn.execute(
            "INSERT INTO channels (channel_id,title,channel_type,username,active,last_verified_at,created_at,updated_at) VALUES (?,?,?,?,1,?,?,?)",
            (channel_id, row["title"], new_type, row["username"], row["active"], row["last_verified_at"], row["created_at"] or now, now),
        )
        access_rows = conn.execute(
            "SELECT * FROM channel_access WHERE channel_id=? AND channel_type=?",
            (channel_id, old_type),
        ).fetchall()
        for ar in access_rows:
            conn.execute(
                "INSERT OR REPLACE INTO channel_access (account_phone,channel_id,channel_type,access_hash,title,username,can_read,can_post,is_admin,is_owner,access_state,permission_detail,verify_error,last_verified_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (ar["account_phone"], channel_id, new_type, ar["access_hash"], ar["title"], ar["username"], ar["can_read"], ar["can_post"], ar["is_admin"], ar["is_owner"], ar["access_state"], ar["permission_detail"], ar["verify_error"], ar["last_verified_at"], now),
            )
        conn.execute("DELETE FROM channel_access WHERE channel_id=? AND channel_type=?", (channel_id, old_type))
        conn.execute("UPDATE channels SET active=0, updated_at=? WHERE channel_id=? AND channel_type=?", (now, channel_id, old_type))


async def change_channel_type_menu():
    channels = db.list_channels()
    if not channels:
        print("❌ No saved channels.")
        return
    print("\n--- Change Channel Status ---")
    for i, ch in enumerate(channels, 1):
        print(f"  {i}. [{ch['channel_type'].upper()}] {ch['title']} | {ch['channel_id']}")
    idx = safe_int_input("Channel #: ", 1, len(channels))
    if idx is None:
        return
    selected = channels[idx - 1]
    new_type = "destination" if selected["channel_type"] == "source" else "source"
    confirm = input(f"Change [{selected['title']}] from {selected['channel_type']} → {new_type}? [y/N]: ").strip().lower()
    if confirm != "y":
        print("↩️ Cancelled.")
        return
    try:
        change_channel_type(selected["channel_id"], selected["channel_type"], new_type)
        sync_database_to_drive(force=True)
        print(f"✅ Channel status changed to {new_type.upper()}.")
    except Exception as exc:
        print(f"❌ Could not change channel status: {exc}")

async def discover_roles(accounts: list[dict], source_chan: dict, dest_chan: dict):
    """
    Decide roles only from verified permissions.
    - If exactly one direct-forward-capable account exists, use it.
    - Otherwise prefer the unique highest-ranked account.
    - If still ambiguous, ask the user; never guess.
    - Relay uploader is automatically selected only when exactly one eligible account remains.
    """
    print("\n🤖 [Smart Role Discovery] Verifying account/channel permissions...")
    probes = []
    for acc in accounts:
        status = ACCOUNT_STATUS.get(acc["phone"], {})
        if status.get("status") == ST_LOGGED_OUT:
            continue
        client = make_string_client(acc["session_string"], acc["api_id"], acc["api_hash"])
        info = {"acc": acc, "src": None, "dst": None}
        try:
            await client.connect()
            if not await client.is_user_authorized():
                continue
            for key, chan, role in (("src", source_chan, "Source"), ("dst", dest_chan, "Destination")):
                try:
                    peer = await resolve_channel_for_account(client, acc, chan, role)
                    rights = await inspect_account_rights(client, peer)
                    db.save_channel_access(
                        acc["phone"], chan["channel_id"], chan["channel_type"], int(peer.access_hash),
                        title=chan.get("title", ""), username=chan.get("username"),
                        can_read=int(rights["can_read"]), can_post=int(rights["can_post"]),
                        is_admin=int(rights["is_admin"]), is_owner=int(rights["is_owner"]),
                        access_state="verified", permission_detail=rights,
                    )
                    info[key] = rights
                except ChannelResolutionError as exc:
                    db.save_channel_access(
                        acc["phone"], chan["channel_id"], chan["channel_type"], 0,
                        title=chan.get("title", ""), username=chan.get("username"),
                        can_read=0, can_post=0, is_admin=0, is_owner=0,
                        access_state="no_access", permission_detail={}, verify_error=str(exc),
                    )
                except Exception as exc:
                    logger.debug("Role probe failed for %s/%s: %s", acc.get("phone"), role, exc)
        except Exception as exc:
            logger.warning("Role probe failed for %s: %s", acc.get("phone"), exc)
        finally:
            with contextlib.suppress(Exception):
                await client.disconnect()
        probes.append(info)

    sync_database_to_drive(force=True)

    readers = [p for p in probes if p["src"] and p["src"].get("can_read")]
    posters = [p for p in probes if p["dst"] and p["dst"].get("can_post")]
    both = [p for p in probes if p["src"] and p["src"].get("can_read") and p["dst"] and p["dst"].get("can_post")]

    def rank(p):
        dst = p["dst"] or {}
        src = p["src"] or {}
        return (
            int(bool(dst.get("is_owner"))),
            int(bool(dst.get("is_admin"))),
            int(bool(src.get("is_owner"))),
        )

    def choose_unique(label, candidates):
        if len(candidates) == 1:
            chosen = candidates[0]["acc"]
            print(f"🤖 [Auto-Selected] {label}: {acc_name(chosen)} — only unambiguous candidate")
            return chosen
        if not candidates:
            return None
        ranked = sorted(candidates, key=rank, reverse=True)
        if len(ranked) >= 2 and rank(ranked[0]) > rank(ranked[1]):
            chosen = ranked[0]["acc"]
            print(f"🤖 [Auto-Selected] {label}: {acc_name(chosen)} — strongest verified permissions")
            return chosen
        print(f"\nSelect {label} (there is no single unambiguous choice):")
        for i, item in enumerate(ranked, 1):
            print(f"  {i}. {acc_name(item['acc'])} | source={describe_rights(item['src'])} | destination={describe_rights(item['dst'])}")
        n = safe_int_input(f"{label} #: ", 1, len(ranked))
        return None if n is None else ranked[n - 1]["acc"]

    forwarder = choose_unique("Direct Forwarder", both)
    downloader = forwarder or choose_unique("Primary Downloader", readers)

    restricted = any(p["src"] and p["src"].get("restricted") for p in probes)
    relay_candidates = [p for p in posters if downloader is None or p["acc"]["phone"] != downloader["phone"]]
    uploader = choose_unique("Relay Uploader", relay_candidates)

    print("\n  Account permissions:")
    for p in probes:
        print(
            f"   • {acc_name(p['acc']):<22} "
            f"source: {describe_rights(p['src']):<24} "
            f"destination: {describe_rights(p['dst'])}"
        )

    # Deliberately disabled by default in the job engine; returned for UI/debugging only.
    two_lane_pair = [p["acc"] for p in sorted(both, key=rank, reverse=True)[:2]]
    return {
        "forwarder": forwarder,
        "downloader": downloader,
        "uploader": uploader,
        "restricted_channel": restricted,
        "two_lane_pair": two_lane_pair,
        "relay_candidates": [p["acc"] for p in relay_candidates],
    }




async def execute_backup_flow():
    accounts = db.list_accounts()
    sources = db.list_channels("source")
    destinations = db.list_channels("destination")

    if not accounts:
        print("❌ Register an account first (Option 2).")
        return
    if not sources or not destinations:
        print("❌ Register at least one source and one destination channel first.")
        return

    # Confirm sessions before assigning live work. The full account×channel refresh is
    # available explicitly from dashboard option 12; doing it for every job would
    # unnecessarily scan large dialog lists and slow down obvious one-job cases.
    await refresh_account_statuses()

    idx = access_index()
    owned = lambda kind: (lambda c: any(r.get("is_owner") for r in idx.get((c["channel_id"], kind), [])))
    postable = lambda kind: (lambda c: any(r.get("can_post") for r in idx.get((c["channel_id"], kind), [])))

    # ------------------------------------------------------------
    # Smart channel choice: auto only when unambiguous.
    # ------------------------------------------------------------
    dest_chan = pick_channel(
        "Destination Channel", destinations,
        [
            ("the only destination you own", owned("destination")),
            ("the only destination an account can post to", postable("destination")),
        ], idx, "destination",
    )
    if dest_chan is None:
        return
    dst_id = int(dest_chan["channel_id"])

    sources = [s for s in sources if int(s["channel_id"]) != dst_id]
    if not sources:
        print("❌ No source channel remains after excluding the destination itself.")
        return

    progress = cursor_activity(dst_id)
    source_chan = pick_channel(
        "Source Channel", sources,
        [
            ("the only source with saved progress for this destination", lambda c: c["channel_id"] in progress),
            ("the only source you own", owned("source")),
        ], idx, "source",
    )
    if source_chan is None:
        return
    src_id = int(source_chan["channel_id"])

    # ------------------------------------------------------------
    # Role discovery
    # ------------------------------------------------------------
    log_diag(logging.INFO, "backup_role_discovery_begin", account_count=len(accounts),
             source_channel=source_chan, destination_channel=dest_chan)
    roles = await discover_roles(accounts, source_chan, dest_chan)
    fwd_acc = roles["forwarder"]
    dl_acc = roles["downloader"]
    ul_acc = roles["uploader"]

    if dl_acc is None:
        print("❌ No verified account can read the source channel.")
        return

    # If source is channel-wide protected OR no single account can direct-forward,
    # whole-channel relay is the only correct plan.
    force_relay = bool(roles["restricted_channel"] or fwd_acc is None)
    relay_possible = bool(dl_acc and ul_acc)
    log_diag(logging.INFO, "backup_role_discovery_result",
             source_channel=source_chan, destination_channel=dest_chan,
             direct_forwarder=fwd_acc, downloader=dl_acc, relay_uploader=ul_acc,
             channel_wide_protection=bool(roles.get("restricted_channel")),
             force_relay=force_relay, relay_possible=relay_possible)
    if force_relay and not relay_possible:
        print("❌ Relay is required but no separate account can post to the destination.")
        return

    # The current build deliberately keeps the ordered single-lane relay path.
    # Two-lane relay is not used because preserving source order is more important than
    # a theoretical throughput gain.
    use_two_lane = False

    print("\n" + "=" * 70)
    print("🚀 SMART BACKUP DISPATCH")
    print("=" * 70)
    print(f" • Accounts registered           : {len(accounts)}")
    print(f" • Source                        : {source_chan['title']}")
    print(f" • Destination                   : {dest_chan['title']}")
    print(f" • Primary / Downloader          : {acc_name(dl_acc)}")
    print(f" • Direct Forwarder              : {acc_name(fwd_acc)}")
    print(f" • Relay Uploader                : {acc_name(ul_acc)}")
    print(f" • Channel-wide protection       : {'YES' if roles['restricted_channel'] else 'NO'}")
    if roles["restricted_channel"]:
        print(" • Initial transfer mode         : WHOLE-CHANNEL RELAY")
    elif fwd_acc:
        print(" • Initial transfer mode         : ADAPTIVE NATIVE FORWARD")
    else:
        print(" • Initial transfer mode         : RELAY (no direct-forward account)")
    print(" • Ordered relay lanes           : 1")
    print("=" * 70)

    # ------------------------------------------------------------
    # Client pool
    # ------------------------------------------------------------
    pool: dict = {}
    peers: dict = {}

    def client_for(acc):
        if acc["phone"] not in pool:
            pool[acc["phone"]] = make_string_client(
                acc["session_string"], acc["api_id"], acc["api_hash"]
            )
            setattr(pool[acc["phone"]], "_oai_account_phone", acc["phone"])
        return pool[acc["phone"]]

    async def ready(acc):
        client = client_for(acc)
        await ensure_connection(client)
        return client

    async def peer_for(acc, chan, role):
        key = (acc["phone"], chan["channel_id"], chan["channel_type"])
        if key not in peers:
            peers[key] = await resolve_channel_for_account(
                await ready(acc), acc, chan, role
            )
        return peers[key]

    class ForwardTuner:
        def __init__(self):
            self.batch_size = int(BATCH_SIZE)
            self.delay_min = float(DELAY_MIN)
            self.delay_max = float(DELAY_MAX)
            self.success_streak = 0
            self.flood_events = 0

        def on_success(self, count: int):
            self.success_streak += count
            if self.success_streak >= FORWARD_GROW_AFTER:
                self.success_streak = 0
                self.batch_size = min(FORWARD_BATCH_MAX, self.batch_size + 5)
                self.delay_min = max(FORWARD_DELAY_FLOOR, self.delay_min * 0.94)
                self.delay_max = max(self.delay_min + 0.2, self.delay_max * 0.94)
                print(
                    f"🧠 Adaptive pacing: batch={self.batch_size}, "
                    f"delay={self.delay_min:.2f}-{self.delay_max:.2f}s"
                )

        def on_flood(self):
            self.flood_events += 1
            self.success_streak = 0
            self.batch_size = max(FORWARD_BATCH_MIN, self.batch_size // 2)
            self.delay_min = min(FORWARD_DELAY_CEILING, self.delay_min * 1.5)
            self.delay_max = min(FORWARD_DELAY_CEILING + 1.0, max(self.delay_min + 0.5, self.delay_max * 1.5))
            print(
                f"🧠 Flood detected: reducing batch to {self.batch_size}, "
                f"delay={self.delay_min:.2f}-{self.delay_max:.2f}s"
            )

        def delay(self):
            return random.uniform(self.delay_min, self.delay_max)

    tuner = ForwardTuner()
    live.start("SMART BACKUP ENGINE")

    try:
        while True:
            processed_set, resume_offset = db.load_progress(src_id, dst_id)
            log_diag(logging.INFO, "backup_resume_state_loaded", source_id=src_id, destination_id=dst_id,
                     resume_cursor=resume_offset, processed_message_count=len(processed_set),
                     uncertain_transfers=db.has_uncertain(src_id, dst_id))
            live.overall_done = lambda: len(processed_set)

            dl_client = await ready(dl_acc)
            s_dl = await peer_for(dl_acc, source_chan, "Primary Source")

            # Destination client used for audit and relay uploads.
            audit_client = dl_client
            d_audit = None
            if fwd_acc and fwd_acc["phone"] != dl_acc["phone"]:
                audit_client = await ready(fwd_acc)
                d_audit = await peer_for(fwd_acc, dest_chan, "Audit Destination")
            elif ul_acc:
                audit_client = await ready(ul_acc)
                d_audit = await peer_for(ul_acc, dest_chan, "Audit Destination")
            else:
                d_audit = await peer_for(dl_acc, dest_chan, "Audit Destination")

            if AUDIT_PROGRESS_ON_START:
                with contextlib.suppress(Exception):
                    await reconcile_progress_against_destination(
                        dl_client,
                        s_dl,
                        audit_client,
                        d_audit,
                        src_id,
                        dst_id,
                    )
                    processed_set, resume_offset = db.load_progress(src_id, dst_id)

            if live.overall_total is None:
                with contextlib.suppress(Exception):
                    total_obj = await dl_client.get_messages(s_dl, limit=0)
                    live.overall_total = getattr(total_obj, "total", None)

            # ----------------------------------------------------
            # WHOLE CHANNEL RELAY
            # ----------------------------------------------------
            if force_relay:
                ul_client = await ready(ul_acc)
                d_ul = await peer_for(ul_acc, dest_chan, "Relay Destination")
                print(
                    f"\n🔒 Whole-channel relay: {acc_name(dl_acc)} ↓ → {acc_name(ul_acc)} ↑"
                )
                relay_wait = await run_relay_pipeline(
                    dl_client, ul_client, s_dl, d_ul,
                    src_id, dst_id, processed_set, resume_offset,
                    0, continuous=True, cleanup=True,
                )
                if db.has_uncertain(src_id, dst_id):
                    print("\n⛔ Relay stopped because an upload became UNCERTAIN.")
                    print("   Resolve it from the dashboard before resuming.")
                    return
                if relay_wait > 0:
                    await countdown(relay_wait + FLOOD_PAD, "Relay FloodWait")
                    continue
                print("\n🎉 Channel backup completed successfully!")
                return

            # ----------------------------------------------------
            # NORMAL ADAPTIVE NATIVE FORWARDING
            # ----------------------------------------------------
            fwd_client = await ready(fwd_acc)
            s_peer = await peer_for(fwd_acc, source_chan, "Forwarder Source")
            d_peer = await peer_for(fwd_acc, dest_chan, "Forwarder Destination")
            ul_client = await ready(ul_acc) if ul_acc else None
            d_ul = await peer_for(ul_acc, dest_chan, "Relay Destination") if ul_acc else None

            print(
                f"\n⚡ Adaptive native forwarding active ({acc_name(fwd_acc)}). "
                f"Resume cursor: #{resume_offset:,}."
            )

            batch: list[int] = []
            last_group = None
            stopped_for_uncertain = False

            async def forward_individual(mid: int):
                nonlocal resume_offset
                src_msg = await fwd_client.get_messages(s_peer, ids=mid)
                if isinstance(src_msg, (list, tuple)):
                    src_msg = src_msg[0] if src_msg else None
                if src_msg is None:
                    _upsert_transfer_record(src_id, dst_id, mid, "skipped_deleted", "Deleted from source")
                    processed_set.add(mid)
                    return "completed"

                # Recovery safety: if this message was previously uncertain/audit-invalid,
                # look for an already-existing destination copy before creating another one.
                if _needs_recovery_check(src_id, dst_id, mid):
                    recovered = await find_recent_destination_match(
                        audit_client, d_audit, src_msg,
                        limit=AUDIT_LOOKBACK_DEST,
                    )
                    if recovered is not None:
                        fp = message_fingerprint(src_msg)
                        _upsert_transfer_record(
                            src_id, dst_id, mid, "completed",
                            "Recovered existing destination copy during retry audit",
                            dest_msg_id=int(recovered.id), method="reconciled_existing_copy",
                            account_phone=fwd_acc["phone"],
                            source_fingerprint=fp,
                            dest_fingerprint=message_fingerprint(recovered), verified=True,
                        )
                        processed_set.add(mid)
                        resume_offset = max(resume_offset, mid)
                        db.set_cursor(src_id, dst_id, resume_offset)
                        return "completed"

                if src_msg.action is not None:
                    _upsert_transfer_record(src_id, dst_id, mid, "skipped_service", "Telegram service message")
                    processed_set.add(mid)
                    live.bump("service")
                    return "completed"

                # The source itself told us this particular message is protected.
                if getattr(src_msg, "noforwards", False):
                    if not relay_possible:
                        _upsert_transfer_record(src_id, dst_id, mid, "skipped_restricted", "Protected message; no relay account")
                        processed_set.add(mid)
                        return "completed"
                    log_diag(logging.INFO, "message_detected_as_protected_route_to_relay",
                             source_id=src_id, destination_id=dst_id, message_id=mid,
                             downloader=dl_acc, uploader=ul_acc, detection="message.noforwards",
                             cursor_before=resume_offset, message_fingerprint_prefix=message_fingerprint(src_msg)[:12])
                    print(f"\n🔒 Msg #{mid} protected → targeted relay")
                    await run_relay_pipeline(
                        dl_client,
                        ul_client,
                        s_dl,
                        d_ul,
                        src_id,
                        dst_id,
                        processed_set,
                        resume_offset,
                        0,
                        continuous=False,
                        only_ids=[mid],
                        cleanup=True,
                        prefetch_next=True,
                    )
                    if mid not in processed_set:
                        log_diag(logging.ERROR, "targeted_relay_returned_without_completion_record",
                                 source_id=src_id, destination_id=dst_id, message_id=mid,
                                 cursor_before=resume_offset, decision="raise_and_preserve_cursor")
                        raise RuntimeError(f"Targeted relay did not prove completion for Msg {mid}")
                    log_diag(logging.INFO, "targeted_relay_completion_confirmed", source_id=src_id,
                             destination_id=dst_id, message_id=mid, cursor_before=resume_offset,
                             transfer_record_present=True)
                    resume_offset = max(resume_offset, mid)
                    return "completed"

                fp = message_fingerprint(src_msg)
                native_forward_started = time.monotonic()
                log_diag(logging.INFO, "native_forward_message_attempt",
                         source_id=src_id, destination_id=dst_id, message_id=mid,
                         direct_forwarder=fwd_acc, request_hint="messages.ForwardMessagesRequest",
                         timeout_seconds=REQUEST_TIMEOUT, message_fingerprint_prefix=fp[:12],
                         grouped_id=getattr(src_msg, "grouped_id", None))
                try:
                    result = await asyncio.wait_for(
                        fwd_client.forward_messages(
                            d_peer,
                            [mid],
                            from_peer=s_peer,
                            drop_author=DROP_AUTHOR,
                        ),
                        timeout=REQUEST_TIMEOUT,
                    )
                    sent = extract_sent_message(result)
                    if sent is None:
                        sent = await find_recent_destination_match(
                            audit_client,
                            d_audit,
                            src_msg,
                            limit=min(25, AUDIT_LOOKBACK_DEST),
                            minimum_timestamp=time.time() - 30,
                        )
                    if sent is None:
                        raise RuntimeError(f"Could not verify destination message for source Msg {mid}")
                    log_diag(logging.INFO, "native_forward_message_destination_verified",
                             source_id=src_id, destination_id=dst_id, message_id=mid,
                             destination_message_id=getattr(sent, "id", None),
                             elapsed_seconds=round(time.monotonic() - native_forward_started, 3),
                             request_hint="messages.ForwardMessagesRequest", verified=True)
                    _upsert_transfer_record(
                        src_id, dst_id, mid, "completed", "forwarded_clean",
                        dest_msg_id=int(sent.id), method="native_forward",
                        account_phone=fwd_acc["phone"],
                        source_fingerprint=fp,
                        dest_fingerprint=message_fingerprint(sent),
                        verified=True,
                    )
                    processed_set.add(mid)
                    live.bump("forwarded")
                    resume_offset = max(resume_offset, mid)
                    db.set_cursor(src_id, dst_id, resume_offset)
                    return "completed"
                except RestrictedForward as exc:
                    log_diag(logging.WARNING, "native_forward_restricted_fallback",
                             source_id=src_id, destination_id=dst_id, message_id=mid,
                             exception_type=type(exc).__name__, exception_message=str(exc),
                             elapsed_seconds=round(time.monotonic() - native_forward_started, 3),
                             fallback="targeted_relay" if relay_possible else "record_restricted_pending_review")
                    if not relay_possible:
                        _upsert_transfer_record(src_id, dst_id, mid, "skipped_restricted", "Telegram rejected forward and no relay account is available")
                        processed_set.add(mid)
                        return "completed"
                    print(f"\n🔒 Telegram rejected direct forward for Msg #{mid} → targeted relay")
                    await run_relay_pipeline(
                        dl_client, ul_client, s_dl, d_ul,
                        src_id, dst_id, processed_set, resume_offset,
                        0, continuous=False, only_ids=[mid], cleanup=True,
                        prefetch_next=True,
                    )
                    if mid not in processed_set:
                        raise RuntimeError(f"Targeted relay did not prove completion for Msg {mid}")
                    resume_offset = max(resume_offset, mid)
                    db.set_cursor(src_id, dst_id, resume_offset)
                    return "completed"
                except FLOOD_ERRORS:
                    raise
                except (ConnectionError, OSError, asyncio.TimeoutError) as exc:
                    # Never blindly duplicate: first inspect the destination for the exact content.
                    match = await find_recent_destination_match(
                        audit_client,
                        d_audit,
                        src_msg,
                        limit=min(50, AUDIT_LOOKBACK_DEST),
                        minimum_timestamp=time.time() - 120,
                    )
                    if match is not None:
                        _upsert_transfer_record(
                            src_id, dst_id, mid, "completed", "destination recovered after network uncertainty",
                            dest_msg_id=int(match.id), method="native_forward_recovered",
                            account_phone=fwd_acc["phone"], source_fingerprint=fp,
                            dest_fingerprint=message_fingerprint(match), verified=True,
                        )
                        processed_set.add(mid)
                        resume_offset = max(resume_offset, mid)
                        db.set_cursor(src_id, dst_id, resume_offset)
                        return "completed"
                    raise exc

            async def flush():
                nonlocal batch, resume_offset, stopped_for_uncertain
                if not batch:
                    return
                ids = list(batch)
                batch = []
                try:
                    fwd, deleted, sent_map = await forward_batch_safe(
                        fwd_client, s_peer, d_peer, src_id, dst_id, ids
                    )

                    # Every returned forward is recorded against its actual destination
                    # message. The cursor moves only when every ID in the batch is
                    # accounted for.
                    if fwd:
                        source_msgs = await fwd_client.get_messages(s_peer, ids=fwd)
                        if not isinstance(source_msgs, (list, tuple)):
                            source_msgs = [source_msgs]
                        if len(source_msgs) != len(fwd):
                            raise RuntimeError("Source verification count changed during batch audit")
                        for mid, src_msg in zip(fwd, source_msgs):
                            if src_msg is None:
                                raise RuntimeError(f"Source message disappeared during verification: {mid}")
                            sent = sent_map.get(int(mid))
                            if sent is None:
                                sent = await find_recent_destination_match(
                                    audit_client, d_audit, src_msg,
                                    limit=min(25, AUDIT_LOOKBACK_DEST),
                                    minimum_timestamp=time.time() - 30,
                                )
                            if sent is None:
                                raise RuntimeError(f"Destination verification failed for Msg {mid}")
                            _upsert_transfer_record(
                                src_id, dst_id, int(mid), "completed", "forwarded_clean",
                                dest_msg_id=int(sent.id), method="native_forward_batch",
                                account_phone=fwd_acc["phone"],
                                source_fingerprint=message_fingerprint(src_msg),
                                dest_fingerprint=message_fingerprint(sent), verified=True,
                            )
                            processed_set.add(int(mid))
                            live.bump("forwarded")

                    for mid in deleted:
                        processed_set.add(int(mid))

                    if ids and all(int(mid) in processed_set for mid in ids):
                        resume_offset = max(resume_offset, max(ids))
                        db.set_cursor(src_id, dst_id, resume_offset)

                    tuner.on_success(len(fwd))
                    sync_database_to_drive()
                    await asyncio.sleep(tuner.delay())

                except RestrictedForward:
                    # A mixed batch is split in exact source order. Only the individual
                    # protected messages go through relay; normal messages still use native forward.
                    print(
                        f"\n🔀 Mixed batch {ids[0]}-{ids[-1]} contains a protected message; "
                        "isolating safely in source order..."
                    )
                    for mid in ids:
                        try:
                            await forward_individual(int(mid))
                        except FLOOD_ERRORS:
                            raise
                        except Exception as exc:
                            _upsert_transfer_record(
                                src_id, dst_id, int(mid), "uncertain",
                                f"Individual forward failed during protected-message isolation: {exc}",
                            )
                            stopped_for_uncertain = True
                            raise
                    tuner.on_success(len(ids))
                    await asyncio.sleep(tuner.delay())

                except FLOOD_ERRORS:
                    tuner.on_flood()
                    raise


            try:
                async for msg in fwd_client.iter_messages(
                    s_peer,
                    offset_id=resume_offset,
                    reverse=True,
                ):
                    live.scan(msg.id)
                    _native_file = getattr(msg, "file", None)
                    log_diag(
                        logging.DEBUG,
                        "native_source_message_examined",
                        source_id=src_id,
                        destination_id=dst_id,
                        message_id=msg.id,
                        resume_cursor=resume_offset,
                        already_processed=msg.id in processed_set,
                        service_message=msg.action is not None,
                        noforwards=bool(getattr(msg, "noforwards", False)),
                        grouped_id=getattr(msg, "grouped_id", None),
                        media_type=type(getattr(msg, "media", None)).__name__,
                        file_name=getattr(_native_file, "name", None),
                        file_size_bytes=getattr(_native_file, "size", None),
                        has_text=bool((getattr(msg, "raw_text", "") or "").strip()),
                        direct_forwarder=fwd_acc,
                    )
                    if msg.id in processed_set:
                        live.bump("already_done")
                        continue

                    if msg.action is not None:
                        _upsert_transfer_record(src_id, dst_id, msg.id, "skipped_service", "Telegram service message")
                        processed_set.add(msg.id)
                        live.bump("service")
                        continue

                    if _needs_recovery_check(src_id, dst_id, msg.id):
                        await forward_individual(msg.id)
                        continue

                    # Immediate per-message protected detection. This prevents a protected item
                    # from sitting inside a batch and disturbing the sequence.
                    if getattr(msg, "noforwards", False):
                        log_diag(logging.INFO, "native_scan_found_protected_message",
                                 source_id=src_id, destination_id=dst_id, message_id=msg.id,
                                 cursor_before=resume_offset, pending_batch_ids=batch,
                                 grouped_id=getattr(msg, "grouped_id", None),
                                 action="flush_prior_batch_then_relay_exact_message")
                        await flush()
                        await forward_individual(msg.id)
                        continue

                    same_album = msg.grouped_id is not None and msg.grouped_id == last_group
                    if len(batch) >= tuner.batch_size and not same_album:
                        await flush()
                    batch.append(msg.id)
                    last_group = msg.grouped_id

                await flush()

            except FLOOD_ERRORS as exc:
                wait_time = flood_seconds(exc)
                can_relay_now = bool(
                    RELAY_ON_FLOOD
                    and relay_possible
                    and wait_time >= RELAY_MIN_FLOOD
                )
                if can_relay_now:
                    tuner.on_flood()
                    print(
                        f"\n⏳ Native forward FloodWait {wait_time}s → smart relay takeover for pending work."
                    )
                    processed_set, resume_offset = db.load_progress(src_id, dst_id)
                    await run_relay_pipeline(
                        dl_client, ul_client, s_dl, d_ul,
                        src_id, dst_id, processed_set, resume_offset,
                        wait_time, continuous=False, cleanup=True,
                    )
                else:
                    await countdown(wait_time + FLOOD_PAD, "FloodWait Cooldown")
                continue

            if stopped_for_uncertain or db.has_uncertain(src_id, dst_id):
                print("\n⛔ Backup paused because an uncertain transfer requires review.")
                print("   Use dashboard option 6/7 to inspect and resolve it.")
                return

            # Exhausted source.
            print("\n🎉 Channel backup completed successfully!")
            return

    except (asyncio.CancelledError, KeyboardInterrupt):
        sync_database_to_drive(force=True)
        print("\n⏹ [Stopped Safely] Progress committed to SQLite on Google Drive.")
    finally:
        for c in pool.values():
            with contextlib.suppress(Exception):
                await c.disconnect()
        await live.stop()
        live.print_summary(src_id, dst_id)



# ================================================================
# INTERACTIVE CLI DASHBOARD
# ================================================================
async def import_channels_from_account():
    accounts = db.list_accounts()
    if not accounts:
        print("❌ Register an account first (Option 2).")
        return
    for idx, acc in enumerate(accounts, 1):
        print(f"  {idx}. {get_account_label(acc)}")
    idx = safe_int_input("Choice #: ", 1, len(accounts))
    if idx is None:
        return
    account = accounts[idx - 1]
    client = make_string_client(account["session_string"], account["api_id"], account["api_hash"])

    try:
        await client.connect()
        dialogs = [d async for d in client.iter_dialogs(limit=None) if d.is_channel]
    finally:
        with contextlib.suppress(Exception):
            await client.disconnect()

    if not dialogs:
        print("No channels found.")
        return

    for i, d in enumerate(dialogs, 1):
        r = rights_from_entity(d.entity)
        print(f"  {i:>3}. {d.name} ({marked_channel_id(d.entity)})   {describe_rights(r)}")

    raw = input("\nEnter numbers to save (e.g. 1, 2) or 'cancel': ").strip()
    if raw.lower() == "cancel":
        return
    chosen = [int(tok) for tok in re.split(r"[,\s]+", raw) if tok.isdigit() and 1 <= int(tok) <= len(dialogs)]

    ctype = input("Register as 'source', 'destination', or press Enter for AUTO "
                  "(can post → destination, otherwise → source): ").strip().lower()
    if ctype not in ("", "source", "destination"):
        print("❌ Invalid type.")
        return

    for c in chosen:
        d = dialogs[c - 1]
        mid = marked_channel_id(d.entity)
        r = rights_from_entity(d.entity)
        kind = ctype or ("destination" if r["can_post"] else "source")
        db.add_channel(mid, d.name, kind, username=getattr(d.entity, "username", None))
        inp = getattr(d, "input_entity", None)
        if isinstance(inp, tl_types.InputPeerChannel):
            db.save_channel_access(
                account["phone"], mid, kind, int(inp.access_hash), title=d.name,
                username=getattr(d.entity, "username", None),
                can_read=int(r["can_read"]), can_post=int(r["can_post"]),
                is_admin=int(r["is_admin"]), is_owner=int(r["is_owner"]),
            )
        print(f"✅ Saved [{d.name}] as {kind.upper()} ({describe_rights(r)}).")
    sync_database_to_drive(force=True)

async def interactive_login(phone: str, api_id: int, api_hash: str):
    """
    Log in with the code Telegram sends (plus the cloud password if the account has one).
    Returns (session_string, me) on success, or None if cancelled / failed.
    """
    log_diag(logging.INFO, "interactive_login_started", account_phone=_diag_mask_phone(phone),
             api_id_present=bool(api_id), api_hash_present=bool(api_hash),
             secret_values="never logged")
    client = TelegramClient(
        StringSession(), api_id, api_hash,
        connection_retries=CONNECT_RETRIES, retry_delay=CONNECT_RETRY_DELAY,
        auto_reconnect=True, request_retries=REQUEST_RETRIES,
    )
    client.flood_sleep_threshold = 0

    try:
        print("🔌 Connecting to Telegram...")
        await client.connect()

        if not await client.is_user_authorized():
            print(f"📨 Asking Telegram to send a login code to {phone}...")
            try:
                await client.send_code_request(phone)
                print("✅ Code requested. Check your Telegram app (or SMS).")
            except PhoneNumberInvalidError:
                print("❌ Telegram rejected the phone number.")
                return None
            except PhoneNumberBannedError:
                print("❌ Telegram reports that this phone number is banned.")
                return None
            except FLOOD_ERRORS as exc:
                print(f"❌ Telegram requires a wait of {fmt_duration(flood_seconds(exc))}.")
                return None
            except RPCError as exc:
                print(f"❌ Verification code request failed: {exc}")
                return None

            code_verified = False
            while not code_verified:
                code = input(f"Enter the code sent to {phone} (or 'cancel'): ").strip()
                if code.lower() == "cancel":
                    return None
                try:
                    print("🔑 Checking the code with Telegram...")
                    await client.sign_in(phone, code)
                    code_verified = True
                except PhoneCodeInvalidError:
                    print("❌ Invalid code. Try again.")
                except PhoneCodeExpiredError:
                    print("❌ That code has expired. Request a new code.")
                    return None
                except SessionPasswordNeededError:
                    code_verified = True

            if not await client.is_user_authorized():
                authorized = False
                for attempt in range(1, 4):
                    password = getpass.getpass(f"Cloud Password (Attempt {attempt}/3): ")
                    try:
                        print("🔑 Checking the cloud password with Telegram...")
                        await client.sign_in(password=password)
                        authorized = True
                        break
                    except PasswordHashInvalidError:
                        print("❌ Incorrect password.")
                    except RPCError as exc:
                        print(f"❌ Login error: {exc}")
                        break
                if not authorized and not await client.is_user_authorized():
                    return None

        print("👤 Reading your account profile...")
        me = await client.get_me()
        return client.session.save(), me

    except RPCError as exc:
        print(f"❌ Telegram error: {exc}")
    except Exception as exc:
        logger.exception("Unexpected login error")
        print(f"❌ Unexpected error: {exc}")
    finally:
        with contextlib.suppress(Exception):
            await client.disconnect()
    return None

async def relogin_account_menu():
    """Create a fresh login for a saved account (use when it shows 'logged out')."""
    accounts = db.list_accounts()
    if not accounts:
        print("❌ No accounts saved yet (use 'Add a new account').")
        return

    print("\nSelect the account to re-login:")
    for index, account in enumerate(accounts, 1):
        print(f"  {index}. {get_account_label(account)}")
    index = safe_int_input("Account #: ", 1, len(accounts))
    if index is None:
        return
    acc = accounts[index - 1]
    phone = acc["phone"]

    print(f"\n🔑 Re-login for {_account_label_base(acc)}")
    print("   Telegram will send a login code to that account's Telegram app (or SMS).")
    print("   The saved API ID/hash are reused and saved channel access stays valid.")
    result = await interactive_login(phone, int(acc["api_id"]), acc["api_hash"])
    if result is None:
        print("↩️ Re-login cancelled or failed. The previously saved login was kept unchanged.")
        return

    session_string, me = result
    db.add_account(
        phone, acc["api_id"], acc["api_hash"], session_string,
        me.username or acc.get("username") or "",
        me.first_name or acc.get("first_name") or "Account",
    )
    ACCOUNT_STATUS[phone] = _active_info(me)
    sync_database_to_drive(force=True)
    print(f"\n✅ Re-login successful: {me.first_name or 'Account'} is active again.")

async def remove_account_menu():
    """Delete a saved account (optionally also logging its session out on Telegram)."""
    accounts = db.list_accounts()
    if not accounts:
        print("❌ No accounts saved.")
        return

    print("\nSelect the account to REMOVE:")
    for index, account in enumerate(accounts, 1):
        print(f"  {index}. {get_account_label(account)}")
    index = safe_int_input("Account #: ", 1, len(accounts))
    if index is None:
        return
    acc = accounts[index - 1]
    phone = acc["phone"]

    print(f"\n🗑️ You are about to remove: {_account_label_base(acc)}")
    print("   • Its saved login and its cached channel access are deleted from the database.")
    print("   • Source/destination channels and your transfer progress are NOT touched.")
    typed = input(f"Type the phone number ({phone}) to confirm, or 'cancel': ").strip()
    if typed != phone:
        print("↩️ Cancelled. Nothing was removed.")
        return

    if _status_of(phone) == ST_ACTIVE:
        answer = input(
            "Also log this session out on Telegram's servers? "
            "(it is then really gone from your Active Sessions) [y/N]: "
        ).strip().lower()
        if answer == "y":
            client = None
            try:
                client = make_string_client(acc["session_string"], acc["api_id"], acc["api_hash"])
                print("🔌 Connecting to log the session out...")
                await asyncio.wait_for(client.connect(), timeout=30)
                await asyncio.wait_for(client.log_out(), timeout=30)
                print("✅ Session terminated on Telegram.")
            except Exception as exc:
                print(f"⚠️ Could not log the session out ({type(exc).__name__}: {exc}). "
                      "You can end it in Telegram → Settings → Devices.")
            finally:
                if client is not None:
                    with contextlib.suppress(Exception):
                        await asyncio.wait_for(client.disconnect(), timeout=10)

    db.delete_account(phone)
    ACCOUNT_STATUS.pop(phone, None)
    sync_database_to_drive(force=True)
    print(f"✅ Removed {_account_label_base(acc)}.")

async def manage_accounts_menu():
    while True:
        print("\n" + "=" * 60)
        print("                  MANAGE ACCOUNTS")
        print("=" * 60)
        print_account_health()
        print("-" * 60)
        print("1. Re-check all accounts now")
        print("2. Re-login an account (fresh session)")
        print("3. Remove an account")
        print("4. Add a new account")
        print("5. Back to main menu")
        choice = safe_int_input("Select (1-5): ", 1, 5, allow_cancel=False)
        if choice is None or choice == 5:
            return
        if choice == 1:
            await refresh_account_statuses()
        elif choice == 2:
            await relogin_account_menu()
        elif choice == 3:
            await remove_account_menu()
        elif choice == 4:
            await prompt_add_account()

def _ask_channel_type(prompt: str) -> str:
    while True:
        channel_type = input(prompt).strip().lower()
        if channel_type in ("source", "destination"):
            return channel_type
        print("❌ Enter 'source' or 'destination'.")

async def collect_channel_dialogs(client):
    """Load every dialog that is a channel, with visible progress."""
    dialogs, seen, started = [], 0, time.monotonic()
    async for d in client.iter_dialogs(limit=None):
        seen += 1
        if d.is_channel:
            dialogs.append(d)
        if seen % 20 == 0:
            _builtin_print(
                f"\r\033[K⏳ Loading dialogs... {seen} checked, {len(dialogs)} channels found, "
                f"{time.monotonic() - started:.0f}s",
                end="", flush=True,
            )
    _builtin_print("\r\033[K", end="")
    print(f"✅ Loaded {seen} dialogs ({len(dialogs)} channels) in {time.monotonic() - started:.1f}s.")
    return dialogs

def access_hash_from_entity(entity) -> int | None:
    value = getattr(entity, "access_hash", None)
    return int(value) if value is not None else None

async def validate_channel_for_account(client, account: dict, channel: dict, role: str):
    try:
        return await resolve_channel_for_account(client, account, channel, role)
    except ChannelResolutionError:
        raise
    except (IndexError, ValueError, TypeError) as exc:
        raise ChannelResolutionError(
            f"{role}: Telethon rejected channel {channel.get('channel_id')}: "
            f"{type(exc).__name__}: {exc}. Use channel repair/import tool."
        ) from exc

async def add_channel_manual():
    print("\n--- Register / Resolve Channel Manually ---")
    accounts = db.list_accounts()
    if not accounts:
        print("❌ Register an account first so channel access hash can be cached.")
        return

    print("Select the account that can see the channel:")
    for index, account in enumerate(accounts, 1):
        print(f"  {index}. {get_account_label(account)}")
    acc_idx = safe_int_input("Account #: ", 1, len(accounts))
    if acc_idx is None:
        return
    account = accounts[acc_idx - 1]

    locator = input("Channel ID (-100...) OR @username / t.me/... (recommended): ").strip()
    if locator.lower() == "cancel":
        return
    channel_type = _ask_channel_type("Channel Type ('source' or 'destination'): ")

    client = make_string_client(account["session_string"], account["api_id"], account["api_hash"])
    try:
        print("🔌 Connecting to Telegram...")
        await client.connect()
        await ensure_connection(client)

        try:
            print(f"🔎 Asking Telegram to resolve {locator!r}...")
            if locator.startswith("@") or "t.me/" in locator or "telegram.me/" in locator:
                input_entity = await client.get_input_entity(locator)
            else:
                analyze_channel_id(int(locator))
                input_entity = await client.get_input_entity(int(locator))
            entity = await client.get_entity(input_entity)
        except (ValueError, IndexError, TypeError) as exc:
            raise ChannelResolutionError(
                f"Could not resolve {locator!r} for {get_account_label(account)}: "
                f"{type(exc).__name__}: {exc}. Ensure the account is a member."
            ) from exc

        if not isinstance(input_entity, tl_types.InputPeerChannel):
            raise ChannelResolutionError(
                f"{locator!r} resolved to {type(input_entity).__name__}, not a Telegram channel."
            )

        marked_id = int(tl_utils.get_peer_id(input_entity, add_mark=True))
        analyze_channel_id(marked_id)
        title = getattr(entity, "title", None) or "Untitled Channel"
        username = getattr(entity, "username", None)
        rights = await inspect_account_rights(client, input_entity)

        db.add_channel(marked_id, title, channel_type, username=username)
        db.save_channel_access(
            account["phone"], marked_id, channel_type, int(input_entity.access_hash),
            title=title, username=username,
            can_read=int(rights["can_read"]), can_post=int(rights["can_post"]),
            is_admin=int(rights["is_admin"]), is_owner=int(rights["is_owner"]),
        )

        print(f"✅ Registered [{title}] as {channel_type.upper()}")
        print(f"   ID          : {marked_id}")
        print(f"   Username    : @{username}" if username else "   Username    : none/private")
        print(f"   Access      : {describe_rights(rights)}")
        print("   Access hash : cached for selected account")
        sync_database_to_drive(force=True)

    except ChannelResolutionError as exc:
        print(f"❌ {exc}")
    except RPCError as exc:
        print(f"❌ Telegram error: {exc}")
    except Exception as exc:
        logger.exception("Manual channel registration failed")
        print(f"❌ Unexpected error: {type(exc).__name__}: {exc}")
    finally:
        with contextlib.suppress(Exception):
            await client.disconnect()

async def repair_saved_channel_menu():
    """Re-link a saved channel to the exact entity visible to a chosen account."""
    accounts = db.list_accounts()
    channels = db.list_channels()
    if not accounts:
        print("❌ Register an account first.")
        return
    if not channels:
        print("❌ No saved channels.")
        return

    print("\nSelect account that can see the target channel:")
    for index, account in enumerate(accounts, 1):
        print(f"  {index}. {get_account_label(account)}")
    acc_idx = safe_int_input("Account #: ", 1, len(accounts))
    if acc_idx is None:
        return
    account = accounts[acc_idx - 1]

    print("\nSaved channels:")
    for index, channel in enumerate(channels, 1):
        print(f"  {index}. [{channel['channel_type'].upper()}] {channel['title']} | {channel['channel_id']}")
    ch_idx = safe_int_input("Channel #: ", 1, len(channels))
    if ch_idx is None:
        return
    selected = channels[ch_idx - 1]

    client = make_string_client(account["session_string"], account["api_id"], account["api_hash"])
    try:
        print("🔌 Connecting to Telegram...")
        await client.connect()
        print("\nScanning ALL dialogs for matching channel...")
        dialogs = await collect_channel_dialogs(client)

        needle = str(selected["title"]).strip().casefold()
        exact = [d for d in dialogs if marked_channel_id(d.entity) == int(selected["channel_id"])]
        same_title = [d for d in dialogs if str(d.name).strip().casefold() == needle]
        candidates = exact or same_title

        if not candidates:
            print(
                f"❌ {get_account_label(account)} cannot find the saved channel by ID or exact title. "
                "It may not be a member."
            )
            return

        if len(candidates) == 1:
            chosen_dialog = candidates[0]
        else:
            print("\nMultiple candidate channels found:")
            for index, dialog in enumerate(candidates, 1):
                print(f"  {index}. {dialog.name} | {marked_channel_id(dialog.entity)}")
            pick = safe_int_input("Choose the correct channel #: ", 1, len(candidates))
            if pick is None:
                return
            chosen_dialog = candidates[pick - 1]

        entity = chosen_dialog.entity
        input_entity = getattr(chosen_dialog, "input_entity", None)
        new_id = marked_channel_id(entity)
        if new_id is None or not isinstance(input_entity, tl_types.InputPeerChannel):
            print("❌ Selected dialog does not expose a usable InputPeerChannel.")
            return

        username = getattr(entity, "username", None)
        title = getattr(entity, "title", None) or chosen_dialog.name
        old_id = int(selected["channel_id"])

        if old_id != new_id:
            db.replace_channel_identity(old_id, selected["channel_type"], new_id, title, username=username)
            print(f"✅ Corrected channel ID: {old_id} → {new_id}")
            print("ℹ️ Progress for the old ID stays in the DB under the old ID.")
        else:
            db.add_channel(new_id, title, selected["channel_type"], username=username)
            print("✅ Saved channel ID is already correct; refreshed entity metadata.")

        rights = await inspect_account_rights(client, input_entity)
        db.save_channel_access(
            account["phone"], new_id, selected["channel_type"],
            access_hash_from_entity(input_entity), title=title, username=username,
            can_read=int(rights["can_read"]), can_post=int(rights["can_post"]),
            is_admin=int(rights["is_admin"]), is_owner=int(rights["is_owner"]),
        )
        print(f"✅ Cached account-specific access hash for {get_account_label(account)}")
        print(f"   Access: {describe_rights(rights)}")
        sync_database_to_drive(force=True)

    except Exception as exc:
        logger.exception("Channel repair failed")
        print(f"❌ Channel repair failed: {type(exc).__name__}: {exc}")
    finally:
        with contextlib.suppress(Exception):
            await client.disconnect()

async def delete_pin_notices(client, peer, scan_limit: int = 3000) -> int:
    """Delete 'X pinned a message' service notices among the latest `scan_limit` messages."""
    ids: list[int] = []
    scanned = 0
    oldest = None
    kinds: dict[str, int] = {}
    async for m in client.iter_messages(peer, limit=scan_limit):
        scanned += 1
        live.set_action(f"scanning latest messages for 'pinned a message' notices ({scanned}/{scan_limit})", show=False)
        live.touch()
        oldest = m.date
        action = getattr(m, "action", None)
        if action is not None:
            name = type(action).__name__
            kinds[name] = kinds.get(name, 0) + 1
            if isinstance(action, tl_types.MessageActionPinMessage):
                ids.append(m.id)

    when = f" (back to {oldest:%Y-%m-%d %H:%M})" if oldest else ""
    print(f"Scanned {scanned} messages{when}. Service messages found: {kinds or 'none'}")

    if not ids:
        print("No 'pinned a message' notices found in the latest messages.")
        return 0

    print(f"Deleting {len(ids)} pin notice(s)...")
    deleted = 0
    for i in range(0, len(ids), 100):
        chunk = ids[i : i + 100]
        while True:
            try:
                live.set_action(f"deleting pin notices ({deleted}/{len(ids)} done)")
                await client.delete_messages(peer, chunk, revoke=True)
                deleted += len(chunk)
                break
            except FLOOD_ERRORS as exc:
                await countdown(flood_seconds(exc) + 5, "FloodWait while deleting")
            except RPCError as exc:
                print(
                    f"❌ Could not delete notices ({type(exc).__name__}: {exc}). "
                    "The account needs the 'Delete messages' admin right."
                )
                return deleted
    print(f"🧹 Deleted {deleted} pin notice(s).")
    return deleted

async def pin_images_menu():
    print("\n--- Pin Images in a Channel ---")
    accounts = db.list_accounts()
    channels = db.list_channels()
    if not accounts:
        print("❌ Register an account first (Option 2).")
        return
    if not channels:
        print("❌ No saved channels. Import one first (Option 3 or 4).")
        return

    print("Select the account to pin with (must be an admin with the 'Pin messages' right):")
    for index, account in enumerate(accounts, 1):
        print(f"  {index}. {get_account_label(account)}")
    acc_idx = safe_int_input("Account #: ", 1, len(accounts))
    if acc_idx is None:
        return
    account = accounts[acc_idx - 1]

    print("\nSelect channel:")
    for index, channel in enumerate(channels, 1):
        print(f"  {index}. [{channel['channel_type'].upper()}] {channel['title']} | {channel['channel_id']}")
    ch_idx = safe_int_input("Channel #: ", 1, len(channels))
    if ch_idx is None:
        return
    selected = channels[ch_idx - 1]

    max_pins = safe_int_input("Maximum number of images to pin (newest first): ", 1)
    if max_pins is None:
        return
    delete_notices = input(
        "Delete all 'pinned a message' notices when finished? (needs delete right) [y/N]: "
    ).strip().lower() == "y"

    client = make_string_client(account["session_string"], account["api_id"], account["api_hash"])
    live.start("PIN IMAGES")
    try:
        live.set_action("connecting to Telegram")
        await client.connect()
        live.set_action("checking that the session is still logged in")
        if not await client.is_user_authorized():
            print("❌ This session is no longer authorized. Re-add the account (Option 2).")
            return

        live.set_action("resolving the channel")
        peer = await validate_channel_for_account(client, account, selected, "Pin target")

        print("\nScanning channel...")
        already_ids: set[int] = set()
        seen_groups: set[int] = set()
        live.set_action("listing messages that are already pinned")
        async for m in client.iter_messages(peer, filter=tl_types.InputMessagesFilterPinned):
            already_ids.add(m.id)
            live.touch()
            live.extra = f"already pinned: {len(already_ids)}"
            if m.grouped_id:
                seen_groups.add(m.grouped_id)

        candidates: list[int] = []
        photos_seen = 0
        live.set_action("searching the channel for images that are not pinned yet")
        async for m in client.iter_messages(peer, filter=tl_types.InputMessagesFilterPhotos):
            photos_seen += 1
            live.touch()
            live.extra = f"photos seen {photos_seen:,} · new candidates {len(candidates)}"
            if m.id in already_ids:
                continue
            if m.grouped_id:  # one pin per album
                if m.grouped_id in seen_groups:
                    continue
                seen_groups.add(m.grouped_id)
            candidates.append(m.id)
            if len(candidates) >= max_pins:
                break
        live.extra = ""

        print(f"Already pinned: {len(already_ids)} | New images to pin: {len(candidates)}", force=True)
        if not candidates:
            print("Nothing to pin.", force=True)
            if delete_notices:
                await delete_pin_notices(client, peer)
            return

        await live.stop()   # the heartbeat must not write over the prompt below
        confirm = input(f"Pin {len(candidates)} image(s) in [{selected['title']}]? [y/N]: ").strip().lower()
        if confirm != "y":
            print("Cancelled.")
            return
        live.start("PIN IMAGES", reset=False)

        pinned = 0
        stop = False
        pin_delay = PIN_DELAY_START
        print(f"Pacing: ~{pin_delay:.0f}s between pins (about {fmt_duration(len(candidates) * pin_delay)} total).",
              force=True)
        # Oldest first, so the newest image ends up on top of the pinned list.
        for mid in reversed(candidates):
            if stop:
                break
            for attempt in range(1, 4):
                try:
                    live.set_action(f"asking Telegram to pin msg {mid}")
                    await client.pin_message(peer, mid, notify=False)
                    pinned += 1
                    live.extra = f"pinned {pinned}/{len(candidates)}"
                    live.event(f"pinned msg {mid}")
                    print(f"📌 Pinned {pinned}/{len(candidates)} (msg {mid})", force=(pinned % 10 == 0))
                    break
                except FLOOD_ERRORS as exc:
                    pin_delay = min(pin_delay * 2, PIN_DELAY_MAX)
                    print(
                        f"\n⏳ FloodWait {fmt_duration(flood_seconds(exc))}. "
                        f"Slowing down to ~{pin_delay:.0f}s between pins.",
                        force=flood_seconds(exc) >= 120,
                    )
                    await countdown(flood_seconds(exc) + 10, "Pin FloodWait")
                except ChatAdminRequiredError:
                    print("\n❌ This account is not allowed to pin messages in that channel.")
                    stop = True
                    break
                except RPCError as exc:
                    print(f"\n❌ Stopped at msg {mid}: {type(exc).__name__}: {exc}")
                    print("   (Telegram limits how many messages can be pinned at once.)")
                    stop = True
                    break
            await live.pause(
                pin_delay * random.uniform(0.8, 1.3),
                f"pacing delay before the next pin (pins are rate-limited, pace ~{pin_delay:.0f}s)",
            )

        print(f"\n🎉 Done. Pinned {pinned} image(s).")
        if delete_notices:
            await delete_pin_notices(client, peer)

    except ChannelResolutionError as exc:
        print(f"❌ {exc}")
    except RPCError as exc:
        print(f"❌ Telegram error: {exc}")
    except Exception as exc:
        logger.exception("Pin images failed")
        print(f"❌ Unexpected error: {type(exc).__name__}: {exc}")
    finally:
        await live.stop()
        with contextlib.suppress(Exception):
            await client.disconnect()

def show_uncertain(source_id=None, dest_id=None):
    records = db.get_uncertain_records(source_id, dest_id)
    print("\n--- UNCERTAIN TRANSFERS ---")
    if not records:
        print("None. ✅")
        return
    for record in records:
        print(f" • Pair: {record['source_id']} ➜ {record['dest_id']} | Msg ID: {record['msg_id']}")
        print(f"   Detail: {record['detail']}")

def resolve_uncertain_menu():
    records = db.get_uncertain_records()
    print("\n--- RESOLVE UNCERTAIN TRANSFERS ---")
    if not records:
        print("None. ✅")
        return

    for index, record in enumerate(records, 1):
        print(
            f"{index}. {record['source_id']} ➜ {record['dest_id']} "
            f"| Msg {record['msg_id']} | {record['detail']}"
        )

    index = safe_int_input("Record #: ", 1, len(records))
    if index is None:
        return
    selected = records[index - 1]

    print("\n1. Mark resolved (assume destination already contains it)")
    print("2. Retry on next run (delete the marker and rewind the cursor)")
    action_choice = safe_int_input("Action #: ", 1, 2)
    if action_choice is None:
        return

    db.resolve_uncertain(
        selected["source_id"], selected["dest_id"], selected["msg_id"],
        "skip" if action_choice == 1 else "retry",
    )
    sync_database_to_drive(force=True)
    print("✅ Updated uncertain record.")


async def prompt_add_account():
    print("\n--- Add Telegram Account ---")
    print("(Adding a phone number that is already saved replaces its login and API keys.)")
    phone = input("Phone Number (+91...): ").strip()
    if phone.lower() == "cancel":
        return
    api_id = safe_int_input("API ID: ", 1)
    if api_id is None:
        return
    api_hash = input("API Hash: ").strip()
    if api_hash.lower() == "cancel":
        return

    result = await interactive_login(phone, api_id, api_hash)
    if result is None:
        return
    session_string, me = result
    db.add_account(phone, api_id, api_hash, session_string, me.username or "", me.first_name or "Account")
    ACCOUNT_STATUS[phone] = _active_info(me)
    print(f"\n✅ Registered: {me.first_name or 'Account'} (@{me.username or 'no_username'}) with StringSession.")
    sync_database_to_drive(force=True)



def show_status():
    print("\n" + "=" * 70)
    print("📊 SYSTEM STATUS")
    print("=" * 70)
    accounts = db.list_accounts()
    channels = db.list_channels()
    print(f"Accounts registered : {len(accounts)}")
    print(f"Source channels     : {sum(1 for c in channels if c['channel_type']=='source')}")
    print(f"Destination channels: {sum(1 for c in channels if c['channel_type']=='destination')}")

    print("\n--- Accounts ---")
    if not accounts:
        print("None")
    for i, acc in enumerate(accounts, 1):
        info = ACCOUNT_STATUS.get(acc["phone"], {})
        print(f" {i}. {get_account_label(acc)} → {account_badge(acc['phone'])}")
        if info.get("detail"):
            print(f"    detail: {info['detail']}")
        print(f"    last checked: {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(info['checked_at']))}" if info.get('checked_at') else "    last checked: never")

    print("\n--- Channels ---")
    access_rows = db.list_channel_access()
    for i, ch in enumerate(channels, 1):
        print(f" {i}. [{ch['channel_type'].upper()}] {ch['title']} | ID {ch['channel_id']}")
        if ch.get("username"):
            print(f"    username: @{ch['username']}")
        rows = [r for r in access_rows if int(r['channel_id']) == int(ch['channel_id']) and r['channel_type'] == ch['channel_type']]
        if rows:
            for r in rows:
                try:
                    details = json.loads(r.get("permission_detail") or "{}")
                except Exception:
                    details = {}
                rights = {
                    "can_read": bool(r.get("can_read")),
                    "can_post": bool(r.get("can_post")),
                    "is_admin": bool(r.get("is_admin")),
                    "is_owner": bool(r.get("is_owner")),
                    "restricted": bool(details.get("restricted")),
                    "admin_rights": details.get("admin_rights") or {},
                }
                print(f"    • {r['account_phone']} → {describe_rights(rights)} | state={r.get('access_state','unknown')}")
        else:
            print("    • no permission record yet")

    print("\n--- Saved Channels & Progress ---")
    sources = db.list_channels("source")
    destinations = db.list_channels("destination")
    if not sources or not destinations:
        print("No source/destination pairs configured.")
        return
    for source in sources:
        for destination in destinations:
            summary = db.summary(source["channel_id"], destination["channel_id"])
            cursor = cursor_activity(destination["channel_id"]).get(source["channel_id"])
            if summary or cursor:
                print(f" • [{source['title']}] ➔ [{destination['title']}]")
                if summary:
                    print("    " + ", ".join(f"{s}={c:,}" for s, c in sorted(summary.items())))
                print(f"    DB cursor: #{cursor or 0:,}")




def refresh_permissions_menu():
    return refresh_all_channel_permissions()

async def main_dashboard():
    with contextlib.suppress(Exception):
        asyncio.get_running_loop().set_exception_handler(silent_asyncio_handler)

    # Account sessions are checked on startup, but never deleted/replaced automatically.
    await refresh_account_statuses()

    if PERMISSION_REFRESH_ON_START and db.list_accounts() and db.list_channels():
        with contextlib.suppress(Exception):
            await refresh_all_channel_permissions()

    while True:
        chans = db.list_channels()
        print("\n" + "=" * 70)
        print(f"        TELEGRAM UNIVERSAL SUITE v{VERSION}")
        print("=" * 70)
        print_account_health()
        print(
            f"Saved Channels: {len(chans)} | "
            f"Sources: {sum(1 for c in chans if c['channel_type']=='source')} | "
            f"Destinations: {sum(1 for c in chans if c['channel_type']=='destination')}"
        )
        print("-" * 70)
        print("1.  Start a Backup Job")
        print("2.  Add a Telegram Account")
        print("3.  Import Channels from Account Dialogs")
        print("4.  Register / Resolve a Channel Manually")
        print("5.  View Accounts, Channels & Transfer Progress")
        print("6.  View Uncertain Transfers")
        print("7.  Resolve an Uncertain Transfer")
        print("8.  Validate / Repair a Saved Channel Entity")
        print("9.  Pin Images in a Channel")
        print("10. Manage Accounts (re-check / re-login / remove)")
        print("11. Exit")
        print("12. Refresh ALL Account × Channel Permissions")
        print("13. Change Channel Status (SOURCE ↔ DESTINATION)")
        print("=" * 70)

        try:
            choice = input("Select an option (1-13): ").strip()
        except (KeyboardInterrupt, EOFError):
            print("\nDashboard closed safely.")
            break

        if choice == "1":
            await execute_backup_flow()
            await refresh_account_statuses()
        elif choice == "2":
            await prompt_add_account()
        elif choice == "3":
            await import_channels_from_account()
        elif choice == "4":
            await add_channel_manual()
        elif choice == "5":
            show_status()
        elif choice == "6":
            show_uncertain()
        elif choice == "7":
            resolve_uncertain_menu()
        elif choice == "8":
            await repair_saved_channel_menu()
        elif choice == "9":
            await pin_images_menu()
        elif choice == "10":
            await manage_accounts_menu()
        elif choice == "11":
            sync_database_to_drive(force=True)
            print("Dashboard closed safely.")
            break
        elif choice == "12":
            await refresh_all_channel_permissions()
        elif choice == "13":
            await change_channel_type_menu()
        else:
            print("❌ Invalid option. Choose 1-13.")




def run_main():
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None

    try:
        if loop is not None and loop.is_running():
            loop.run_until_complete(main_dashboard())
        else:
            asyncio.run(main_dashboard())
    except (KeyboardInterrupt, asyncio.CancelledError):
        with contextlib.suppress(Exception):
            sync_database_to_drive(force=True)
        print("\n⏹ Stopped safely. Progress is saved.")



# ================================================================
# DIAGNOSTIC WRAPPERS — installed once, before the dashboard launches
# ================================================================
def _diag_result_summary(value, key="result"):
    if isinstance(value, dict):
        preferred = ("forwarder", "downloader", "uploader", "restricted_channel", "relay_candidates",
                     "status", "verified", "dest_msg_id", "message_id", "cursor", "last_scanned_id")
        return {k: _diag_value(value.get(k), k) for k in preferred if k in value}
    if isinstance(value, (list, tuple, set, frozenset)):
        items = list(value)
        return {"type": type(value).__name__, "count": len(items),
                "sample": [_diag_value(x, key) for x in items[:3]]}
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, tl_types.Message):
        return _diag_value(value, key)
    if isinstance(value, (str, int, float, bool)) or value is None:
        return _diag_value(value, key)
    return f"<{type(value).__module__}.{type(value).__name__}>"


def _make_async_diagnostic_wrapper(function):
    import functools
    @functools.wraps(function)
    async def wrapped(*args, **kwargs):
        fn_name = function.__name__
        tokens = []
        if fn_name == "execute_backup_flow":
            tokens.append((_DIAG_JOB_ID, _DIAG_JOB_ID.set(uuid.uuid4().hex[:10])))
            tokens.append((_DIAG_TRANSFER_ID, _DIAG_TRANSFER_ID.set("-")))
        elif fn_name == "run_relay_pipeline":
            arg_map = _diag_arguments(function, args, kwargs)
            only_ids = arg_map.get("only_ids")
            src = arg_map.get("source_id", "?")
            dst = arg_map.get("dest_id", "?")
            transfer = f"{src}:{dst}:ids={only_ids}" if only_ids is not None else f"{src}:{dst}:relay-stream"
            tokens.append((_DIAG_TRANSFER_ID, _DIAG_TRANSFER_ID.set(_diag_clean_text(transfer, max_len=200))))
        elif fn_name in ("download_resumable",):
            arg_map = _diag_arguments(function, args, kwargs)
            message = arg_map.get("message", {})
            if isinstance(message, dict):
                mid = message.get("message_id", "?")
                current = _DIAG_TRANSFER_ID.get()
                if current == "-":
                    tokens.append((_DIAG_TRANSFER_ID, _DIAG_TRANSFER_ID.set(f"message={mid}")))
        arg_map = _diag_arguments(function, args, kwargs)
        started = time.monotonic()
        level = logging.INFO if fn_name in {
            "execute_backup_flow", "run_relay_pipeline", "reconcile_progress_against_destination",
            "refresh_all_channel_permissions", "discover_roles", "check_account_session",
        } else logging.DEBUG
        if fn_name != "sync_database_to_drive":
            log_diag(level, "function_call_start", function=fn_name, arguments=arg_map)
        try:
            result = await function(*args, **kwargs)
        except BaseException as exc:
            log_diag(
                logging.ERROR if not isinstance(exc, (asyncio.CancelledError, KeyboardInterrupt)) else logging.WARNING,
                "function_call_exception",
                function=fn_name,
                arguments=arg_map,
                elapsed_seconds=round(time.monotonic() - started, 3),
                exception_type=type(exc).__name__,
                exception_message=str(exc),
                request_hint=_diag_request_hint(exc),
            )
            if not isinstance(exc, (asyncio.CancelledError, KeyboardInterrupt)):
                logger.exception("DIAG traceback for %s", fn_name)
            raise
        else:
            log_diag(level, "function_call_complete", function=fn_name,
                     elapsed_seconds=round(time.monotonic() - started, 3),
                     result=_diag_result_summary(result))
            return result
        finally:
            for var, token in reversed(tokens):
                with contextlib.suppress(Exception):
                    var.reset(token)
    return wrapped


def _install_diagnostic_wrappers():
    async_names = (
        "ensure_connection",
        "check_account_session",
        "refresh_account_statuses",
        "ensure_accounts_usable",
        "forward_batch_safe",
        "run_with_stall_watchdog",
        "wait_out_flood",
        "download_resumable",
        "upload_resumable",
        "run_relay_pipeline",
        "find_recent_destination_match",
        "verify_transfer_pair",
        "reconcile_progress_against_destination",
        "refresh_all_channel_permissions",
        "discover_roles",
        "execute_backup_flow",
        "main_dashboard",
    )
    for name in async_names:
        function = globals().get(name)
        if function is not None and inspect.iscoroutinefunction(function) and not getattr(function, "_diag_wrapped", False):
            wrapped = _make_async_diagnostic_wrapper(function)
            wrapped._diag_wrapped = True
            globals()[name] = wrapped
            log_diag(logging.DEBUG, "diagnostic_wrapper_installed", function=name)

    # High-volume transfer-record updates are logged at DEBUG with full safe IDs.
    function = globals().get("_upsert_transfer_record")
    if function is not None and not getattr(function, "_diag_wrapped", False):
        import functools
        @functools.wraps(function)
        def transfer_record_wrapper(*args, **kwargs):
            started = time.monotonic()
            bound = _diag_arguments(function, args, kwargs)
            try:
                result = function(*args, **kwargs)
            except Exception as exc:
                log_diag(logging.ERROR, "transfer_record_write_exception", arguments=bound,
                         exception_type=type(exc).__name__, exception_message=str(exc),
                         elapsed_seconds=round(time.monotonic() - started, 4))
                logger.exception("Transfer record DB write failed")
                raise
            log_diag(logging.DEBUG, "transfer_record_write_call_complete", arguments=bound,
                     elapsed_seconds=round(time.monotonic() - started, 4))
            return result
        transfer_record_wrapper._diag_wrapped = True
        globals()["_upsert_transfer_record"] = transfer_record_wrapper

    # DB sync is called after many messages; log only forced syncs, actual syncs, and errors.
    function = globals().get("sync_database_to_drive")
    if function is not None and not getattr(function, "_diag_wrapped", False):
        import functools
        @functools.wraps(function)
        def sync_wrapper(*args, **kwargs):
            force = bool(kwargs.get("force", args[0] if args else False))
            before = time.monotonic()
            try:
                result = function(*args, **kwargs)
            except Exception as exc:
                log_diag(logging.ERROR, "drive_db_sync_exception", force=force,
                         exception_type=type(exc).__name__, exception_message=str(exc),
                         elapsed_seconds=round(time.monotonic() - before, 3))
                logger.exception("Drive DB sync wrapper caught exception")
                raise
            elapsed = time.monotonic() - before
            if force or elapsed >= 0.10:
                log_diag(logging.DEBUG, "drive_db_sync_call_complete", force=force,
                         elapsed_seconds=round(elapsed, 3),
                         local_db_bytes=LOCAL_DB_PATH.stat().st_size if LOCAL_DB_PATH.exists() else 0,
                         drive_db_bytes=DRIVE_DB_PATH.stat().st_size if DRIVE_DB_PATH.exists() else 0)
            return result
        sync_wrapper._diag_wrapped = True
        globals()["sync_database_to_drive"] = sync_wrapper

    log_diag(logging.INFO, "diagnostic_wrappers_ready", wrapped_async_functions=list(async_names))


_install_diagnostic_wrappers()

if __name__ == "__main__":
    log_diag(logging.INFO, "application_entrypoint", version=VERSION, run_id=_DIAG_RUN_ID)
    try:
        run_main()
    except BaseException as _fatal_main_error:
        log_diag(logging.CRITICAL, "application_fatal_exception",
                 exception_type=type(_fatal_main_error).__name__,
                 exception_message=str(_fatal_main_error),
                 request_hint=_diag_request_hint(_fatal_main_error))
        logger.exception("Fatal exception escaping run_main")
        raise
    finally:
        log_diag(logging.INFO, "application_exit", version=VERSION)