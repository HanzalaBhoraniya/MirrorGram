import sys
import subprocess

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

if sys.version_info < (3, 10):
    raise SystemExit("Python 3.10+ is required.")

# ---------------- DEPENDENCY CHECK ----------------
REQUIRED_PACKAGES = {
    "telethon": "telethon",
    "nest_asyncio": "nest_asyncio",
    "reportlab": "reportlab",
    "Pillow": "Pillow",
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

from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.platypus import Image as RLImage, PageBreak, Paragraph, SimpleDocTemplate, Spacer

import nest_asyncio
from telethon import TelegramClient, utils as tl_utils
from telethon.tl.functions.channels import (
    CreateChannelRequest,
    EditAdminRequest,
    InviteToChannelRequest,
)
from telethon.tl.types import ChatAdminRights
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


class UploadFailoverRequested(RuntimeError):
    """Abort an in-progress upload cleanly so the same local file can restart on another account."""

    def __init__(self, requested_seconds: int, recent_count: int):
        self.requested_seconds = max(1, int(requested_seconds or 1))
        self.seconds = self.requested_seconds  # compatible with flood_seconds()
        self.recent_count = int(recent_count)
        super().__init__(
            f"Uploader failover requested after {self.recent_count} upload FloodWaits "
            f"within {UPLOAD_FAILOVER_WINDOW_SECONDS:.0f}s"
        )

# ================================================================
# TELEGRAM UNIVERSAL SUITE v14.0 ELITE MERGED
# SMART-ROLES / AUTO-SELECT / PROTECTED-CHANNEL RELAY
# ================================================================

VERSION = "18.0 DYNAMIC REBRANDING, WATERMARKING & TURBO RELAY"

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

# ---------------- LIST CHANNEL INDEXING CONFIGURATION ----------------
STRICT_PHOTOS_ONLY = True      # When True, only native photos (msg.photo) are indexed in list channels (ignores documents)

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
UPLOAD_WORKERS = 4             # Turbo multi-part upload workers for large media
RELAY_QUEUE_SIZE = 2           # Bounded producer/consumer queue: overlap next download with current upload
RELAY_PREFETCH_LOOKAHEAD_IDS = 5  # Bounded lookahead for upcoming protected media
RELAY_PREFETCH_MIN_BYTES = 2 * 1024 * 1024  # Prefetch threshold (2 MB) to maximize download/upload concurrency
FLOOD_PAD = 3.0                # Buffer after Telegram's requested FloodWait
RELAY_SEND_DELAY = (0.8, 1.5)  # Human pacing between sequential relay uploads

# Adaptive destination-uploader failover. This does NOT bypass an account's FloodWait:
# that account is put aside for a rest period and is not used while cooling down.
UPLOAD_FAILOVER_ENABLED = True
UPLOAD_FAILOVER_AFTER_FLOODS = 3             # 3 waits from the same account within the window
UPLOAD_FAILOVER_WINDOW_SECONDS = 120.0       # consecutive-ish upload waits window
UPLOAD_FAILOVER_REST_SECONDS = 180.0         # minimum rest before that account is tried again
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
DESTINATION_PREFLIGHT_LOOKBACK = 200  # Check recent destination posts before retrying a relay upload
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
RESOURCES_DIR = BASE_DIR / "Resources"
PDF_DIR = RESOURCES_DIR / "PDFs"
THUMBNAILS_DIR = RESOURCES_DIR / "Thumbnails"
DEFAULT_THUMBNAIL_PATH = THUMBNAILS_DIR / "cover.jpg"
REBRAND_RULES_FILE = RESOURCES_DIR / "rebrand_rules.json"
LOG_PATH = BASE_DIR / "backup.log"

for _p in (BASE_DIR, DRIVE_SESSIONS_DIR, LOCAL_DB_DIR, TEMP_FOLDER, DB_BACKUP_DIR, RESOURCES_DIR, PDF_DIR):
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


# Resolve output mode BEFORE the first diagnostic event uses these values.
# Colab/Jupyter captured output is not a normal terminal even when isatty()
# happens to return True, so explicitly disable cursor redraw in notebooks.
_NOTEBOOK_CAPTURE = bool(
    any(os.environ.get(key) for key in (
        "COLAB_RELEASE_TAG", "COLAB_BACKEND_VERSION", "JPY_PARENT_PID",
        "IPYTHONENABLE", "JUPYTERHUB_USER",
    ))
    or "google.colab" in sys.modules
    or "ipykernel" in sys.modules
    or Path("/content").exists()
)
try:
    LIVE_CURSOR_UPDATES = bool(sys.stdout.isatty()) and not _NOTEBOOK_CAPTURE
except Exception:
    LIVE_CURSOR_UPDATES = False
NON_TTY_PROGRESS_INTERVAL = 5.0
NON_TTY_STATUS_WIDTH = 420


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
    adaptive_upload_failover=UPLOAD_FAILOVER_ENABLED,
    upload_failover_after_floods=UPLOAD_FAILOVER_AFTER_FLOODS,
    upload_failover_window_seconds=UPLOAD_FAILOVER_WINDOW_SECONDS,
    upload_failover_rest_seconds=UPLOAD_FAILOVER_REST_SECONDS,
    live_cursor_updates=LIVE_CURSOR_UPDATES,
    non_tty_progress_interval_seconds=NON_TTY_PROGRESS_INTERVAL,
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



# ================================================================
# FEATURE 18: VIDEO REBRANDING, DYNAMIC WATERMARKING & CAPTION REWRITER
# ================================================================
_CACHED_REBRAND_RULES = None
_REBRAND_RULES_MTIME = 0
_THUMBNAIL_CACHE = {}  # (client_id, thumb_path, mtime) -> InputFile


def load_rebrand_rules() -> dict:
    """
    Loads rebrand_rules.json from TelegramBackup/Resources/rebrand_rules.json.
    Automatically generates a default template if the file does not exist.
    """
    global _CACHED_REBRAND_RULES, _REBRAND_RULES_MTIME
    try:
        RESOURCES_DIR.mkdir(parents=True, exist_ok=True)
        THUMBNAILS_DIR.mkdir(parents=True, exist_ok=True)

        if not REBRAND_RULES_FILE.exists():
            default_rules = {
                "enabled": False,
                "thumbnail_mode": 1,
                "thumbnail_path": "Resources/Thumbnails/cover.jpg",
                "strip_all_unlisted_links": False,
                "username_replacements": {
                    "@old_handle_1": "@new_brand",
                    "@old_handle_2": "@new_brand",
                    "@spam_channel": ""
                },
                "link_replacements": {
                    "https://t.me/old_invite": "https://t.me/new_invite",
                    "https://advertiser.com": ""
                },
                "clean_orphan_labels": True,
                "custom_footer": "\n\n📢 Official Backup: @new_brand"
            }
            with open(REBRAND_RULES_FILE, "w", encoding="utf-8") as f:
                json.dump(default_rules, f, indent=2, ensure_ascii=False)
            _CACHED_REBRAND_RULES = default_rules
            return default_rules

        mtime = REBRAND_RULES_FILE.stat().st_mtime
        if _CACHED_REBRAND_RULES is not None and mtime == _REBRAND_RULES_MTIME:
            return _CACHED_REBRAND_RULES

        with open(REBRAND_RULES_FILE, "r", encoding="utf-8") as f:
            rules = json.load(f)
            _CACHED_REBRAND_RULES = rules
            _REBRAND_RULES_MTIME = mtime
            return rules
    except Exception as exc:
        logger.warning("Error loading rebrand_rules.json: %s", exc)
        return {"enabled": False, "thumbnail_mode": 0}


def save_rebrand_rules(rules: dict):
    """Saves rules dict back to rebrand_rules.json."""
    global _CACHED_REBRAND_RULES, _REBRAND_RULES_MTIME
    try:
        RESOURCES_DIR.mkdir(parents=True, exist_ok=True)
        with open(REBRAND_RULES_FILE, "w", encoding="utf-8") as f:
            json.dump(rules, f, indent=2, ensure_ascii=False)
        _CACHED_REBRAND_RULES = rules
        _REBRAND_RULES_MTIME = REBRAND_RULES_FILE.stat().st_mtime
        sync_database_to_drive(force=True)
    except Exception as exc:
        logger.warning("Error saving rebrand_rules.json: %s", exc)


def has_rebrand_changes(raw_text: str | None, rules: dict | None = None) -> bool:
    """Returns True if the caption text will be changed by active rebranding rules."""
    if rules is None:
        rules = load_rebrand_rules()
    if not rules or not rules.get("enabled"):
        return False
    if not raw_text:
        return bool((rules.get("custom_footer") or "").strip())
    if (rules.get("custom_footer") or "").strip():
        return True
    for old_u in rules.get("username_replacements", {}):
        if old_u and re.search(re.escape(old_u), raw_text, re.I):
            return True
    for old_l in rules.get("link_replacements", {}):
        if old_l and re.search(re.escape(old_l), raw_text, re.I):
            return True
    return False


def rebrand_caption(raw_text: str, entities: list | None, rules: dict | None = None) -> tuple[str, list]:
    """
    Entity-safe caption rewriter. Unparses formatting to HTML, executes case-insensitive
    replacements, strips orphan labels, appends custom footer, enforces 1,024-character
    Telegram media caption ceiling, and re-parses with Telethon HTML parser to prevent
    byte-offset corruption.
    """
    if rules is None:
        rules = load_rebrand_rules()
    if not rules or not rules.get("enabled"):
        return raw_text, entities

    text_to_process = raw_text or ""
    try:
        from telethon.extensions import html as tl_html

        if entities:
            try:
                formatted = tl_html.unparse(text_to_process, entities)
            except Exception:
                formatted = text_to_process
        else:
            formatted = text_to_process

        # Username replacements (case-insensitive)
        for old_u, new_u in rules.get("username_replacements", {}).items():
            if not old_u:
                continue
            formatted = re.sub(re.escape(old_u), new_u, formatted, flags=re.IGNORECASE)

        # Link replacements (case-insensitive)
        for old_l, new_l in rules.get("link_replacements", {}).items():
            if not old_l:
                continue
            formatted = re.sub(re.escape(old_l), new_l, formatted, flags=re.IGNORECASE)

        # Strip unlisted links if enabled
        if rules.get("strip_all_unlisted_links"):
            known_links = {l.lower() for l in rules.get("link_replacements", {}).keys()}
            def _strip_unlisted(m):
                u = m.group(0)
                return u if u.lower() in known_links else ""
            formatted = re.sub(r"https?://[^\s<>'\"]+", _strip_unlisted, formatted, flags=re.IGNORECASE)

        # Clean dangling orphan labels (e.g. "Join:", "Link:") left behind by deleted links
        if rules.get("clean_orphan_labels"):
            formatted = re.sub(r'(?im)^[ \t]*(?:join|link|channel|telegram|sponsored|official)[ \t]*(?:our|by)?[ \t]*(?:group|channel)?[ \t]*:[ \t]*$', '', formatted)
            formatted = re.sub(r'\n{3,}', '\n\n', formatted).strip()

        # Custom Footer injection
        footer = (rules.get("custom_footer") or "").strip()
        if footer and footer not in formatted:
            formatted = (formatted + "\n\n" + footer) if formatted else footer

        # Re-parse into clean text and aligned entities
        try:
            new_text, new_entities = tl_html.parse(formatted)
        except Exception:
            new_text, new_entities = formatted, None

        # Enforce Telegram caption length ceiling (1,024 characters)
        if len(new_text) > 1024:
            if footer:
                max_body = max(50, 1024 - len(footer) - 5)
                new_text = new_text[:max_body].rstrip() + "...\n\n" + footer
            else:
                new_text = new_text[:1021].rstrip() + "..."
            new_entities = None

        return new_text, new_entities

    except Exception as exc:
        logger.debug("rebrand_caption error: %s", exc)
        return raw_text, entities


async def get_cached_thumbnail_handle(client, thumb_path_str: str | None):
    """
    Uploads custom thumbnail cover.jpg once per client connection session,
    caching the InputFile handle in memory to avoid repetitive uploads across thousands of videos.
    """
    if not thumb_path_str:
        return None
    p = Path(thumb_path_str)
    if not p.is_absolute():
        p = BASE_DIR / p

    if not p.exists() or not p.is_file():
        return None

    try:
        mtime = p.stat().st_mtime
    except OSError:
        mtime = 0

    client_id = id(client)
    cache_key = (client_id, str(p.resolve()), mtime)
    if cache_key in _THUMBNAIL_CACHE:
        return _THUMBNAIL_CACHE[cache_key]

    try:
        uploaded_thumb = await client.upload_file(str(p))
        if uploaded_thumb:
            _THUMBNAIL_CACHE[cache_key] = uploaded_thumb
            log_diag(logging.INFO, "custom_thumbnail_cached", thumb_path=str(p), client_id=client_id)
            return uploaded_thumb
    except Exception as exc:
        logger.warning("Could not upload/cache custom thumbnail %s: %s", p, exc)
    return None


def prepare_text(msg, rules: dict | None = None):
    raw = msg.raw_text or ""
    cleaned = sanitize_caption(raw)
    entities = None
    if cleaned and cleaned == raw and msg.entities and entities_are_clean(msg.entities):
        entities = msg.entities

    if rules is None:
        rules = load_rebrand_rules()
    if rules and rules.get("enabled"):
        cleaned, entities = rebrand_caption(cleaned, entities, rules)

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


def record_upload_flood_event(history: list[float], exc) -> int:
    """Count this uploader's FloodWaits inside the configured sliding time window."""
    now = time.monotonic()
    cutoff = now - float(UPLOAD_FAILOVER_WINDOW_SECONDS)
    history[:] = [stamp for stamp in history if stamp >= cutoff]
    history.append(now)
    return len(history)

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

        # Protected Wall Tracking & Real-Time Counters
        self.prot_done = 0
        self.prot_total = 0
        self.wall_done = 0
        self.wall_total = 0
        self.wall_active = False
        self.prot_scan_done = False

        self._digest_at = now
        self._stall_stamp = None
        self._stall_done = set()
        self._rendered_line_count = 0
        self._last_non_tty_render = 0.0

    def bump(self, key, n=1):
        self.c[key] = self.c.get(key, 0) + n

    def touch(self):
        self.last_progress = time.monotonic()

    def scan(self, msg_id):
        self.cur_id = msg_id
        self.c["scanned"] = self.c.get("scanned", 0) + 1

    def event(self, text):
        self.touch()

    def set_wall(self, count: int):
        self.wall_active = True
        self.wall_total = max(1, int(count or 1))
        self.wall_done = 0
        self.touch()
        self.render()

    def clear_wall(self):
        self.wall_active = False
        self.wall_done = 0
        self.wall_total = 0
        self.touch()
        self.render()

    def bump_protected(self, n: int = 1):
        self.prot_done += n
        if self.wall_active:
            self.wall_done += n
        if self.prot_done > self.prot_total:
            self.prot_total = self.prot_done
        if self.wall_active and self.wall_done > self.wall_total:
            self.wall_total = self.wall_done
        self.touch()
        self.render()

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
            # In Colab/Jupyter subprocess output, redraw every second creates a
            # permanent line per tick and can freeze the notebook after thousands
            # of progress lines. Keep internal heartbeat timing, but emit at most
            # one compact status line every NON_TTY_PROGRESS_INTERVAL seconds.
            if not LIVE_CURSOR_UPDATES:
                if now - self._last_non_tty_render < NON_TTY_PROGRESS_INTERVAL:
                    return
                self._last_non_tty_render = now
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

            # Integrated Live Protected Counter & Wall Progress Display
            if self.wall_active and self.wall_total > 0:
                w_done = self.wall_done
                w_tot = max(self.wall_total, w_done)
                w_rem = max(0, w_tot - w_done)
                w_pct = min(100.0, (w_done / w_tot * 100.0) if w_tot else 100.0)
                scan_flag = "" if self.prot_scan_done else "+"
                parts.append(f"🔒 Wall: {w_done:,}/{w_tot:,}{scan_flag} ({w_pct:.1f}% · {w_rem:,} left)")
            elif self.prot_total > 0 or self.prot_done > 0:
                p_done = self.prot_done
                p_tot = max(self.prot_total, p_done)
                p_rem = max(0, p_tot - p_done)
                p_pct = min(100.0, (p_done / p_tot * 100.0) if p_tot else 100.0)
                scan_flag = "" if self.prot_scan_done else "+"
                parts.append(f"🔒 Protected: {p_done:,}/{p_tot:,}{scan_flag} ({p_pct:.1f}% · {p_rem:,} left)")

            if c.get("floods"):
                parts.append(f"floods {c['floods']}")

            lines = [" │ ".join(parts)]
            # Keep download and upload details in the same physical output record
            # in captured-output mode. This avoids flooding Colab with a multi-line
            # ANSI block that its renderer cannot reliably overwrite.
            lines.extend(transfer_rows)
            if not LIVE_CURSOR_UPDATES:
                status_line = " │ ".join(part.strip() for part in lines if part.strip())
                if len(status_line) > NON_TTY_STATUS_WIDTH:
                    status_line = status_line[:NON_TTY_STATUS_WIDTH - 1] + "…"
                _builtin_print(status_line, flush=True)
                self.line_visible = False
                self._rendered_line_count = 0
                return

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
            if self.wall_active and self.wall_total > 0:
                line += f" · protected wall {self.wall_done:,}/{self.wall_total:,}"
            elif self.prot_total > 0 or self.prot_done > 0:
                line += f" · protected {self.prot_done:,}/{self.prot_total:,}"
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
        print(f" Protected Files Completed : {self.prot_done:,}")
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
            is_completed INTEGER NOT NULL DEFAULT 0,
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

            conn.execute("CREATE INDEX IF NOT EXISTS idx_transfer_lookup ON transfer_history (source_id, dest_id, status);")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_transfer_method ON transfer_history (source_id, dest_id, method);")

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
            self._ensure_column(conn, "channels", "is_completed", "INTEGER NOT NULL DEFAULT 0")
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

    def set_channel_completed(self, channel_id: int, channel_type: str = "destination", is_completed: int = 1):
        with self.connect() as conn:
            conn.execute(
                "UPDATE channels SET is_completed=?, updated_at=? WHERE channel_id=? AND channel_type=?",
                (int(is_completed), time.time(), int(channel_id), channel_type),
            )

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

    def load_indexed_albums(self, source_id: int, dest_id: int) -> set[int]:
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT detail FROM transfer_history
                WHERE source_id=? AND dest_id=?
                  AND (detail LIKE 'album:%' OR detail LIKE '%|album:%' OR detail LIKE 'album_duplicate:%')
                """,
                (int(source_id), int(dest_id)),
            ).fetchall()
            albums = set()
            for r in rows:
                val = r[0] or ""
                for part in val.split("|"):
                    if part.startswith("album:"):
                        with contextlib.suppress(ValueError):
                            albums.add(int(part.split(":", 1)[1]))
                    elif part.startswith("album_duplicate:"):
                        with contextlib.suppress(ValueError):
                            albums.add(int(part.split(":", 1)[1]))
            return albums

    def clear_progress(self, source_id: int, dest_id: int):
        with self.connect() as conn:
            conn.execute("DELETE FROM transfer_history WHERE source_id=? AND dest_id=?", (int(source_id), int(dest_id)))
            conn.execute("DELETE FROM cursors WHERE source_id=? AND dest_id=?", (int(source_id), int(dest_id)))

    def count_completed_protected(self, source_id: int, dest_id: int) -> int:
        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT COUNT(*) FROM transfer_history
                WHERE source_id=? AND dest_id=? AND status='completed' AND (method='relay' OR method LIKE '%relay%')
                """,
                (int(source_id), int(dest_id)),
            ).fetchone()
            return int(row[0]) if row else 0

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
    """Update live transfer progress with recent and average throughput."""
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

    # The sample speed is deliberately short-window and may briefly dip to 0.2 MB/s.
    # Track average speed since this transfer/file began as a separate indicator.
    raw_name = tracker.get("file_name") or tracker.get("filename") or ""
    progress_key = (str(label or "Transfer"), tracker.get("message_id"), str(raw_name))
    if tracker.get("_average_speed_key") != progress_key:
        tracker["_average_speed_key"] = progress_key
        tracker["_average_speed_started_at"] = now
        tracker["_average_speed_start_bytes"] = done
    average_started = float(tracker.get("_average_speed_started_at", now) or now)
    average_base = int(tracker.get("_average_speed_start_bytes", done) or 0)
    average_elapsed = max(now - average_started, 1e-6)
    average_bytes = max(0, done - average_base)
    average_speed = average_bytes / average_elapsed / (1024 * 1024)

    tracker["bytes_done"] = done
    tracker["bytes_total"] = total
    tracker["speed_mib_s"] = speed
    tracker["average_speed_mib_s"] = average_speed
    tracker["last"] = now
    tracker["byte_progress"] = now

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
    tracker["status"] = (
        f"{title} · {progress} · {speed:.1f} MB/s now · {average_speed:.1f} MB/s avg"
    )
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
    tracker["_average_speed_key"] = (str(label or "Transfer"), tracker.get("message_id"), str(name))
    tracker["_average_speed_started_at"] = tracker["_speed_sample_time"]
    tracker["_average_speed_start_bytes"] = tracker["bytes_done"]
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



async def upload_resumable(
    client, path, tracker: dict, label: str, state: dict,
    failover_after_floods: int = 0,
    flood_history: list[float] | None = None,
):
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
        recent_upload_floods = (
            record_upload_flood_event(flood_history, exc)
            if flood_history is not None else 0
        )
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
            recent_upload_floods=recent_upload_floods,
            failover_threshold=failover_after_floods,
        )
        if failover_after_floods > 0 and recent_upload_floods >= failover_after_floods:
            # Abort this account's partial-file session. Caller clears its part state/handle
            # and restarts the same local file under the alternate account.
            raise UploadFailoverRequested(asked, recent_upload_floods)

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


# ================================================================
# TURBO DESTINATION CACHING & PROTECTED SCANNER
# ================================================================
_DEST_MESSAGES_CACHE: dict[int, tuple[float, list]] = {}
DEST_CACHE_TTL = 15.0


def _dest_cache_key(peer) -> int:
    return getattr(peer, "channel_id", None) or getattr(peer, "user_id", None) or getattr(peer, "id", None) or id(peer)


async def _get_cached_dest_messages(client, dest_peer, limit: int = 100, force_refresh: bool = False) -> list:
    key = _dest_cache_key(dest_peer)
    now = time.monotonic()
    cached = _DEST_MESSAGES_CACHE.get(key)
    if not force_refresh and cached and (now - cached[0] < DEST_CACHE_TTL) and len(cached[1]) >= min(limit, 50):
        return cached[1][:limit]

    raw = await asyncio.wait_for(
        client.get_messages(dest_peer, limit=max(1, int(limit))),
        timeout=REQUEST_TIMEOUT,
    )
    msgs = list(raw) if isinstance(raw, (list, tuple)) else ([raw] if raw else [])
    _DEST_MESSAGES_CACHE[key] = (now, msgs)
    return msgs


def _record_sent_dest_message(dest_peer, msg):
    if msg is None:
        return
    key = _dest_cache_key(dest_peer)
    now = time.monotonic()
    cached = _DEST_MESSAGES_CACHE.get(key)
    if cached:
        stamp, msgs = cached
        if not any(getattr(m, "id", None) == getattr(msg, "id", None) for m in msgs):
            _DEST_MESSAGES_CACHE[key] = (now, [msg] + msgs[:250])
    else:
        _DEST_MESSAGES_CACHE[key] = (now, [msg])


async def scan_protected_ahead(client, peer, start_offset: int, done_set: set):
    """Background task to discover and count protected messages ahead without blocking the main backup loop."""
    live.prot_scan_done = False
    scanned_ahead = 0
    in_wall = False
    try:
        try:
            entity = await client.get_entity(peer)
            if getattr(entity, "noforwards", False):
                if live.overall_total is not None and live.overall_total > 0:
                    live.prot_total = max(live.prot_total, live.overall_total)
                live.prot_scan_done = True
                return
        except Exception:
            pass

        async for m in client.iter_messages(peer, offset_id=start_offset, reverse=True):
            if m is None or getattr(m, "action", None) is not None or m.id in done_set:
                continue

            is_prot = bool(getattr(m, "noforwards", False))
            if is_prot:
                live.prot_total += 1
                if scanned_ahead == 0 or in_wall:
                    in_wall = True
                    live.wall_total += 1
            else:
                if in_wall:
                    in_wall = False

            scanned_ahead += 1
            if scanned_ahead % 100 == 0:
                await asyncio.sleep(0.05)
    except Exception as exc:
        logger.debug("Background protected scanner finished or stopped: %s", exc)
    finally:
        live.prot_scan_done = True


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
    upload_failover_routes: list[dict] | None = None,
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

    upload_routes = [{
        "client": relay_client,
        "peer": relay_dest_peer,
        "phone": getattr(relay_client, "_oai_account_phone", None),
        "label": f"preferred uploader",
        "flood_times": [],
        "cooldown_until": 0.0,
    }]
    if UPLOAD_FAILOVER_ENABLED:
        for spec in (upload_failover_routes or []):
            if not isinstance(spec, dict) or spec.get("client") is None or spec.get("peer") is None:
                continue
            client = spec["client"]
            phone = spec.get("phone") or getattr(client, "_oai_account_phone", None)
            if client is relay_client or (phone and phone == upload_routes[0]["phone"]):
                continue
            if any(r.get("phone") == phone for r in upload_routes):
                continue
            upload_routes.append({
                "client": client,
                "peer": spec["peer"],
                "phone": phone,
                "label": spec.get("label") or str(phone or "standby uploader"),
                "flood_times": [],
                "cooldown_until": 0.0,
            })

    if len(upload_routes) > 1:
        log_diag(logging.INFO, "upload_failover_routes_ready",
                 route_labels=[r["label"] for r in upload_routes],
                 route_account_phones=[_diag_mask_phone(r.get("phone")) for r in upload_routes],
                 trigger_floods=UPLOAD_FAILOVER_AFTER_FLOODS,
                 trigger_window_seconds=UPLOAD_FAILOVER_WINDOW_SECONDS,
                 rest_seconds=UPLOAD_FAILOVER_REST_SECONDS)
        print(
            f"🛟 Adaptive upload failover enabled: {upload_routes[0]['label']} first; "
            f"standby {', '.join(r['label'] for r in upload_routes[1:])}. "
            f"Switch after {UPLOAD_FAILOVER_AFTER_FLOODS} upload FloodWaits in "
            f"{UPLOAD_FAILOVER_WINDOW_SECONDS:.0f}s; account rest ≥ {UPLOAD_FAILOVER_REST_SECONDS:.0f}s."
        )
    else:
        log_diag(logging.INFO, "upload_failover_unavailable",
                 reason="no independently verified standby upload route was supplied",
                 preferred_uploader=relay_client)

    async def choose_upload_route() -> int:
        """Prefer the configured uploader when rested; otherwise use a rested standby."""
        while True:
            now = time.monotonic()
            available = [i for i, route in enumerate(upload_routes)
                         if float(route.get("cooldown_until", 0.0) or 0.0) <= now]
            if available:
                return available[0]  # stable priority; primary resumes after its rest expires
            earliest = min(float(r.get("cooldown_until", 0.0) or 0.0) for r in upload_routes)
            wait_left = max(0.1, earliest - now)
            live.set_action(
                "⏳ all upload accounts are resting",
                hint=f"No uploader is used until its cooldown expires ({wait_left:.0f}s).",
                show=False, wait=wait_left,
            )
            await asyncio.sleep(min(1.0, wait_left))

    async def cool_down_upload_route(route: dict, exc, message_id: int, recent_count: int):
        requested = flood_seconds(exc)
        rest = max(float(UPLOAD_FAILOVER_REST_SECONDS), requested + FLOOD_PAD)
        until = time.monotonic() + rest
        route["cooldown_until"] = max(float(route.get("cooldown_until", 0.0) or 0.0), until)
        log_diag(
            logging.WARNING, "adaptive_upload_failover_route_cooled",
            source_id=source_id, destination_id=dest_id, message_id=message_id,
            uploader=route["client"], account_phone=_diag_mask_phone(route.get("phone")),
            recent_upload_floods=recent_count, flood_window_seconds=UPLOAD_FAILOVER_WINDOW_SECONDS,
            requested_flood_seconds=requested, rest_seconds=rest,
            cooldown_until_monotonic=route["cooldown_until"],
            decision="stop_using_this_uploader_during_cooldown_and_restart_current_local_file_elsewhere",
        )
        print(
            f"\n⚠️ {route['label']} hit {recent_count} upload FloodWaits within "
            f"{UPLOAD_FAILOVER_WINDOW_SECONDS:.0f}s. Pausing this account's uploads for "
            f"at least {rest:.0f}s; the current local file will restart on another verified uploader."
        , force=True)

    async def maybe_failover_after_flood(route: dict, exc, message_id: int) -> bool:
        if len(upload_routes) < 2:
            return False
        count = record_upload_flood_event(route["flood_times"], exc)
        log_diag(logging.WARNING, "upload_flood_wait_counted_for_failover",
                 source_id=source_id, destination_id=dest_id, message_id=message_id,
                 uploader=route["client"], recent_count=count,
                 window_seconds=UPLOAD_FAILOVER_WINDOW_SECONDS,
                 threshold=UPLOAD_FAILOVER_AFTER_FLOODS)
        if count < UPLOAD_FAILOVER_AFTER_FLOODS:
            return False
        await cool_down_upload_route(route, exc, message_id, count)
        return True

    def reset_upload_attempt(item: dict, tracker: dict):
        # The local download is preserved; only this account's partial upload session is reset.
        item.pop("handle", None)
        item.pop("random_id", None)
        item["upload_state"] = {}
        tracker["status"] = ""
        tracker["flood_wait_until"] = 0.0
        tracker["bytes_done"] = 0
        tracker["speed_mib_s"] = 0.0
        tracker["_speed_sample_time"] = time.monotonic()
        tracker["_speed_sample_bytes"] = 0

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
                message_route_index = await choose_upload_route()
                upload_route = upload_routes[message_route_index]
                upload_client = upload_route["client"]
                upload_peer = upload_route["peer"]
                ul["_client"] = upload_client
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
                         destination_id=dest_id, uploader=upload_client)
                status, detail = "completed", "relay_transfer"
                attempt = 0

                while True:
                    upload_route = upload_routes[message_route_index]
                    upload_client = upload_route["client"]
                    upload_peer = upload_route["peer"]
                    ul["_client"] = upload_client
                    try:
                        await ensure_connection(upload_client)
                        up_started = time.monotonic()
                        existing_copy, existing_count, existing_kind = await find_recent_destination_copy(
                            upload_client, upload_peer, msg,
                            source_id=source_id, dest_id=dest_id,
                        )
                        was_preexisting = existing_copy is not None
                        if was_preexisting:
                            status = "completed"
                            detail = (
                                f"Destination preflight found existing copy before upload; "
                                f"skipped duplicate upload ({existing_count} match(es), {existing_kind})."
                            )
                            send_result = existing_copy
                            log_diag(logging.WARNING, "relay_upload_preflight_existing_copy",
                                     source_id=source_id, destination_id=dest_id,
                                     source_message_id=msg.id, destination_message_id=existing_copy.id,
                                     matching_candidates=existing_count, match_kind=existing_kind,
                                     decision="skip_upload_and_reconcile_database", uploader=upload_client)
                        else:
                            cleaned, entities = prepare_text(msg)
                            send_result = None

                        if was_preexisting:
                            # Join the same destination verification/history/cursor path as a new upload.
                            pass
                        elif item["type"] == "text":
                            if not cleaned:
                                status, detail = "skipped_empty", "Empty after sanitization"
                            else:
                                print(f"[Relay] {tag}Sending text Msg {msg.id} to destination...")
                                send_result = await upload_client.send_message(
                                    upload_peer, cleaned, parse_mode=None, formatting_entities=entities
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
                                          "(normally resumable; repeated FloodWaits can restart safely on a verified standby account)",
                                          force=True)
                                    item["handle"] = await upload_resumable(
                                        upload_client, item_path, ul, label,
                                        item.setdefault("upload_state", {}),
                                        failover_after_floods=(UPLOAD_FAILOVER_AFTER_FLOODS if len(upload_routes) > 1 else 0),
                                        flood_history=(upload_route["flood_times"] if len(upload_routes) > 1 else None),
                                    )
                                r_rules = load_rebrand_rules()
                                r_thumb = None
                                if r_rules.get("enabled") and r_rules.get("thumbnail_mode") in (1, 2) and bool(getattr(msg, "video", None)):
                                    r_thumb = await get_cached_thumbnail_handle(upload_client, r_rules.get("thumbnail_path"))
                                media = tl_types.InputMediaUploadedDocument(
                                    file=item["handle"],
                                    mime_type=doc.mime_type or "application/octet-stream",
                                    attributes=list(doc.attributes or []),
                                    thumb=r_thumb,
                                )
                                # Same random_id on every retry => Telegram never sends it twice.
                                random_id = item.setdefault("random_id", random.getrandbits(63))
                                ul["status"] = f"{label} [{ul.get('file_name') or 'file'}] · 100.0% · {ul.get('bytes_total', 0) / (1024 * 1024):.1f}/{ul.get('bytes_total', 0) / (1024 * 1024):.1f} MB · sending to destination"
                                ul["last"] = time.monotonic()
                                send_result = await asyncio.wait_for(
                                    upload_client(
                                        SendMediaRequest(
                                            peer=upload_peer,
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
                                r_rules = load_rebrand_rules()
                                r_thumb = None
                                if r_rules.get("enabled") and r_rules.get("thumbnail_mode") in (1, 2) and bool(getattr(msg, "video", None)):
                                    r_thumb = await get_cached_thumbnail_handle(upload_client, r_rules.get("thumbnail_path"))
                                send_result = await run_with_stall_watchdog(
                                    lambda: upload_client.send_file(
                                        upload_peer,
                                        item_path,
                                        caption=cleaned or None,
                                        parse_mode=None,
                                        formatting_entities=entities,
                                        thumb=r_thumb,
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
                                    upload_client, upload_peer, msg,
                                    limit=min(50, AUDIT_LOOKBACK_DEST),
                                    minimum_timestamp=up_started - 5,
                                )
                            if sent_msg is None:
                                _upsert_transfer_record(
                                    source_id, dest_id, msg.id, "uncertain",
                                    "Relay upload returned but destination verification failed.",
                                    method="relay", account_phone=getattr(upload_client, "_oai_account_phone", None),
                                    source_fingerprint=message_fingerprint(msg),
                                )
                                stop_signal.set()
                                abort_upload.set()
                                break
                            _upsert_transfer_record(
                                source_id, dest_id, msg.id, "completed", detail,
                                dest_msg_id=int(sent_msg.id), method="relay",
                                account_phone=getattr(upload_client, "_oai_account_phone", None),
                                source_fingerprint=message_fingerprint(msg),
                                dest_fingerprint=message_fingerprint(sent_msg), verified=True,
                            )
                        else:
                            db.mark_single(source_id, dest_id, msg.id, status, detail)
                        processed_set.add(msg.id)
                        live.bump_protected()
                        if sent_msg is not None:
                            _record_sent_dest_message(upload_peer, sent_msg)
                        log_diag(logging.INFO, "relay_upload_destination_verified_complete",
                                 message_id=msg.id, source_id=source_id, destination_id=dest_id,
                                 destination_message_id=getattr(sent_msg, "id", None),
                                 upload_elapsed_seconds=round(time.monotonic() - up_started, 3),
                                 file_size_bytes=ul.get("bytes_total"), status=status,
                                 verified=status == "completed", uploader=upload_client)
                        if status == "completed":
                            live.bump("already_done" if was_preexisting else "relayed")
                        else:
                            live.bump("skipped")
                        live.event(f"destination already has Msg {msg.id}" if was_preexisting else f"relayed Msg {msg.id}")
                        if only_ids is None and not lane:
                            resume_offset = max(resume_offset, msg.id)
                            db.set_cursor(source_id, dest_id, resume_offset)
                        sync_database_to_drive()
                        took = time.monotonic() - up_started
                        # Only uploads of 30s+ appear on screen; quick ones stay in backup.log.
                        if was_preexisting:
                            print(f"🛡️ {tag}Msg {msg.id}: destination copy verified (Msg {sent_msg.id}); skipped duplicate upload.")
                        else:
                            print(f"{'✔' if took >= 30 else '·'} {tag}Relayed Msg {msg.id} in {fmt_duration(took)}")
                        await asyncio.sleep(random.uniform(*RELAY_SEND_DELAY))
                        break

                    except UploadFailoverRequested as exc:
                        await cool_down_upload_route(upload_route, exc, int(msg.id), exc.recent_count)
                        reset_upload_attempt(item, ul)
                        attempt = 0
                        message_route_index = await choose_upload_route()
                        continue
                    except FLOOD_ERRORS as exc:
                        if await maybe_failover_after_flood(upload_route, exc, int(msg.id)):
                            reset_upload_attempt(item, ul)
                            attempt = 0
                            message_route_index = await choose_upload_route()
                            continue
                        await wait_out_flood(exc, ul, "Upload")  # same file/handle is retried afterwards

                    except FileNotFoundError as exc:
                        logger.error("%s", exc)
                        record_skip(msg.id, "skipped_no_file", str(exc))
                        break

                    except (ConnectionError, OSError, asyncio.TimeoutError, RPCError) as exc:
                        ul["status"] = ""
                        if isinstance(exc, RPCError) and getattr(exc, "seconds", 0):
                            if await maybe_failover_after_flood(upload_route, exc, int(msg.id)):
                                reset_upload_attempt(item, ul)
                                attempt = 0
                                message_route_index = await choose_upload_route()
                                continue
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
            message_route_index = await choose_upload_route()
            upload_route = upload_routes[message_route_index]
            upload_client = upload_route["client"]
            upload_peer = upload_route["peer"]
            ul["_client"] = upload_client
            log_diag(logging.INFO, "relay_upload_message_start", message_id=message.id,
                     source_id=source_id, destination_id=dest_id, file_path=file_path,
                     file_size_bytes=ul["bytes_total"], media_type=type(getattr(message, "media", None)).__name__,
                     uploader=upload_client, request_hint="SendMediaRequest or send_file")
            cleaned, entities = prepare_text(message)
            status, detail = "completed", "relay_transfer"
            attempt = 0
            item = {"type": "media" if file_path else "text", "msg": message, "path": file_path}

            while True:
                upload_route = upload_routes[message_route_index]
                upload_client = upload_route["client"]
                upload_peer = upload_route["peer"]
                ul["_client"] = upload_client
                try:
                    await ensure_connection(upload_client)
                    up_started = time.monotonic()
                    send_result = None
                    existing_copy, existing_count, existing_kind = await find_recent_destination_copy(
                        upload_client, upload_peer, message,
                        source_id=source_id, dest_id=dest_id,
                    )
                    was_preexisting = existing_copy is not None
                    if was_preexisting:
                        status = "completed"
                        detail = (
                            f"Destination preflight found existing copy before upload; "
                            f"skipped duplicate upload ({existing_count} match(es), {existing_kind})."
                        )
                        send_result = existing_copy
                        log_diag(logging.WARNING, "targeted_relay_preflight_existing_copy",
                                 source_id=source_id, destination_id=dest_id,
                                 source_message_id=message.id,
                                 destination_message_id=existing_copy.id,
                                 matching_candidates=existing_count, match_kind=existing_kind,
                                 decision="skip_upload_and_reconcile_database", uploader=upload_client)
                    else:
                        cleaned, entities = prepare_text(message)

                    if was_preexisting:
                        # Continue to the common verification/history-write path below.
                        pass
                    elif file_path is None:
                        if not cleaned:
                            status, detail = "skipped_empty", "Empty after sanitization"
                        else:
                            ul["status"] = f"↑ Msg {message.id} · sending text"
                            ul["last"] = time.monotonic()
                            send_result = await asyncio.wait_for(
                                upload_client.send_message(
                                    upload_peer,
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
                                upload_client,
                                file_path,
                                ul,
                                label,
                                item.setdefault("upload_state", {}),
                                failover_after_floods=(UPLOAD_FAILOVER_AFTER_FLOODS if len(upload_routes) > 1 else 0),
                                flood_history=(upload_route["flood_times"] if len(upload_routes) > 1 else None),
                            )
                            r_rules = load_rebrand_rules()
                            r_thumb = None
                            if r_rules.get("enabled") and r_rules.get("thumbnail_mode") in (1, 2) and bool(getattr(message, "video", None)):
                                r_thumb = await get_cached_thumbnail_handle(upload_client, r_rules.get("thumbnail_path"))
                            media = tl_types.InputMediaUploadedDocument(
                                file=handle,
                                mime_type=doc.mime_type or "application/octet-stream",
                                attributes=list(doc.attributes or []),
                                thumb=r_thumb,
                            )
                            random_id = item.setdefault("random_id", random.getrandbits(63))
                            ul["status"] = f"{label} [{ul.get('file_name') or 'file'}] · 100.0% · {ul.get('bytes_total', 0) / (1024 * 1024):.1f}/{ul.get('bytes_total', 0) / (1024 * 1024):.1f} MB · sending to destination"
                            ul["last"] = time.monotonic()
                            send_result = await asyncio.wait_for(
                                upload_client(
                                    SendMediaRequest(
                                        peer=upload_peer,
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
                            r_rules = load_rebrand_rules()
                            r_thumb = None
                            if r_rules.get("enabled") and r_rules.get("thumbnail_mode") in (1, 2) and bool(getattr(message, "video", None)):
                                r_thumb = await get_cached_thumbnail_handle(upload_client, r_rules.get("thumbnail_path"))
                            send_result = await run_with_stall_watchdog(
                                lambda: upload_client.send_file(
                                    upload_peer,
                                    file_path,
                                    caption=cleaned or None,
                                    parse_mode=None,
                                    formatting_entities=entities,
                                    thumb=r_thumb,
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
                                upload_client, upload_peer, message,
                                limit=min(50, AUDIT_LOOKBACK_DEST),
                                minimum_timestamp=up_started - 5,
                            )
                        if sent_msg is None:
                            _upsert_transfer_record(
                                source_id, dest_id, message.id, "uncertain",
                                "Targeted relay upload returned but destination verification failed.",
                                method="relay", account_phone=getattr(upload_client, "_oai_account_phone", None),
                                source_fingerprint=message_fingerprint(message),
                            )
                            raise RuntimeError(f"Targeted relay destination verification failed for Msg {message.id}")
                        _upsert_transfer_record(
                            source_id, dest_id, message.id, "completed", detail,
                            dest_msg_id=int(sent_msg.id), method="relay",
                            account_phone=getattr(upload_client, "_oai_account_phone", None),
                            source_fingerprint=message_fingerprint(message),
                            dest_fingerprint=message_fingerprint(sent_msg), verified=True,
                        )
                    else:
                        db.mark_single(source_id, dest_id, message.id, status, detail)
                    processed_set.add(message.id)
                    live.bump_protected()
                    if sent_msg is not None:
                        _record_sent_dest_message(upload_peer, sent_msg)
                    log_diag(logging.INFO, "targeted_relay_upload_destination_verified_complete",
                             message_id=message.id, source_id=source_id, destination_id=dest_id,
                             destination_message_id=getattr(sent_msg, "id", None) if status == "completed" else None,
                             file_size_bytes=ul.get("bytes_total"), status=status,
                             elapsed_seconds=round(time.monotonic() - message_upload_started, 3),
                             verified=status == "completed", uploader=upload_client)
                    if status == "completed":
                        live.bump("already_done" if was_preexisting else "relayed")
                    else:
                        live.bump("skipped")
                    live.event(f"destination already has Msg {message.id}" if was_preexisting else f"relayed Msg {message.id}")
                    sync_database_to_drive()
                    took = time.monotonic() - up_started
                    if was_preexisting:
                        print(f"🛡️ Targeted relay Msg {message.id}: destination copy verified (Msg {sent_msg.id}); skipped duplicate upload.")
                    else:
                        print(f"✔ Targeted relay Msg {message.id} completed in {fmt_duration(took)}")
                    return True

                except UploadFailoverRequested as exc:
                    await cool_down_upload_route(upload_route, exc, int(message.id), exc.recent_count)
                    reset_upload_attempt(item, ul)
                    attempt = 0
                    message_route_index = await choose_upload_route()
                    continue
                except FLOOD_ERRORS as exc:
                    if await maybe_failover_after_flood(upload_route, exc, int(message.id)):
                        reset_upload_attempt(item, ul)
                        attempt = 0
                        message_route_index = await choose_upload_route()
                        continue
                    await wait_out_flood(exc, ul, "Targeted upload")
                except FileNotFoundError as exc:
                    record_skip(message.id, "skipped_no_file", str(exc))
                    return False
                except (ConnectionError, OSError, asyncio.TimeoutError, RPCError) as exc:
                    ul["status"] = ""
                    if isinstance(exc, RPCError) and getattr(exc, "seconds", 0):
                        if await maybe_failover_after_flood(upload_route, exc, int(message.id)):
                            reset_upload_attempt(item, ul)
                            attempt = 0
                            message_route_index = await choose_upload_route()
                            continue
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
                message = messages_by_id.get(mid)
                if message is None:
                    if mid in processed_set:
                        live.bump("already_done")
                        print(f"⏭️ Targeted relay Msg {mid}: source message is unavailable and DB marks it complete; cannot re-verify its content.")
                        continue
                    record_skip(mid, "skipped_deleted", "Deleted or unavailable in source")
                    continue

                if message.action is not None:
                    record_skip(mid, "skipped_service", "Telegram service action")
                    continue

                was_db_completed = mid in processed_set
                existing_copy, existing_count, existing_kind = await find_recent_destination_copy(
                    relay_client, relay_dest_peer, message,
                    source_id=source_id, dest_id=dest_id,
                )
                if existing_copy is not None:
                    fp = message_fingerprint(message)
                    _upsert_transfer_record(
                        source_id, dest_id, mid, "completed",
                        f"Destination preflight found existing copy before download; skipped transfer ({existing_count} match(es), {existing_kind}).",
                        dest_msg_id=int(existing_copy.id), method="destination_preflight_existing_copy",
                        account_phone=getattr(relay_client, "_oai_account_phone", None),
                        source_fingerprint=fp,
                        dest_fingerprint=message_fingerprint(existing_copy), verified=True,
                    )
                    processed_set.add(mid)
                    live.bump("already_done")
                    live.bump_protected()
                    live.event(f"destination already has Msg {mid}")
                    cached_existing = PREFETCHED_RELAY_CACHE.pop((int(source_id), int(dest_id), int(mid)), None)
                    if cached_existing and cached_existing.get("path"):
                        with contextlib.suppress(OSError):
                            os.remove(cached_existing["path"])
                        with contextlib.suppress(OSError):
                            os.rmdir(os.path.dirname(cached_existing["path"]))
                    log_diag(logging.WARNING, "targeted_relay_destination_preflight_match",
                             source_id=source_id, destination_id=dest_id,
                             source_message_id=mid, destination_message_id=existing_copy.id,
                             matching_candidates=existing_count, match_kind=existing_kind,
                             database_previously_marked_complete=was_db_completed,
                             decision="record_existing_copy_and_do_not_download_or_upload",
                             uploader=relay_client)
                    print(
                        f"🛡️ Msg {mid}: destination already contains a matching post "
                        f"(destination Msg {existing_copy.id}; {existing_count} matching copy/copies). "
                        "Skipping download/upload."
                    )
                    sync_database_to_drive()
                    continue

                if mid in processed_set:
                    _upsert_transfer_record(
                        source_id, dest_id, mid, "uncertain",
                        f"Database marked this message complete, but no matching destination post could be verified in the recent {DESTINATION_PREFLIGHT_LOOKBACK}-message window or recorded destination ID. Stopped safely; no re-upload attempted.",
                        method="destination_preflight_unverified", source_fingerprint=message_fingerprint(message),
                    )
                    processed_set.discard(mid)
                    sync_database_to_drive(force=True)
                    log_diag(logging.ERROR, "targeted_relay_db_completion_not_verified",
                             source_id=source_id, destination_id=dest_id, source_message_id=mid,
                             recent_window=DESTINATION_PREFLIGHT_LOOKBACK,
                             decision="stop_without_upload_to_avoid_possible_duplicate", downloader=primary_client)
                    raise RuntimeError(
                        f"Msg {mid} is marked complete in the database, but no matching destination copy "
                        f"could be verified. The script stopped without re-uploading to avoid a duplicate. "
                        f"Check the destination and backup.log."
                    )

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


def normalize_channel_id(val) -> int | None:
    """Normalize any channel ID representation (-100..., positive raw ID, or string) to marked ID."""
    val_s = str(val or "").strip()
    if re.match(r"^-?\d+$", val_s):
        raw = int(val_s)
        if raw < -1000000000000:
            return raw
        if raw > 0:
            return -1000000000000 - raw
        if raw < 0:
            return raw
    return None


def is_list_channel(c: dict | None) -> bool:
    """True if the channel is an image catalog/index list channel."""
    if not isinstance(c, dict):
        return False
    t = (c.get("title") or "").strip().lower()
    return (
        t.endswith(" list")
        or t.endswith(" (list)")
        or t.endswith(" [list]")
        or " image list" in t
        or t.endswith("_list")
    )


async def transfer_channel_ownership_with_2fa(client, channel_entity, target_user, password_2fa: str) -> bool:
    """
    Transfers Telegram channel ownership to target_user using 2FA SRP challenge.
    Requirements:
      - 2FA enabled on creator account > 7 days
      - Current session logged in > 24 hours
      - target_user is already an administrator
    """
    try:
        from telethon.tl import functions
        pwd_info = await client(functions.account.GetPasswordRequest())
        srp_password = pwd_info.compute_check(password_2fa)
        await client(functions.channels.EditCreatorRequest(
            channel=channel_entity,
            user_id=target_user,
            password=srp_password,
        ))
        return True
    except Exception as exc:
        logger.warning("Ownership transfer note: %s", exc)
        print(f"⚠️ Could not transfer ownership: {exc}")
        return False


def get_channel_account_badge(channel_id: int) -> str:
    """Finds which verified account holds access to this channel for display in menus."""
    marked_id = normalize_channel_id(channel_id) or int(channel_id)
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT account_phone, can_read, can_post FROM channel_access WHERE channel_id=? AND access_state='verified'",
            (marked_id,),
        ).fetchall()
        if not rows:
            rows = conn.execute(
                "SELECT account_phone, can_read, can_post FROM channel_access WHERE channel_id=?",
                (marked_id,),
            ).fetchall()
    if rows:
        accounts = db.list_accounts()
        acc_map = {a["phone"]: a for a in accounts}
        names = []
        for r in rows:
            phone = r[0]
            if phone in acc_map:
                names.append(acc_name(acc_map[phone]))
        if names:
            return f"[Access via: {', '.join(names[:2])}]"
    return "[Access: auto-detect]"


async def resolve_channel_for_account(client, account: dict, channel: dict, role: str, require_access_hash: bool = True):
    marked_id = int(channel["channel_id"])
    info = analyze_channel_id(marked_id)
    raw_id = info["raw_id"]
    phone = account["phone"]
    ctype = channel.get("channel_type", "destination")

    # 1. Stored Access Hash
    cached = db.get_channel_access(phone, marked_id, ctype)
    if not cached:
        cached = db.get_channel_access(phone, marked_id, "source") or db.get_channel_access(phone, marked_id, "destination")
    if cached and cached.get("access_hash") is not None:
        try:
            peer = tl_types.InputPeerChannel(channel_id=raw_id, access_hash=int(cached["access_hash"]))
            if require_access_hash:
                await client.get_entity(peer)
            return peer
        except Exception:
            pass

    # 2. In-Memory Session Cache
    try:
        peer = await client.get_input_entity(marked_id)
        if isinstance(peer, tl_types.InputPeerChannel):
            db.save_channel_access(phone, marked_id, ctype, int(peer.access_hash), title=channel.get("title", ""))
            return peer
    except Exception:
        pass

    # 3. Full Dialog Sweep
    async for d in client.iter_dialogs(limit=None):
        if d.is_channel and marked_channel_id(d.entity) == marked_id:
            input_peer = getattr(d, "input_entity", None) or await client.get_input_entity(d.entity)
            if isinstance(input_peer, tl_types.InputPeerChannel):
                db.save_channel_access(phone, marked_id, ctype, int(input_peer.access_hash), title=d.name)
                return input_peer

    # 4. Public username lookup if available
    username = channel.get("username")
    if username:
        lookup = username if str(username).startswith("@") else f"@{username}"
        try:
            input_peer = await client.get_input_entity(lookup)
            if isinstance(input_peer, tl_types.InputPeerChannel):
                db.save_channel_access(phone, marked_id, ctype, int(input_peer.access_hash), title=channel.get("title", ""), username=username)
                return input_peer
        except Exception:
            pass

    raise ChannelResolutionError(f"{role}: Account {account.get('first_name') or phone} cannot resolve {marked_id}. Ensure account is inside the channel.")


async def find_working_account_for_channel(
    target,
    role: str = "Channel Access",
    require_can_post: bool = False,
    pool: dict | None = None,
) -> tuple[dict, TelegramClient, object, dict]:
    """
    Intelligently discovers WHICH of your registered accounts can access the given channel.
    Accepts:
      - A channel dict from db.list_channels()
      - A channel ID (e.g. -1002343159658 or 2343159658)
      - A public locator (@username or https://t.me/...)

    Returns (account_dict, connected_client, input_peer, channel_dict).
    """
    accounts = db.list_accounts()
    if not accounts:
        raise RuntimeError("No Telegram accounts registered. Register an account first via Option 2.")

    active_accounts = [
        a for a in accounts
        if ACCOUNT_STATUS.get(a["phone"], {}).get("status") != ST_LOGGED_OUT
    ]
    if not active_accounts:
        active_accounts = accounts

    local_pool = pool if pool is not None else {}

    def client_for(acc):
        phone = acc["phone"]
        if phone not in local_pool:
            c = make_string_client(acc["session_string"], acc["api_id"], acc["api_hash"])
            setattr(c, "_oai_account_phone", phone)
            local_pool[phone] = c
        return local_pool[phone]

    chan_dict = None
    marked_id = None
    locator_str = None

    if isinstance(target, dict):
        chan_dict = dict(target)
        marked_id = normalize_channel_id(chan_dict.get("channel_id"))
    elif isinstance(target, int):
        marked_id = normalize_channel_id(target)
        chan_dict = db.get_channel(marked_id, "source") or db.get_channel(marked_id, "destination")
    elif isinstance(target, str):
        target_s = target.strip()
        num_id = normalize_channel_id(target_s)
        if num_id is not None:
            marked_id = num_id
            chan_dict = db.get_channel(marked_id, "source") or db.get_channel(marked_id, "destination")
        else:
            locator_str = target_s

    # Prioritize accounts that already have a verified record in SQLite channel_access
    prioritized_accounts = []
    other_accounts = []
    if marked_id is not None:
        access_rows = db.list_channel_access()
        valid_phones = {
            r["account_phone"] for r in access_rows
            if int(r["channel_id"]) == marked_id
            and (not require_can_post or int(r.get("can_post", 0)) == 1)
            and r.get("access_state") != "no_access"
        }
        for a in active_accounts:
            if a["phone"] in valid_phones:
                prioritized_accounts.append(a)
            else:
                other_accounts.append(a)
    else:
        other_accounts = list(active_accounts)

    candidates = prioritized_accounts + other_accounts
    last_err = None

    for acc in candidates:
        client = client_for(acc)
        try:
            await ensure_connection(client)
            peer = None
            entity = None

            # Scenario A: Known channel ID or dict
            if marked_id is not None:
                probe_dict = chan_dict or {
                    "channel_id": marked_id,
                    "title": f"Channel {marked_id}",
                    "channel_type": "source",
                }
                peer = await resolve_channel_for_account(client, acc, probe_dict, role, require_access_hash=True)
                entity = await client.get_entity(peer)

            # Scenario B: Public locator string (@username or t.me link)
            elif locator_str:
                clean_lookup = locator_str
                if "t.me/" in clean_lookup or "telegram.me/" in clean_lookup:
                    clean_lookup = clean_lookup.split("t.me/")[-1].split("telegram.me/")[-1].strip("/")
                if not clean_lookup.startswith("@") and not clean_lookup.startswith("+"):
                    clean_lookup = f"@{clean_lookup}"

                inp = await client.get_input_entity(clean_lookup)
                entity = await client.get_entity(inp)
                mid = marked_channel_id(entity)
                if mid is None:
                    continue
                marked_id = mid
                peer = await client.get_input_entity(entity)

            if peer is not None and entity is not None:
                if require_can_post:
                    rights = await inspect_account_rights(client, peer)
                    if not rights.get("can_post"):
                        continue

                title = getattr(entity, "title", None) or (chan_dict.get("title") if chan_dict else None) or f"Channel {marked_id}"
                username = getattr(entity, "username", None)
                ctype = (chan_dict.get("channel_type") if chan_dict else None) or ("destination" if require_can_post else "source")
                db.add_channel(marked_id, title, ctype, username=username)

                access_hash = int(getattr(peer, "access_hash", 0) or 0)
                if access_hash:
                    db.save_channel_access(
                        acc["phone"], marked_id, ctype, access_hash,
                        title=title, username=username,
                        can_read=1, can_post=1 if require_can_post else 0,
                        access_state="verified"
                    )

                resolved_dict = db.get_channel(marked_id, ctype) or {
                    "channel_id": marked_id, "title": title, "channel_type": ctype, "username": username
                }

                print(f"✅ Found access to [{title}] via Account: {acc_name(acc)}")
                return acc, client, peer, resolved_dict

        except Exception as exc:
            last_err = exc
            continue

    target_name = (chan_dict.get("title") if chan_dict else None) or locator_str or str(marked_id)
    raise ChannelResolutionError(
        f"{role}: None of your {len(active_accounts)} registered account(s) can access [{target_name}]. "
        f"Please verify that at least one registered account is a member of this channel. (Error: {last_err})"
    )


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
    messages = await _get_cached_dest_messages(client, dest_peer, limit=limit)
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


def _destination_content_match_kind(source_message, dest_message) -> str | None:
    """Return a match kind only for strong media evidence; never dedupe text by caption alone."""
    if source_message is None or dest_message is None:
        return None
    # Do not deduplicate plain-text posts by text fingerprint: channels can contain
    # intentionally repeated messages with identical wording.
    src_file = getattr(source_message, "file", None)
    dst_file = getattr(dest_message, "file", None)
    if src_file is None or dst_file is None:
        return None
    try:
        if message_fingerprint(source_message) == message_fingerprint(dest_message):
            return "exact_fingerprint"
    except Exception:
        pass

    # Telethon may expose equivalent documents with slightly different metadata
    # (for example, the filename extension). The fallback still requires the
    # same media type, exact byte size, same normalized filename stem, and same
    # sanitized caption. It deliberately does not guess from a caption alone.
    try:
        src_size = int(getattr(src_file, "size", 0) or 0)
        dst_size = int(getattr(dst_file, "size", 0) or 0)
    except (TypeError, ValueError):
        return None
    if src_size <= 0 or dst_size != src_size:
        return None

    src_media_type = type(getattr(source_message, "media", None)).__name__
    dst_media_type = type(getattr(dest_message, "media", None)).__name__
    if src_media_type != dst_media_type:
        return None

    def name_stem(file_obj):
        name = os.path.basename(str(getattr(file_obj, "name", "") or "")).strip().casefold()
        stem = os.path.splitext(name)[0]
        return re.sub(r"[^a-z0-9]+", " ", stem).strip()

    src_stem, dst_stem = name_stem(src_file), name_stem(dst_file)
    if not src_stem or src_stem != dst_stem:
        return None

    src_caption = _normalize_for_fingerprint(sanitize_caption(getattr(source_message, "raw_text", "")))
    dst_caption = _normalize_for_fingerprint(sanitize_caption(getattr(dest_message, "raw_text", "")))
    if src_caption != dst_caption:
        return None
    return "same_size_name_caption"


async def find_recent_destination_copy(
    client,
    dest_peer,
    source_message,
    *,
    source_id: int | None = None,
    dest_id: int | None = None,
    limit: int = DESTINATION_PREFLIGHT_LOOKBACK,
):
    """Find an existing copy before upload, including when multiple duplicates already exist.

    A stored destination message ID is checked first. Otherwise recent destination
    messages are compared using an exact fingerprint or a strict media signature.
    Candidates already assigned to a different completed source message are not
    reused, preserving intentional repeated source posts where the DB knows their mapping.
    Returns (destination_message, matching_candidate_count, match_kind).
    """
    if source_message is None:
        return None, 0, "none"

    expected_source_id = int(getattr(source_message, "id", 0) or 0)
    row = None
    if source_id is not None and dest_id is not None and expected_source_id > 0:
        with contextlib.suppress(Exception):
            row = _get_transfer_row(int(source_id), int(dest_id), expected_source_id)

    # Prefer this source message's own recorded destination ID; it remains useful
    # even when the post has moved outside the recent-message window.
    stored_dest_id = int((row or {}).get("dest_msg_id") or 0)
    if stored_dest_id > 0:
        direct = await client.get_messages(dest_peer, ids=stored_dest_id)
        if isinstance(direct, (list, tuple)):
            direct = direct[0] if direct else None
        match_kind = _destination_content_match_kind(source_message, direct)
        if direct is not None and match_kind:
            return direct, 1, "recorded_destination_id:" + match_kind

    messages = await _get_cached_dest_messages(client, dest_peer, limit=max(1, int(limit)))
    if not messages:
        return None, 0, "none"
    if not isinstance(messages, (list, tuple)):
        messages = [messages]

    claimed_dest_ids = set()
    candidate_ids = sorted({int(m.id) for m in messages if m is not None and getattr(m, "id", None) is not None})
    if source_id is not None and dest_id is not None and candidate_ids:
        try:
            placeholders = ",".join("?" for _ in candidate_ids)
            with db.connect() as conn:
                claimed_dest_ids = {
                    int(r[0]) for r in conn.execute(
                        f"""SELECT dest_msg_id FROM transfer_history
                            WHERE source_id=? AND dest_id=? AND status='completed'
                              AND msg_id<>? AND dest_msg_id IN ({placeholders})""",
                        (int(source_id), int(dest_id), expected_source_id, *candidate_ids),
                    )
                }
        except Exception as exc:
            log_diag(logging.WARNING, "destination_preflight_claim_lookup_failed",
                     source_id=source_id, destination_id=dest_id,
                     message_id=expected_source_id, exception_type=type(exc).__name__,
                     exception_message=str(exc), decision="do_not_trust_other_source_mappings")

    exact_matches, fallback_matches = [], []
    for candidate in messages:
        if candidate is None or getattr(candidate, "id", None) is None:
            continue
        if int(candidate.id) in claimed_dest_ids:
            continue
        kind = _destination_content_match_kind(source_message, candidate)
        if kind == "exact_fingerprint":
            exact_matches.append(candidate)
        elif kind:
            fallback_matches.append(candidate)

    matches = exact_matches or fallback_matches
    if not matches:
        return None, 0, "none"

    # Multiple identical destination posts are evidence that the media exists;
    # they must not cause another upload. Pick the newest unclaimed match and log
    # the number of copies found rather than requiring uniqueness.
    matches.sort(key=lambda m: int(getattr(m, "id", 0) or 0), reverse=True)
    match_kind = "exact_fingerprint" if exact_matches else "same_size_name_caption"
    return matches[0], len(matches), match_kind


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




async def execute_backup_flow(preselected_source: dict | None = None, preselected_dest: dict | None = None):
    accounts = db.list_accounts()
    sources = db.list_channels("source")
    destinations = [c for c in db.list_channels("destination") if not is_list_channel(c)]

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
    if preselected_dest is not None:
        dest_chan = preselected_dest
        dst_id = int(dest_chan["channel_id"])
    else:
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

    if preselected_source is not None:
        source_chan = preselected_source
        src_id = int(source_chan["channel_id"])
    else:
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

    async def build_primary_upload_failover_routes(preferred_uploader):
        """Use the primary downloader as standby only after live destination-rights verification."""
        if not UPLOAD_FAILOVER_ENABLED or not dl_acc or not preferred_uploader:
            return []
        if dl_acc["phone"] == preferred_uploader["phone"]:
            return []
        try:
            standby_client = await ready(dl_acc)
            standby_peer = await peer_for(dl_acc, dest_chan, "Upload Failover Destination")
            rights = await inspect_account_rights(standby_client, standby_peer)
            if not rights.get("can_post") or not rights.get("can_read"):
                log_diag(logging.WARNING, "upload_failover_standby_denied",
                         standby_account=dl_acc, destination_id=dst_id, rights=rights,
                         decision="failover_disabled_without_verified_post_permission")
                print(
                    f"ℹ️ Adaptive upload failover unavailable: {acc_name(dl_acc)} "
                    "cannot currently post to the destination. FloodWaits will be honored normally."
                )
                return []
            log_diag(logging.INFO, "upload_failover_standby_verified",
                     standby_account=dl_acc, destination_id=dst_id,
                     rights={k: rights.get(k) for k in ("can_read", "can_post", "is_admin", "is_owner")})
            return [{
                "client": standby_client,
                "peer": standby_peer,
                "phone": dl_acc["phone"],
                "label": "primary/download account",
            }]
        except Exception as exc:
            log_diag(logging.WARNING, "upload_failover_standby_probe_failed",
                     standby_account=dl_acc, destination_id=dst_id,
                     exception_type=type(exc).__name__, exception_message=str(exc),
                     decision="failover_disabled_safely")
            print(
                f"ℹ️ Adaptive upload failover unavailable: could not verify {acc_name(dl_acc)} "
                "can post to the destination. FloodWaits will be honored normally."
            )
            return []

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

            # Initialize live protected counters from database
            with contextlib.suppress(Exception):
                live.prot_done = db.count_completed_protected(src_id, dst_id)

            # Launch background scanner for protected messages
            prot_scanner_task = asyncio.create_task(
                scan_protected_ahead(dl_client, s_dl, resume_offset, processed_set)
            )

            # ----------------------------------------------------
            # WHOLE CHANNEL RELAY
            # ----------------------------------------------------
            if force_relay:
                ul_client = await ready(ul_acc)
                d_ul = await peer_for(ul_acc, dest_chan, "Relay Destination")
                relay_failover_routes = await build_primary_upload_failover_routes(ul_acc)
                print(
                    f"\n🔒 Whole-channel relay: {acc_name(dl_acc)} ↓ → {acc_name(ul_acc)} ↑"
                )
                relay_wait = await run_relay_pipeline(
                    dl_client, ul_client, s_dl, d_ul,
                    src_id, dst_id, processed_set, resume_offset,
                    0, continuous=True, cleanup=True,
                    upload_failover_routes=relay_failover_routes,
                )
                if db.has_uncertain(src_id, dst_id):
                    print("\n⛔ Relay stopped because an upload became UNCERTAIN.")
                    print("   Resolve it from the dashboard before resuming.")
                    return
                if relay_wait > 0:
                    await countdown(relay_wait + FLOOD_PAD, "Relay FloodWait")
                    continue
                db.set_channel_completed(dst_id, "destination", 1)
                print(f"\n🎉 Channel [{dest_chan['title']}] backup is 100% complete and marked as COMPLETED ✅!")
                list_chan = find_associated_list_channel(dst_id, dest_chan["title"])
                if list_chan:
                    print(f"🤖 [Auto-List Sync] Reviewing newly synced content for List Channel [{list_chan['title']}]...")
                    await populate_list_channel_from_destination(dest_chan, list_chan)
                return

            # ----------------------------------------------------
            # NORMAL ADAPTIVE NATIVE FORWARDING
            # ----------------------------------------------------
            fwd_client = await ready(fwd_acc)
            s_peer = await peer_for(fwd_acc, source_chan, "Forwarder Source")
            d_peer = await peer_for(fwd_acc, dest_chan, "Forwarder Destination")
            ul_client = await ready(ul_acc) if ul_acc else None
            d_ul = await peer_for(ul_acc, dest_chan, "Relay Destination") if ul_acc else None
            upload_failover_routes = (
                await build_primary_upload_failover_routes(ul_acc) if ul_acc else []
            )

            print(
                f"\n⚡ Adaptive native forwarding active ({acc_name(fwd_acc)}). "
                f"Resume cursor: #{resume_offset:,}."
            )

            batch: list[int] = []
            last_group = None
            stopped_for_uncertain = False

            async def forward_individual(mid: int, force_relay_for_video: bool = False):
                nonlocal resume_offset
                if force_relay_for_video and relay_possible:
                    print(f"\n🎬 Mode 2 Video Rebrand: routing Msg #{mid} through relay for custom thumbnail...")
                    await run_relay_pipeline(
                        dl_client, ul_client, s_dl, d_ul,
                        src_id, dst_id, processed_set, resume_offset,
                        0, continuous=False, only_ids=[mid], cleanup=True,
                        prefetch_next=True, upload_failover_routes=upload_failover_routes,
                    )
                    if mid not in processed_set:
                        raise RuntimeError(f"Video relay did not prove completion for Msg {mid}")
                    resume_offset = max(resume_offset, mid)
                    db.set_cursor(src_id, dst_id, resume_offset)
                    return "completed"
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
                        upload_failover_routes=upload_failover_routes,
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

                    # Post-Forward Destination Caption Rewrite
                    r_rules = load_rebrand_rules()
                    if r_rules.get("enabled") and has_rebrand_changes(src_msg.raw_text, r_rules):
                        try:
                            r_text, r_ent = rebrand_caption(src_msg.raw_text, src_msg.entities, r_rules)
                            await fwd_client.edit_message(d_peer, int(sent.id), text=r_text, formatting_entities=r_ent)
                        except Exception as edit_err:
                            logger.debug("Post-forward caption edit note for Msg %s: %s", mid, edit_err)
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
                        prefetch_next=True, upload_failover_routes=upload_failover_routes,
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
                            _record_sent_dest_message(d_peer, sent)
                            _upsert_transfer_record(
                                src_id, dst_id, int(mid), "completed", "forwarded_clean",
                                dest_msg_id=int(sent.id), method="native_forward_batch",
                                account_phone=fwd_acc["phone"],
                                source_fingerprint=message_fingerprint(src_msg),
                                dest_fingerprint=message_fingerprint(sent), verified=True,
                            )
                            processed_set.add(int(mid))

                            # Post-Forward Destination Caption Rewrite
                            r_rules = load_rebrand_rules()
                            if r_rules.get("enabled") and has_rebrand_changes(src_msg.raw_text, r_rules):
                                try:
                                    r_text, r_ent = rebrand_caption(src_msg.raw_text, src_msg.entities, r_rules)
                                    await fwd_client.edit_message(d_peer, int(sent.id), text=r_text, formatting_entities=r_ent)
                                except Exception as edit_err:
                                    logger.debug("Post-forward batch caption edit note for Msg %s: %s", mid, edit_err)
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

                    # Rebranding Mode 2 Check: Full Video Rebrand via Relay
                    r_rules = load_rebrand_rules()
                    if r_rules.get("enabled") and r_rules.get("thumbnail_mode") == 2 and bool(getattr(msg, "video", None)) and relay_possible:
                        await flush()
                        await forward_individual(msg.id, force_relay_for_video=True)
                        continue

                    if _needs_recovery_check(src_id, dst_id, msg.id):
                        await forward_individual(msg.id)
                        continue

                    # Immediate protected detection with Wall lookahead.
                    # Flushes any pending batch, aggregates the contiguous protected wall,
                    # relays it with live progress tracking, and then resumes native forwarding.
                    if getattr(msg, "noforwards", False):
                        log_diag(logging.INFO, "native_scan_found_protected_message",
                                 source_id=src_id, destination_id=dst_id, message_id=msg.id,
                                 cursor_before=resume_offset, pending_batch_ids=batch,
                                 grouped_id=getattr(msg, "grouped_id", None),
                                 action="flush_prior_batch_then_relay_wall")
                        await flush()

                        wall_ids = [msg.id]
                        try:
                            async for ahead_msg in fwd_client.iter_messages(
                                s_peer, offset_id=msg.id, reverse=True, limit=50
                            ):
                                if ahead_msg.id in processed_set:
                                    continue
                                if ahead_msg.action is not None:
                                    continue
                                if getattr(ahead_msg, "noforwards", False):
                                    wall_ids.append(ahead_msg.id)
                                else:
                                    # Forwardable message reached; protected wall ends here!
                                    break
                        except Exception as exc:
                            logger.debug("Wall lookahead exception: %s", exc)

                        live.set_wall(len(wall_ids))
                        print(
                            f"\n🔒 Protected Wall hit: {len(wall_ids)} consecutive protected message(s) "
                            f"(IDs {wall_ids[0]}-{wall_ids[-1]}). Switching to Relay Mode..."
                        )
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
                            only_ids=wall_ids,
                            cleanup=True,
                            prefetch_next=True,
                            upload_failover_routes=upload_failover_routes,
                        )
                        live.clear_wall()
                        resume_offset = max(resume_offset, max(wall_ids))
                        db.set_cursor(src_id, dst_id, resume_offset)
                        sync_database_to_drive()
                        print(
                            f"\n🎉 Protected Wall cleared ({len(wall_ids)} messages)! "
                            f"Resuming native forwarding in batches of {tuner.batch_size}..."
                        )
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
                        upload_failover_routes=upload_failover_routes,
                    )
                else:
                    await countdown(wait_time + FLOOD_PAD, "FloodWait Cooldown")
                continue

            if stopped_for_uncertain or db.has_uncertain(src_id, dst_id):
                print("\n⛔ Backup paused because an uncertain transfer requires review.")
                print("   Use dashboard option 6/7 to inspect and resolve it.")
                return

            # Exhausted source.
            db.set_channel_completed(dst_id, "destination", 1)
            print(f"\n🎉 Channel [{dest_chan['title']}] backup is 100% complete and marked as COMPLETED ✅!")
            list_chan = find_associated_list_channel(dst_id, dest_chan["title"])
            if list_chan:
                print(f"🤖 [Auto-List Sync] Reviewing newly synced content for List Channel [{list_chan['title']}]...")
                await populate_list_channel_from_destination(dest_chan, list_chan)
            return

    except (asyncio.CancelledError, KeyboardInterrupt):
        sync_database_to_drive(force=True)
        print("\n⏹ [Stopped Safely] Progress committed to SQLite on Google Drive.")
    finally:
        if "prot_scanner_task" in locals() and prot_scanner_task is not None and not prot_scanner_task.done():
            prot_scanner_task.cancel()
            with contextlib.suppress(Exception):
                await asyncio.gather(prot_scanner_task, return_exceptions=True)
        for c in pool.values():
            with contextlib.suppress(Exception):
                await c.disconnect()
        await live.stop()
        live.print_summary(src_id, dst_id)




# ================================================================
# FEATURE 14: AUTOMATED "LIST CHANNEL" GENERATOR (DESTINATION-BASED)
# ================================================================
def is_image_post(msg, strict_photos_only: bool = False) -> bool:
    """
    True if the message contains a photo or an image-based document.
    When strict_photos_only=True, documents are strictly excluded.
    """
    if msg is None or getattr(msg, "action", None) is not None:
        return False
    if getattr(msg, "photo", None) is not None:
        return True
    if strict_photos_only:
        return False
    doc = getattr(msg, "document", None)
    if doc is not None:
        mime = (getattr(doc, "mime_type", "") or "").lower()
        if mime.startswith("image/"):
            return True
        f_name = (getattr(getattr(msg, "file", None), "name", "") or "").lower()
        if any(f_name.endswith(ext) for ext in (".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".bmp", ".tiff", ".jfif")):
            return True
    return False


def get_post_direct_link(channel_entity, marked_channel_id: int, msg_id: int) -> str:
    """Calculate the clean direct Telegram link to a specific message."""
    username = getattr(channel_entity, "username", None)
    if username:
        return f"https://t.me/{username}/{msg_id}"
    try:
        raw_id = int(tl_utils.resolve_id(int(marked_channel_id))[0])
    except Exception:
        raw_id = abs(int(marked_channel_id)) % (10 ** 10)
    return f"https://t.me/c/{raw_id}/{msg_id}"


def find_associated_list_channel(dest_channel_id: int, dest_title: str):
    """Finds if a '<Destination Title> list' channel already exists in the database."""
    # Check 1: via cursors mapping (source_id = dest_channel_id, dest_id = list_channel_id)
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT dest_id FROM cursors WHERE source_id=?", (int(dest_channel_id),)
        ).fetchall()
        for r in rows:
            target_id = r[0]
            ch = db.get_channel(target_id, "destination")
            if ch and "list" in ch["title"].lower():
                return ch

    # Check 2: by name matching "<dest_title> list"
    expected = f"{dest_title.strip()} list".lower()
    for ch in db.list_channels("destination"):
        if ch["title"].strip().lower() == expected:
            return ch
    return None


async def populate_list_channel_from_destination(
    dest_chan: dict,
    target_chan: dict,
    client_1=None,
    client_2=None,
    strict_photos_only: bool | None = None,
) -> int:
    """
    Reviews image posts in dest_chan, generates direct Telegram links,
    and populates target_chan with catalog image cards.
    Supports persistent album deduplication in SQLite and strict photo filtering.
    """
    dst_id = int(dest_chan["channel_id"])
    target_marked_id = int(target_chan["channel_id"])
    strict_photos_mode = STRICT_PHOTOS_ONLY if strict_photos_only is None else strict_photos_only

    close_client_1 = False
    close_client_2 = False
    pool = {}

    accounts = db.list_accounts()
    if not accounts:
        print("❌ Register an account first.")
        return 0

    acc_1 = None
    if client_1 is None:
        try:
            acc_1, client_1, d_peer, dest_chan = await find_working_account_for_channel(
                dest_chan, role="Catalog Source Reader", require_can_post=False, pool=pool
            )
            close_client_1 = True
        except Exception as exc:
            print(f"❌ Could not access source channel: {exc}")
            return 0
    else:
        phone_1 = getattr(client_1, "_oai_account_phone", None)
        matched = [a for a in accounts if a["phone"] == phone_1]
        acc_1 = matched[0] if matched else accounts[0]
        d_peer = await resolve_channel_for_account(client_1, acc_1, dest_chan, "Dest Probe")

    try:
        dest_entity = await client_1.get_entity(d_peer)
        inp_target_1 = await resolve_channel_for_account(client_1, acc_1, target_chan, "List Target Probe")

        acc_2 = None
        inp_target_2 = None
        other_accounts = [a for a in accounts if a["phone"] != acc_1["phone"]]
        if client_2 is None and other_accounts:
            for alt_acc in other_accounts:
                try:
                    alt_client = make_string_client(alt_acc["session_string"], alt_acc["api_id"], alt_acc["api_hash"])
                    setattr(alt_client, "_oai_account_phone", alt_acc["phone"])
                    await alt_client.connect()
                    alt_peer = await resolve_channel_for_account(alt_client, alt_acc, target_chan, "List Standby Probe")
                    rights = await inspect_account_rights(alt_client, alt_peer)
                    if rights.get("can_post"):
                        client_2 = alt_client
                        acc_2 = alt_acc
                        inp_target_2 = alt_peer
                        close_client_2 = True
                        break
                    else:
                        await alt_client.disconnect()
                except Exception:
                    pass

        processed_set, resume_cursor = db.load_progress(dst_id, target_marked_id)

        # Persistent Album Deduplication from SQLite + lookback cache
        seen_albums = db.load_indexed_albums(dst_id, target_marked_id)
        if resume_cursor > 0:
            try:
                lookback_min = max(0, resume_cursor - 30)
                async for m in client_1.iter_messages(d_peer, min_id=lookback_min, max_id=resume_cursor + 1):
                    if m.grouped_id is not None and m.id in processed_set:
                        seen_albums.add(m.grouped_id)
            except Exception as exc:
                logger.debug("Album lookback scan note: %s", exc)

        mode_desc = "Native Photos Only (Strict 1:1 Match)" if strict_photos_mode else "Photos + Image Documents"
        print(f"\n🚀 Populating List Channel [{target_chan['title']}]... (Resuming past Post #{resume_cursor:,})")
        print(f"   📋 Filter Mode: {mode_desc} | Cached Albums: {len(seen_albums):,}")

        active_worker = client_1
        active_target_peer = inp_target_1
        active_acc_name = acc_name(acc_1)
        indexed_count = 0

        async for msg in client_1.iter_messages(d_peer, offset_id=resume_cursor, reverse=True):
            if msg.id in processed_set:
                continue

            # Candidate filter (respects strict_photos_only)
            if msg.action is not None or not is_image_post(msg, strict_photos_only=strict_photos_mode):
                db.mark_single(dst_id, target_marked_id, msg.id, "skipped_no_file", "Not a photo" if strict_photos_mode else "Not an image")
                processed_set.add(msg.id)
                db.set_cursor(dst_id, target_marked_id, msg.id)
                continue

            # Persistent Album Deduplication: index only the first photo of any album
            if msg.grouped_id is not None:
                if msg.grouped_id in seen_albums:
                    db.mark_single(dst_id, target_marked_id, msg.id, "skipped_service", f"album_duplicate:{msg.grouped_id}")
                    processed_set.add(msg.id)
                    db.set_cursor(dst_id, target_marked_id, msg.id)
                    continue
                seen_albums.add(msg.grouped_id)

            post_link = get_post_direct_link(dest_entity, dst_id, msg.id)
            orig_caption = (msg.raw_text or "").strip()
            new_caption = f"{orig_caption}\n\n🔗 View in Backup: {post_link}" if orig_caption else f"🔗 View in Backup: {post_link}"

            transferred = False
            while not transferred:
                temp_file = None
                try:
                    await ensure_connection(active_worker)
                    temp_file = await client_1.download_media(msg, file=str(TEMP_FOLDER / f"list_img_{msg.id}"))
                    if not temp_file or not os.path.exists(temp_file):
                        print(f"⚠️ Could not download media for Msg #{msg.id}")
                        db.mark_single(dst_id, target_marked_id, msg.id, "skipped_empty", "Download returned None")
                        processed_set.add(msg.id)
                        db.set_cursor(dst_id, target_marked_id, msg.id)
                        break

                    await active_worker.send_file(
                        active_target_peer, temp_file, caption=new_caption, parse_mode=None
                    )
                    transferred = True

                    indexed_count += 1
                    processed_set.add(msg.id)
                    album_tag = f"album:{msg.grouped_id}" if msg.grouped_id is not None else "list_catalog_indexed"
                    db.mark_single(dst_id, target_marked_id, msg.id, "completed", album_tag)
                    db.set_cursor(dst_id, target_marked_id, msg.id)
                    print(f"📸 [{active_acc_name}] Indexed Post #{msg.id} → Link: {post_link}")
                    await asyncio.sleep(random.uniform(1.0, 1.8))

                except FLOOD_ERRORS as exc:
                    wait_time = flood_seconds(exc)
                    if client_2 and inp_target_2 and active_worker == client_1 and wait_time >= 15:
                        print(f"\n⏳ Account 1 hit FloodWait ({wait_time}s). Handing over to Standby Account [{acc_name(acc_2)}]...")
                        active_worker = client_2
                        active_target_peer = inp_target_2
                        active_acc_name = acc_name(acc_2)
                        continue
                    else:
                        await countdown(wait_time + FLOOD_PAD, "List Pacing")
                except Exception as exc:
                    print(f"⚠️ Skipped Msg #{msg.id} due to error: {exc}")
                    db.mark_single(dst_id, target_marked_id, msg.id, "skipped_empty", str(exc))
                    processed_set.add(msg.id)
                    db.set_cursor(dst_id, target_marked_id, msg.id)
                    break
                finally:
                    if temp_file and os.path.exists(temp_file):
                        with contextlib.suppress(OSError):
                            os.remove(temp_file)

        sync_database_to_drive(force=True)
        if indexed_count > 0:
            print(f"🎉 Updated [{target_chan['title']}]: {indexed_count} new image post(s) added.")
        else:
            print(f"ℹ️ [{target_chan['title']}] is already up to date with [{dest_chan['title']}].")
        return indexed_count
    finally:
        if close_client_1:
            with contextlib.suppress(Exception):
                await client_1.disconnect()
        if close_client_2 and client_2:
            with contextlib.suppress(Exception):
                await client_2.disconnect()
        cleanup_temp_files()


async def create_image_list_channel_flow():
    """
    Creates '<Channel Title> list' for Completed channels, Active Destinations,
    Sources, or ANY Outside Channel via link or @username.
    """
    print("\n" + "=" * 70)
    print("📸 CREATE & POPULATE IMAGE LIST CHANNEL")
    print("=" * 70)

    accounts = db.list_accounts()
    if not accounts:
        print("❌ Register an account first (Option 2).")
        return

    channels = [c for c in db.list_channels() if not is_list_channel(c)]
    dest_chan = None

    print("\nSelect the Target Channel to generate an Image List Channel for:")
    idx_map = []
    current_index = 1

    completed_dests = [c for c in channels if c.get("is_completed")]
    if completed_dests:
        print("\n--- Completed Backup Channels ---")
        for d in completed_dests:
            badge = get_channel_account_badge(d['channel_id'])
            print(f"  {current_index}. [COMPLETED ✅] {d['title']} ({d['channel_id']}) {badge}")
            idx_map.append(d)
            current_index += 1

    in_progress_dests = [c for c in channels if c["channel_type"] == "destination" and not c.get("is_completed")]
    if in_progress_dests:
        print("\n--- Active Destination Channels ---")
        for d in in_progress_dests:
            badge = get_channel_account_badge(d['channel_id'])
            print(f"  {current_index}. [IN-PROGRESS ⏳] {d['title']} ({d['channel_id']}) {badge}")
            idx_map.append(d)
            current_index += 1

    sources = [c for c in channels if c["channel_type"] == "source"]
    if sources:
        print("\n--- Source Channels ---")
        for s in sources:
            badge = get_channel_account_badge(s['channel_id'])
            print(f"  {current_index}. [SOURCE] {s['title']} ({s['channel_id']}) {badge}")
            idx_map.append(s)
            current_index += 1

    print(f"\n   0. 🌐 Enter an Outside Channel (@username, t.me link, or Channel ID)")

    pick = safe_int_input(f"Choice (0-{len(idx_map)}): ", 0, len(idx_map))
    if pick is None:
        return

    pool = {}
    try:
        if pick == 0:
            locator = input("Enter @username, t.me/... link, or Channel ID (-100...): ").strip()
            if not locator or locator.lower() == "cancel":
                return
            try:
                reader_acc, reader_client, src_peer, dest_chan = await find_working_account_for_channel(
                    locator, role="Outside Channel Reader", require_can_post=False, pool=pool
                )
            except Exception as exc:
                print(f"❌ Could not resolve outside channel: {exc}")
                return
        else:
            selected_target = idx_map[pick - 1]
            try:
                reader_acc, reader_client, src_peer, dest_chan = await find_working_account_for_channel(
                    selected_target, role="Target Channel Reader", require_can_post=False, pool=pool
                )
            except Exception as exc:
                print(f"❌ {exc}")
                return

        # List Channel Creation & Promotion
        list_title = f"{dest_chan['title']} list"
        target_entity = None

        print(f"\n🔎 Checking if catalog channel [{list_title}] already exists...")
        async for d in reader_client.iter_dialogs(limit=100):
            if d.is_channel and d.name.strip().lower() == list_title.strip().lower():
                target_entity = d.entity
                print(f"ℹ️ Found existing catalog channel: [{d.name}] ({marked_channel_id(target_entity)})")
                break

        if target_entity is None:
            print(f"📢 Creating new broadcast channel: [{list_title}] with Account [{acc_name(reader_acc)}]...")
            create_res = await reader_client(CreateChannelRequest(
                title=list_title,
                about=f"Official Image Index & Directory for {dest_chan['title']}",
                broadcast=True,
                megagroup=False,
            ))
            target_entity = create_res.chats[0]
            print(f"✅ Channel created: [{list_title}] ({marked_channel_id(target_entity)})")

        target_marked_id = marked_channel_id(target_entity)

        # Delegate Co-Admin Rights to all other registered accounts
        other_accs = [a for a in accounts if a["phone"] != reader_acc["phone"]]
        for alt_acc in other_accs:
            try:
                alt_client = make_string_client(alt_acc["session_string"], alt_acc["api_id"], alt_acc["api_hash"])
                setattr(alt_client, "_oai_account_phone", alt_acc["phone"])
                await alt_client.connect()
                pool[alt_acc["phone"]] = alt_client
                me_alt = await alt_client.get_me()

                with contextlib.suppress(UserAlreadyParticipantError, Exception):
                    await reader_client(InviteToChannelRequest(target_entity, [me_alt]))

                full_admin = ChatAdminRights(
                    change_info=True, post_messages=True, edit_messages=True,
                    delete_messages=True, ban_users=True, invite_users=True,
                    pin_messages=True, add_admins=True, manage_call=True,
                )
                await reader_client(EditAdminRequest(
                    channel=target_entity, user_id=me_alt, admin_rights=full_admin, rank="Co-Admin"
                ))
                print(f"✅ Promoted Account [{acc_name(alt_acc)}] to Co-Admin in [{list_title}]!")

                inp_alt = await alt_client.get_input_entity(target_entity)
                db.save_channel_access(
                    alt_acc["phone"], target_marked_id, "destination", int(inp_alt.access_hash),
                    title=list_title, can_read=1, can_post=1, is_admin=1, is_owner=0
                )
            except Exception as exc:
                logger.debug("Co-admin delegation note for %s: %s", alt_acc.get("phone"), exc)

        # Register list channel in Database for reader
        db.add_channel(target_marked_id, list_title, "destination", username=getattr(target_entity, "username", None))
        inp_target_1 = await reader_client.get_input_entity(target_entity)
        db.save_channel_access(
            reader_acc["phone"], target_marked_id, "destination", int(inp_target_1.access_hash),
            title=list_title, can_read=1, can_post=1, is_admin=1, is_owner=1
        )

        sync_database_to_drive(force=True)

        target_chan = db.get_channel(target_marked_id, "destination")

        # Media Indexing Mode Selection
        print("\nSelect Media Indexing Mode for List Channel:")
        print("  1. 🖼️ Native Photos Only (Strict 1:1 match with Telegram photo counter) [RECOMMENDED]")
        print("  2. 📁 Photos + Image Files (Includes .jpg/.png documents)")
        mode_pick = safe_int_input("Choice (1 or 2, default=1): ", 1, 2)
        strict_mode = (mode_pick != 2) if mode_pick is not None else STRICT_PHOTOS_ONLY

        # Check existing progress and allow reset if desired
        _, resume_cur = db.load_progress(int(dest_chan["channel_id"]), target_marked_id)
        if resume_cur > 0:
            print(f"\nℹ️ Detected previous progress past Post #{resume_cur:,}.")
            r_ans = input("Press [Enter] to resume, or type 'reset' to clear list progress and re-index from start: ").strip().lower()
            if r_ans == "reset":
                db.clear_progress(int(dest_chan["channel_id"]), target_marked_id)
                print("🔄 Progress cleared. Re-indexing will start from post #1.")

        indexed = await populate_list_channel_from_destination(
            dest_chan, target_chan, client_1=reader_client, strict_photos_only=strict_mode
        )

        print("\n" + "=" * 70)
        print(f"🎉 CATALOG COMPLETE! {indexed} image posts indexed in [{list_title}].")
        print("=" * 70)

    finally:
        for c in pool.values():
            with contextlib.suppress(Exception):
                await c.disconnect()
        cleanup_temp_files()


# ================================================================
# FEATURE 15: VISUAL PDF CATALOG GENERATOR (SAVED TO RESOURCES)
# ================================================================
async def generate_pdf_catalog_flow():
    """
    Scans all images in any chosen channel (saved or outside), compiles them into a
    PDF, and saves directly to Google Drive under 'TelegramBackup/Resources/PDFs/'.
    Includes ALL photos (including full albums), with FloodWait protection on history and downloads.
    Offers two styles:
      1. Pure Photo Book (Full-page clean images only)
      2. Visual Catalog (Image + Caption + Clickable Telegram Link)
    """
    print("\n" + "=" * 70)
    print("📑 GENERATE PDF IMAGE CATALOG (SAVED TO GOOGLE DRIVE RESOURCES)")
    print("=" * 70)

    accounts = db.list_accounts()
    if not accounts:
        print("❌ Register an account first (Option 2).")
        return

    channels = db.list_channels()
    chosen_chan = None

    print("\nSelect Channel to compile into a PDF:")
    for idx, c in enumerate(channels, 1):
        completed_tag = " [COMPLETED ✅]" if c.get("is_completed") else ""
        badge = get_channel_account_badge(c['channel_id'])
        print(f"  {idx}. [{c['channel_type'].upper()}]{completed_tag} {c['title']} ({c['channel_id']}) {badge}")
    print("   0. 🌐 Enter an Outside Channel (@username, t.me link, or Channel ID)")

    pick = safe_int_input(f"Choice (0-{len(channels)}): ", 0, len(channels))
    if pick is None:
        return

    pool = {}
    pdf_build_dir = None
    try:
        if pick == 0:
            locator = input("Enter @username, t.me/... link, or Channel ID (-100...): ").strip()
            if not locator or locator.lower() == "cancel":
                return
            try:
                acc, client, peer, chosen_chan = await find_working_account_for_channel(
                    locator, role="PDF Scanner", require_can_post=False, pool=pool
                )
            except Exception as exc:
                print(f"❌ Could not resolve outside channel: {exc}")
                return
        else:
            selected_chan = channels[pick - 1]
            try:
                acc, client, peer, chosen_chan = await find_working_account_for_channel(
                    selected_chan, role="PDF Scanner", require_can_post=False, pool=pool
                )
            except Exception as exc:
                print(f"❌ {exc}")
                return

        chan_id = int(chosen_chan["channel_id"])
        chan_entity = await client.get_entity(peer)
        client.flood_sleep_threshold = 60

        # Prompt for PDF Rendering Style
        print("\nSelect PDF Style:")
        print("  1. 🖼️ Pure Photo Book (Full-page clean images only, no captions/links)")
        print("  2. 📑 Visual Catalog (Image + Caption + Clickable Telegram Link)")
        pdf_style_choice = safe_int_input("Style (1 or 2): ", 1, 2)
        if pdf_style_choice is None:
            return

        clean_title = re.sub(r"[^\w\s-]", "_", chosen_chan["title"]).strip()
        timestamp = time.strftime("%Y%m%d_%H%M%S")
        style_suffix = "PhotoBook" if pdf_style_choice == 1 else "Catalog"
        pdf_filename = f"{clean_title}_{style_suffix}_{timestamp}.pdf"
        pdf_filepath = PDF_DIR / pdf_filename

        pdf_build_dir = TEMP_FOLDER / f"pdf_build_{clean_title}_{timestamp}"
        pdf_build_dir.mkdir(parents=True, exist_ok=True)

        print(f"\n📂 Destination Folder : Google Drive → TelegramBackup/Resources/PDFs/")
        print(f"📄 Output File        : {pdf_filename}")
        print("🔍 Scanning channel for all image messages (with FloodWait protection)...")

        image_messages = []
        album_captions = {}
        scan_offset = 0

        # Flood-safe iterative scan over entire channel history
        while True:
            try:
                chunk_count = 0
                async for m in client.iter_messages(peer, offset_id=scan_offset, reverse=True, limit=100):
                    scan_offset = m.id
                    chunk_count += 1

                    # Track album caption if present
                    if m.grouped_id is not None and (m.raw_text or "").strip():
                        if m.grouped_id not in album_captions:
                            album_captions[m.grouped_id] = (m.raw_text or "").strip()

                    # Collect EVERY photo/image (do not drop photos in albums!)
                    if is_image_post(m):
                        image_messages.append(m)
                        if len(image_messages) % 100 == 0:
                            print(f"\r\033[K🔍 Scanned {len(image_messages)} image posts so far (at Msg #{m.id})...", end="", flush=True)

                if chunk_count == 0:
                    break
                await asyncio.sleep(0.04)  # Pacing between chunks to prevent flood triggers
            except FLOOD_ERRORS as f_exc:
                wait_s = flood_seconds(f_exc)
                print(f"\n⏳ Telegram scan pacing: waiting {wait_s}s (at Msg #{scan_offset})...")
                await asyncio.sleep(wait_s + 1.0)
                continue
            except Exception as scan_exc:
                logger.warning("History scan warning at offset %s: %s", scan_offset, scan_exc)
                break

        total_images = len(image_messages)
        print(f"\r\033[K✅ Complete! Found {total_images} total image(s). Assembling PDF in memory-safe batches...")
        if total_images == 0:
            print("No images found in this channel.")
            return

        margin = 18 if pdf_style_choice == 1 else 36
        doc = SimpleDocTemplate(
            str(pdf_filepath),
            pagesize=A4,
            leftMargin=margin,
            rightMargin=margin,
            topMargin=margin,
            bottomMargin=margin,
        )

        styles = getSampleStyleSheet()
        title_style = ParagraphStyle(
            "CatalogTitle", parent=styles["Heading1"], fontSize=16, leading=20,
            textColor=colors.HexColor("#1A365D"), alignment=1,
        )
        caption_style = ParagraphStyle(
            "CatalogCaption", parent=styles["Normal"], fontSize=10, leading=14,
            textColor=colors.HexColor("#2D3748"),
        )
        link_style = ParagraphStyle(
            "CatalogLink", parent=styles["Normal"], fontSize=10, leading=14,
            textColor=colors.HexColor("#2B6CB0"), alignment=1,
        )

        story = []
        if pdf_style_choice == 2:
            story.append(Paragraph(f"<b>{chosen_chan['title']} — Image Catalog</b>", title_style))
            story.append(Spacer(1, 15))

        page_w, page_h = A4
        max_img_w = max(50.0, page_w - (margin * 2) - 24.0)
        max_img_h = max(50.0, page_h - (margin * 2) - (240.0 if pdf_style_choice == 2 else 24.0))

        processed_count = 0
        for msg in image_messages:
            processed_count += 1
            if processed_count % 5 == 0 or processed_count == total_images:
                print(f"\r\033[K📑 Processing image {processed_count}/{total_images} (Msg #{msg.id})...", end="", flush=True)

            temp_img_path = pdf_build_dir / f"pdf_tmp_{msg.id}.jpg"
            dl_path = None

            # Flood-safe download with automatic retries
            for dl_attempt in range(3):
                try:
                    dl_path = await client.download_media(msg, file=str(temp_img_path))
                    break
                except FLOOD_ERRORS as dl_flood:
                    wait_s = flood_seconds(dl_flood)
                    print(f"\n⏳ Telegram download wait {wait_s}s on Msg #{msg.id}...")
                    await asyncio.sleep(wait_s + 1.0)
                except Exception as dl_err:
                    logger.warning("Download error on Msg #%s: %s", msg.id, dl_err)
                    break

            if not dl_path or not os.path.exists(dl_path):
                continue

            try:
                with PILImage.open(dl_path) as im:
                    im_rgb = im.convert("RGB")
                    w, h = im_rgb.size
                    if w <= 0 or h <= 0:
                        continue
                    im_rgb.save(dl_path, "JPEG", quality=85)

                scale = min(max_img_w / w, max_img_h / h, 1.0)
                final_w = round(w * scale, 2)
                final_h = round(h * scale, 2)

                story.append(RLImage(str(dl_path), width=final_w, height=final_h))

                if pdf_style_choice == 2:
                    post_link = get_post_direct_link(chan_entity, chan_id, msg.id)
                    raw_cap = (msg.raw_text or "").strip()
                    if not raw_cap and msg.grouped_id in album_captions:
                        raw_cap = album_captions[msg.grouped_id]

                    if len(raw_cap) > 300:
                        raw_cap = raw_cap[:297] + "…"
                    caption_html = raw_cap.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\n", "<br/>")

                    story.append(Spacer(1, 10))
                    if caption_html:
                        story.append(Paragraph(caption_html, caption_style))
                        story.append(Spacer(1, 6))
                    story.append(Paragraph(f'<b><a href="{post_link}">🔗 Click to Open Post #{msg.id} in Telegram</a></b>', link_style))

                story.append(PageBreak())

            except Exception as img_err:
                logger.warning("PDF conversion error on Msg %s: %s", msg.id, img_err)

        if story and isinstance(story[-1], PageBreak):
            story.pop()

        print(f"\n💾 Rendering {len(story)} element(s) into PDF directly to Google Drive...")
        doc.build(story)
        sync_database_to_drive(force=True)
        gc.collect()

        print("\n" + "=" * 70)
        print(f"🎉 PDF READY!")
        print(f"📁 Saved at : Google Drive → TelegramBackup/Resources/PDFs/{pdf_filename}")
        print(f"📄 Images   : {processed_count}/{total_images} included")
        print("=" * 70)

    finally:
        for c in pool.values():
            with contextlib.suppress(Exception):
                await c.disconnect()
        if pdf_build_dir and pdf_build_dir.exists():
            shutil.rmtree(pdf_build_dir, ignore_errors=True)
        cleanup_temp_files()


# ================================================================
# FEATURE 16: INCREMENTAL UPDATE SYNC FOR COMPLETED CHANNELS
# ================================================================
async def sync_completed_channel_updates_flow():
    """
    Checks channels marked as COMPLETED, identifies if new posts appeared
    in the source channel past the cursor, syncs only the new additions,
    and automatically updates the associated List Channel if one exists!
    """
    print("\n" + "=" * 70)
    print("🔄 CHECK & SYNC UPDATES FOR COMPLETED CHANNELS")
    print("=" * 70)

    channels = db.list_channels()
    completed_dests = [c for c in channels if c["channel_type"] == "destination" and c.get("is_completed") and not is_list_channel(c)]
    if not completed_dests:
        completed_dests = [c for c in channels if c["channel_type"] == "destination"]

    if not completed_dests:
        print("❌ No destination channels found.")
        return

    print("\nSelect the Backup Channel to check for new updates:")
    for idx, d in enumerate(completed_dests, 1):
        status_tag = " [COMPLETED ✅]" if d.get("is_completed") else " [IN-PROGRESS ⏳]"
        badge = get_channel_account_badge(d['channel_id'])
        print(f"  {idx}. {d['title']} ({d['channel_id']}){status_tag} {badge}")
    pick = safe_int_input("Choice #: ", 1, len(completed_dests))
    if pick is None:
        return
    dest_chan = completed_dests[pick - 1]
    dst_id = int(dest_chan["channel_id"])

    # Find the matching source channel from existing cursors
    activity = cursor_activity(dst_id)
    sources = [c for c in channels if c["channel_type"] == "source" and c["channel_id"] in activity]
    if not sources:
        sources = [c for c in channels if c["channel_type"] == "source"]

    if not sources:
        print("❌ No source channel matched to this destination.")
        return

    source_chan = sources[0]
    src_id = int(source_chan["channel_id"])

    pool = {}
    try:
        acc, client, s_peer, source_chan = await find_working_account_for_channel(
            source_chan, role="Source Update Checker", require_can_post=False, pool=pool
        )
        processed_set, resume_offset = db.load_progress(src_id, dst_id)

        latest_msg = await client.get_messages(s_peer, limit=1)
        latest_id = latest_msg[0].id if latest_msg else 0

        print(f"\n📊 Channel Sync Check:")
        print(f" • Source Channel  : {source_chan['title']} (Latest Post ID: #{latest_id:,})")
        print(f" • Backup Progress : #{resume_offset:,} transferred out of ~{latest_id:,}")

        if latest_id <= resume_offset:
            print("\n✅ This channel is 100% UP TO DATE! No new posts found in the source channel.")
            list_chan = find_associated_list_channel(dst_id, dest_chan["title"])
            if list_chan:
                print(f"🔎 Checking if associated List Channel [{list_chan['title']}] is also fully synced...")
                await populate_list_channel_from_destination(dest_chan, list_chan)
            return

        new_count = latest_id - resume_offset
        print(f"\n🔔 Found ~{new_count} new message(s)! Starting catch-up backup to [{dest_chan['title']}]...")
        await execute_backup_flow(preselected_source=source_chan, preselected_dest=dest_chan)

        list_chan = find_associated_list_channel(dst_id, dest_chan["title"])
        if list_chan:
            print("\n" + "=" * 70)
            print(f"🤖 [Auto-List Sync] Detected associated List Channel: [{list_chan['title']}]!")
            print(f"   Reviewing new content and updating [{list_chan['title']}]...")
            print("=" * 70)
            await populate_list_channel_from_destination(dest_chan, list_chan)

    finally:
        for c in pool.values():
            with contextlib.suppress(Exception):
                await c.disconnect()


# ================================================================
# INTERACTIVE CLI DASHBOARD
# ================================================================

# ================================================================
# FEATURE 17: AUTO-CREATE BACKUP CHANNELS (DESTINATION ± LIST MULTIPLIER)
# ================================================================
async def safe_create_channel_with_retry(client, title: str, about: str):
    """Creates a broadcast channel with automatic FloodWait retry protection."""
    for attempt in range(5):
        try:
            res = await client(CreateChannelRequest(
                title=title,
                about=about,
                broadcast=True,
                megagroup=False,
            ))
            return res.chats[0]
        except FLOOD_ERRORS as f_err:
            wait_s = flood_seconds(f_err)
            print(f"\n⏳ Telegram channel creation pacing: waiting {wait_s}s...")
            await asyncio.sleep(wait_s + 1.0)
        except Exception as exc:
            if "FLOOD_WAIT" in str(exc).upper():
                wait_s = 5
                print(f"\n⏳ Pacing wait {wait_s}s...")
                await asyncio.sleep(wait_s)
                continue
            raise
    raise RuntimeError(f"Could not create channel [{title}] after multiple attempts.")


async def auto_create_backup_channels_flow():
    """
    Automated Provisioning Engine:
    Select a Source Channel -> specify number of backup channels to create (e.g. 1, 2, 5) ->
    Choose structure:
      Option 1: Destination Channel only (without List Channel)
      Option 2: Destination Channel + matching List Channel
    Creates broadcast channels with FloodWait protection and idempotency checks so that
    interrupted runs resume seamlessly without duplicates.
    """
    print("\n" + "=" * 70)
    print("✨ AUTO-CREATE BACKUP CHANNELS (DESTINATION ± LIST MULTIPLIER)")
    print("=" * 70)

    accounts = db.list_accounts()
    if not accounts:
        print("❌ Register at least one Telegram account first (Option 2).")
        return

    channels = db.list_channels()
    sources = [c for c in channels if c.get("channel_type") == "source" and not is_list_channel(c)]

    print("\nSelect the original Source Channel to create backup channels for:")
    for idx, s in enumerate(sources, 1):
        badge = get_channel_account_badge(s["channel_id"])
        print(f"  {idx}. [SOURCE] {s['title']} ({s['channel_id']}) {badge}")
    print("   0. 🌐 Enter an Outside Channel (@username, t.me link, or Channel ID)")

    pick = safe_int_input(f"Choice (0-{len(sources)}): ", 0, len(sources))
    if pick is None:
        return

    pool = {}
    try:
        if pick == 0:
            locator = input("Enter @username, t.me/... link, or Channel ID (-100...): ").strip()
            if not locator or locator.lower() == "cancel":
                return
            try:
                creator_acc, creator_client, src_peer, src_chan = await find_working_account_for_channel(
                    locator, role="Source Reader", require_can_post=False, pool=pool
                )
            except Exception as exc:
                print(f"❌ Could not resolve outside channel: {exc}")
                return
        else:
            selected_source = sources[pick - 1]
            try:
                creator_acc, creator_client, src_peer, src_chan = await find_working_account_for_channel(
                    selected_source, role="Source Reader", require_can_post=False, pool=pool
                )
            except Exception as exc:
                print(f"❌ {exc}")
                return

        creator_client.flood_sleep_threshold = 60
        src_title = src_chan.get("title", "Channel").strip()
        print(f"\nTarget Source Channel: [{src_title}]")

        # Ask: How many backup channels?
        num_copies = safe_int_input("\nHow many backup channels do you want to create for this channel? (e.g. 1, 2, 5): ", 1, 20)
        if not num_copies:
            return

        # Ask: Structure option
        print("\nChoose Backup Channel Structure:")
        print("  1. 📁 Create Destination Channel only (without List Channel)")
        print("  2. 📑 Create Destination Channel + matching List Channel")
        struct_choice = safe_int_input("Choice (1 or 2): ", 1, 2)
        if not struct_choice:
            return
        include_list = (struct_choice == 2)

        clean_base = src_title
        if clean_base.lower().endswith(" source"):
            clean_base = clean_base[:-7].strip()

        # Build existing channels lookup for idempotency
        existing_dests = {c["title"].strip().lower(): c for c in db.list_channels("destination")}

        created_dests = []
        created_lists = []
        other_accs = [a for a in accounts if a["phone"] != creator_acc["phone"]]

        for i in range(1, num_copies + 1):
            if num_copies == 1:
                dest_title = f"{clean_base} Destination"
            else:
                dest_title = f"{clean_base} Backup {i}"

            print(f"\n📢 [{i}/{num_copies}] Setting up Destination Channel: [{dest_title}]...")

            # Check if destination channel already exists
            dest_entity = None
            dest_marked_id = None
            if dest_title.strip().lower() in existing_dests:
                existing_c = existing_dests[dest_title.strip().lower()]
                dest_marked_id = int(existing_c["channel_id"])
                try:
                    dest_entity = await creator_client.get_entity(dest_marked_id)
                    print(f"ℹ️ Found existing channel in database: [{dest_title}] ({dest_marked_id}), reusing...")
                except Exception:
                    dest_entity = None

            if dest_entity is None:
                # Also check active dialogs
                async for d in creator_client.iter_dialogs(limit=50):
                    if d.is_channel and d.name.strip().lower() == dest_title.strip().lower():
                        dest_entity = d.entity
                        dest_marked_id = marked_channel_id(dest_entity)
                        print(f"ℹ️ Found existing channel in Telegram: [{dest_title}] ({dest_marked_id}), reusing...")
                        break

            if dest_entity is None:
                dest_entity = await safe_create_channel_with_retry(
                    creator_client,
                    dest_title,
                    f"Official Backup for {src_title}",
                )
                dest_marked_id = marked_channel_id(dest_entity)
                print(f"✅ Channel Created: [{dest_title}] ({dest_marked_id})")

            created_dests.append((dest_title, dest_marked_id))

            # Invite & Promote all other accounts to Co-Admin
            for alt_acc in other_accs:
                try:
                    if alt_acc["phone"] not in pool:
                        c_alt = make_string_client(alt_acc["session_string"], alt_acc["api_id"], alt_acc["api_hash"])
                        setattr(c_alt, "_oai_account_phone", alt_acc["phone"])
                        c_alt.flood_sleep_threshold = 60
                        await c_alt.connect()
                        pool[alt_acc["phone"]] = c_alt
                    alt_client = pool[alt_acc["phone"]]
                    me_alt = await alt_client.get_me()

                    with contextlib.suppress(UserAlreadyParticipantError, Exception):
                        await creator_client(InviteToChannelRequest(dest_entity, [me_alt]))

                    full_admin = ChatAdminRights(
                        change_info=True, post_messages=True, edit_messages=True,
                        delete_messages=True, ban_users=True, invite_users=True,
                        pin_messages=True, add_admins=True, manage_call=True,
                    )
                    for _ in range(3):
                        try:
                            await creator_client(EditAdminRequest(
                                channel=dest_entity, user_id=me_alt, admin_rights=full_admin, rank="Co-Admin"
                            ))
                            break
                        except FLOOD_ERRORS as f_err:
                            await asyncio.sleep(flood_seconds(f_err) + 1.0)

                    inp_alt = await alt_client.get_input_entity(dest_entity)
                    db.save_channel_access(
                        alt_acc["phone"], dest_marked_id, "destination", int(inp_alt.access_hash),
                        title=dest_title, can_read=1, can_post=1, is_admin=1, is_owner=0
                    )
                except Exception as exc:
                    logger.debug("Co-admin note for %s in %s: %s", alt_acc.get("phone"), dest_title, exc)

            db.add_channel(dest_marked_id, dest_title, "destination", username=getattr(dest_entity, "username", None))
            inp_creator = await creator_client.get_input_entity(dest_entity)
            db.save_channel_access(
                creator_acc["phone"], dest_marked_id, "destination", int(inp_creator.access_hash),
                title=dest_title, can_read=1, can_post=1, is_admin=1, is_owner=1
            )
            print(f"   👥 All registered accounts linked & promoted to Co-Admin in [{dest_title}]")

            # If Option 2: Also create matching List Channel
            if include_list:
                list_title = f"{dest_title} list"
                print(f"📑 Setting up matching List Channel: [{list_title}]...")

                list_entity = None
                list_marked_id = None
                if list_title.strip().lower() in existing_dests:
                    existing_l = existing_dests[list_title.strip().lower()]
                    list_marked_id = int(existing_l["channel_id"])
                    try:
                        list_entity = await creator_client.get_entity(list_marked_id)
                        print(f"ℹ️ Found existing list channel in database: [{list_title}] ({list_marked_id}), reusing...")
                    except Exception:
                        list_entity = None

                if list_entity is None:
                    async for d in creator_client.iter_dialogs(limit=50):
                        if d.is_channel and d.name.strip().lower() == list_title.strip().lower():
                            list_entity = d.entity
                            list_marked_id = marked_channel_id(list_entity)
                            print(f"ℹ️ Found existing list channel in Telegram: [{list_title}] ({list_marked_id}), reusing...")
                            break

                if list_entity is None:
                    await asyncio.sleep(2.0)  # Pacing between destination and list channel
                    list_entity = await safe_create_channel_with_retry(
                        creator_client,
                        list_title,
                        f"Official Image Index & Directory for {dest_title}",
                    )
                    list_marked_id = marked_channel_id(list_entity)
                    print(f"✅ List Channel Created: [{list_title}] ({list_marked_id})")

                created_lists.append((list_title, list_marked_id))

                for alt_acc in other_accs:
                    try:
                        alt_client = pool[alt_acc["phone"]]
                        me_alt = await alt_client.get_me()
                        with contextlib.suppress(UserAlreadyParticipantError, Exception):
                            await creator_client(InviteToChannelRequest(list_entity, [me_alt]))
                        for _ in range(3):
                            try:
                                await creator_client(EditAdminRequest(
                                    channel=list_entity, user_id=me_alt, admin_rights=full_admin, rank="Co-Admin"
                                ))
                                break
                            except FLOOD_ERRORS as f_err:
                                await asyncio.sleep(flood_seconds(f_err) + 1.0)
                        inp_alt_l = await alt_client.get_input_entity(list_entity)
                        db.save_channel_access(
                            alt_acc["phone"], list_marked_id, "destination", int(inp_alt_l.access_hash),
                            title=list_title, can_read=1, can_post=1, is_admin=1, is_owner=0
                        )
                    except Exception as exc:
                        logger.debug("Co-admin list note for %s: %s", alt_acc.get("phone"), exc)

                db.add_channel(list_marked_id, list_title, "destination", username=getattr(list_entity, "username", None))
                inp_creator_l = await creator_client.get_input_entity(list_entity)
                db.save_channel_access(
                    creator_acc["phone"], list_marked_id, "destination", int(inp_creator_l.access_hash),
                    title=list_title, can_read=1, can_post=1, is_admin=1, is_owner=1
                )
                print(f"   👥 All registered accounts linked & promoted to Co-Admin in [{list_title}]")

            await asyncio.sleep(3.5)  # Telegram rate limit safety spacing between copies

        sync_database_to_drive(force=True)

        print("\n" + "=" * 70)
        print("🎉 JOB COMPLETED!")
        print(f"Configured {len(created_dests)} Destination Channel(s):")
        for dt, did in created_dests:
            print(f"  • {dt} ({did})")
        if created_lists:
            print(f"Configured {len(created_lists)} matching List Channel(s):")
            for lt, lid in created_lists:
                print(f"  • {lt} ({lid})")
        print("All channels are saved to Google Drive database and ready for immediate use!")
        print("=" * 70)

    finally:
        for c in pool.values():
            with contextlib.suppress(Exception):
                await c.disconnect()
        cleanup_temp_files()



async def rebrand_configuration_menu():
    """
    Interactive CLI menu for Video Rebranding, Dynamic Watermarking & Caption Rewriting.
    """
    while True:
        rules = load_rebrand_rules()
        enabled = rules.get("enabled", False)
        mode = rules.get("thumbnail_mode", 1)
        mode_names = {
            0: "0 (Disabled — keep source thumbnails)",
            1: "1 (Selective/Hybrid — custom cover on relayed/protected videos only) [DEFAULT]",
            2: "2 (Full Video Rebrand — relay 100% of videos to attach custom cover)"
        }
        thumb_path = rules.get("thumbnail_path", "Resources/Thumbnails/cover.jpg")
        p = Path(thumb_path)
        if not p.is_absolute():
            p = BASE_DIR / p
        thumb_exists = p.exists() and p.is_file()

        u_map = rules.get("username_replacements", {})
        l_map = rules.get("link_replacements", {})
        footer = rules.get("custom_footer", "")

        print("\n" + "=" * 70)
        print("🎨 VIDEO REBRANDING, WATERMARKING & CAPTION REWRITER")
        print("=" * 70)
        print(f"Status            : {'[ENABLED ✅]' if enabled else '[DISABLED ❌]'}")
        print(f"Thumbnail Mode    : {mode_names.get(mode, str(mode))}")
        print(f"Cover Image Path  : {thumb_path}")
        print(f"Cover Image File  : {'✅ Found (' + str(p) + ')' if thumb_exists else '❌ File not found (' + str(p) + ')'}")
        print(f"Rules Config File : {REBRAND_RULES_FILE}")
        print(f"Username Replacements ({len(u_map)}):")
        for u_old, u_new in list(u_map.items())[:5]:
            print(f"   • {u_old} ➔ {u_new if u_new else '[DELETED]'}")
        if len(u_map) > 5:
            print(f"   ... and {len(u_map) - 5} more")
        print(f"Link Replacements ({len(l_map)}):")
        for l_old, l_new in list(l_map.items())[:5]:
            print(f"   • {l_old} ➔ {l_new if l_new else '[DELETED]'}")
        if len(l_map) > 5:
            print(f"   ... and {len(l_map) - 5} more")
        print(f"Custom Footer     : {repr(footer)}")
        print("-" * 70)
        print("1. Toggle Engine (Enable / Disable)")
        print("2. Change Thumbnail Mode (0 = Off, 1 = Hybrid, 2 = Full Video Rebrand)")
        print("3. Edit / Set Custom Footer")
        print("4. Reload rules from rebrand_rules.json")
        print("0. Return to Main Dashboard")
        print("=" * 70)

        choice = input("Choice (0-4): ").strip()
        if choice in ("0", ""):
            break
        elif choice == "1":
            rules["enabled"] = not enabled
            save_rebrand_rules(rules)
            print(f"✅ Rebranding Engine is now {'ENABLED' if rules['enabled'] else 'DISABLED'}.")
        elif choice == "2":
            print("\nSelect Thumbnail Policy:")
            print("  0. Off (Leave all source thumbnails intact)")
            print("  1. Hybrid / Relayed Only (Attach custom cover to protected/relayed videos)")
            print("  2. Full Video Rebrand (Route 100% of videos to relay so EVERY video gets custom cover)")
            new_mode = safe_int_input("Choice (0-2): ", 0, 2)
            if new_mode is not None:
                rules["thumbnail_mode"] = new_mode
                save_rebrand_rules(rules)
                print(f"✅ Thumbnail Mode updated to {new_mode}.")
        elif choice == "3":
            new_foot = input("Enter new custom footer (or press Enter to keep current): ").strip()
            if new_foot:
                rules["custom_footer"] = "\n\n" + new_foot if not new_foot.startswith("\n") else new_foot
                save_rebrand_rules(rules)
                print("✅ Custom footer updated.")
        elif choice == "4":
            global _CACHED_REBRAND_RULES, _REBRAND_RULES_MTIME
            _CACHED_REBRAND_RULES = None
            _REBRAND_RULES_MTIME = 0
            load_rebrand_rules()
            print("✅ Reloaded latest rules from rebrand_rules.json.")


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
            f"Active Dests: {sum(1 for c in chans if c['channel_type']=='destination' and not c.get('is_completed'))} | "
            f"Completed: {sum(1 for c in chans if c['channel_type']=='destination' and c.get('is_completed'))}"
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
        print("12. Refresh ALL Account ✕ Channel Permissions")
        print("13. Change Channel Status (SOURCE ↔ DESTINATION)")
        print("14. Create & Populate Image List Channel (\"<Destination Title> list\")")
        print("15. Generate Visual PDF Image Catalog (Image + Caption + Clickable Link)")
        print("16. Check & Sync Updates for Completed Channels (Catch-up Mode)")
        print("17. Auto-Create Backup Channels (Destination ± List Multiplier)")
        print("18. Video Rebranding, Watermarks & Caption Rewriter Settings")
        print("=" * 70)

        try:
            choice = input("Select an option (1-18): ").strip()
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
        elif choice == "14":
            await create_image_list_channel_flow()
            await refresh_account_statuses()
        elif choice == "15":
            await generate_pdf_catalog_flow()
        elif choice == "16":
            await sync_completed_channel_updates_flow()
        elif choice == "17":
            await auto_create_backup_channels_flow()
            await refresh_account_statuses()
        elif choice == "18":
            await rebrand_configuration_menu()
        else:
            print("❌ Invalid option. Choose 1-18.")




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
        "find_working_account_for_channel",
        "populate_list_channel_from_destination",
        "create_image_list_channel_flow",
        "generate_pdf_catalog_flow",
        "sync_completed_channel_updates_flow",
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
    # Keep this target in a separately named local: the variable `function` is
    # reassigned below for sync_database_to_drive. Reusing it in the closure
    # caused _upsert_transfer_record calls to invoke sync_database_to_drive
    # instead, raising TypeError for keywords such as dest_msg_id.
    record_function = globals().get("_upsert_transfer_record")
    if record_function is not None and not getattr(record_function, "_diag_wrapped", False):
        import functools
        @functools.wraps(record_function)
        def transfer_record_wrapper(*args, **kwargs):
            started = time.monotonic()
            bound = _diag_arguments(record_function, args, kwargs)
            try:
                result = record_function(*args, **kwargs)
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