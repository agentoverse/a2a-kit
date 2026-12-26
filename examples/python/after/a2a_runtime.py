"""A2A 1.0 runtime for a Python agent. Copied from a2a-kit 0.5.0; it is your file now.

You should not need to edit it: the agent lives in a2a_agent.py, the settings are in README.md.
Tested with a2a-sdk 1.4.1 and uvicorn 0.54.0 on Python 3.10, 3.11 and 3.14.
Licence: Apache-2.0, see the LICENSE file of a2a-kit.

The official SDK speaks the protocol. This file adds what every adapter needs around it: keys, limits,
repeated messages, conversations, sessions, cancel, clean errors, start-up checks and safe commands.
All state is in the memory of this process, so run exactly one process.
"""

# ruff: noqa: E402
from __future__ import annotations

import argparse
import asyncio
import atexit
import contextlib
import contextvars
import hashlib
import hmac
import inspect
import ipaddress
import json
import logging
import mimetypes
import os
import re
import signal
import subprocess
import threading
import time
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from fnmatch import fnmatchcase
from importlib import metadata
from pathlib import Path
from typing import Any, NamedTuple
from urllib.parse import parse_qs, urlsplit


def _check_packages(**least: str) -> None:
    """The SDK does not ask for a minimum version of all its packages. With an old one the server would start, and
    then fail at the first stream."""
    for name, wanted in least.items():
        name, found = name.replace("_", "-"), "0"
        with contextlib.suppress(metadata.PackageNotFoundError):
            found = metadata.version(name)
        if [int(n) for n in re.findall(r"\d+", found)[:3]] < [int(n) for n in wanted.split(".")]:
            found = "it is not installed" if found == "0" else f"{found} is installed"
            raise ImportError(
                f"a2a_runtime needs {name} {wanted} or newer, but {found}. If your project pins an older FastAPI or "
                "Starlette, do not upgrade it: put the A2A files in an environment of their own and call the agent from "
                'there (a bridge). See "Install" in README.md.'
            )


_check_packages(a2a_sdk="1.3.1", sse_starlette="3.2.1", uvicorn="0.23")  # the oldest ones that pass the tests

import uvicorn
from google.protobuf.json_format import MessageToDict, ParseDict, ParseError
from google.protobuf.struct_pb2 import Value
from starlette.applications import Starlette
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

from a2a.auth.user import User
from a2a.server.agent_execution import AgentExecutor, RequestContext, SimpleRequestContextBuilder
from a2a.server.context import ServerCallContext
from a2a.server.events import EventQueue
from a2a.server.request_handlers import DefaultRequestHandler
from a2a.server.request_handlers.response_helpers import agent_card_to_dict
from a2a.server.routes.common import DefaultServerCallContextBuilder
from a2a.server.routes.jsonrpc_dispatcher import JsonRpcDispatcher
from a2a.server.tasks import InMemoryTaskStore, TaskUpdater
from a2a.types import (
    AgentCard,
    AgentInterface,
    Artifact,
    CancelTaskRequest,
    GetTaskRequest,
    HTTPAuthSecurityScheme,
    ListTasksResponse,
    Message,
    Part,
    Role,
    SecurityRequirement,
    SecurityScheme,
    SendMessageRequest,
    StringList,
    SubscribeToTaskRequest,
    Task,
    TaskState,
)
from a2a.utils.error_handlers import build_error_details
from a2a.utils.errors import (
    JSON_RPC_ERROR_CODE_MAP,
    A2AError,
    ContentTypeNotSupportedError,
    InternalError,
    InvalidParamsError,
    InvalidRequestError,
    JSONParseError,
    MethodNotFoundError,
    TaskNotFoundError,
    UnsupportedOperationError,
    VersionNotSupportedError,
)

__all__ = [
    "A2A", "CommandResult", "Conversation", "Data", "File", "Program", "StartError", "Turn", "approved", "ask", "done",
    "failed", "rejected", "run_command", "safe_arg", "safe_path", "serve", "start_command",
]  # fmt: skip

log = logging.getLogger("a2a_runtime")
logging.getLogger("a2a.server.routes.jsonrpc_dispatcher").setLevel(logging.ERROR)  # we log each refusal ourselves

RPC_PATH = "/a2a"
FILE_BODY_BYTES = 10 * 1024 * 1024  # the largest request when the card takes files
CARD_PATH = "/.well-known/agent-card.json"
VERSION = "1.0"
MAX_SEEN = 10_000  # remembered messageIds per caller, and ids of conversations that are gone
MAX_ID = 256  # characters in a messageId, contextId or taskId
BODY_SECONDS = 30  # time for a caller to send its request
STOP_SECONDS = 4  # how long a cancel waits for the work to stop; some callers give up after 5
CLOSE_SECONDS = 3  # how long the close() of a session may take
EXIT_SECONDS = 9  # how long a shutdown may take in all; `docker stop` kills after 10
SWEEP_SECONDS = 60  # how often what is too old is looked for
CHUNK_SECONDS = 0.05  # streamed text is sent at most this often
STATUS_SECONDS = 0.25  # the same for progress()
KEEP_BYTES = 64 * 1024 * 1024  # memory for the finished tasks of one caller, and again for its open questions
GENERIC_FAILURE = "The agent could not finish this request because of an internal error."
SERVICE = "A service that this agent uses, such as its model,"
FORGOTTEN = "(Note: the earlier conversation is gone. The agent began a new one.)"
UNANSWERED = "The question was not answered in time."
AGENTOVERSE_SECONDS = 205  # it waits so long for one message, unless the card declares its task transport
TASK_TRANSPORT = "urn:agentoverse:extensions:task-transport:v1"
KEY_SETTINGS = ("A2A_API_KEY", "A2A_API_KEYS", "A2A_API_KEYS_FILE")
FINAL = {
    TaskState.TASK_STATE_COMPLETED,
    TaskState.TASK_STATE_FAILED,
    TaskState.TASK_STATE_CANCELED,
    TaskState.TASK_STATE_REJECTED,
}
WAITING_FOR_CALLER = {TaskState.TASK_STATE_INPUT_REQUIRED, TaskState.TASK_STATE_AUTH_REQUIRED}


# ---------------------------------------------------------------- what handle(turn) sees and returns


@dataclass(frozen=True)
class File:
    """A file in a message or in an answer. A name from a caller is untrusted: use safe_path() before writing."""

    name: str
    content: bytes
    media_type: str = ""


@dataclass(frozen=True)
class Data:
    """A JSON value in a message."""

    value: Any


class Conversation(dict):
    """Your store for one conversation of one caller. It is empty (is_new) at the start and after it expired.
    When it is dropped, and at shutdown, the runtime calls close() of the values that have it."""

    _forgotten = _told = False

    @property
    def is_new(self) -> bool:
        return not self

    @property
    def forgotten(self) -> bool:
        """The caller used this contextId before, and what was stored or its session is gone. Say so in the answer.
        If you never read this, the runtime adds a sentence. Read it after turn.session()."""
        self._told = self._told or self._forgotten
        return self._forgotten


@dataclass(frozen=True)
class Result:
    state: int
    text: str = ""
    files: Sequence[File] = ()
    data: Any = None
    pending: Any = None


def _text(value: Any) -> str:
    """Any value as text that can be sent. Half characters from cut-off model output become "?"."""
    return "" if value is None else str(value).encode("utf-8", "replace").decode()


def done(text: str = "", files: Sequence[File] = (), data: Any = None) -> Result:
    """The work succeeded. `text` is the full answer; `data` is any JSON value."""
    return Result(TaskState.TASK_STATE_COMPLETED, _text(text), files, data)


def failed(text: str) -> Result:
    """The work failed. `text` tells the caller the real cause."""
    return Result(TaskState.TASK_STATE_FAILED, _text(text))


def rejected(text: str) -> Result:
    """The agent refuses this request on purpose."""
    return Result(TaskState.TASK_STATE_REJECTED, _text(text))


def ask(question: str, state: Any = True, files: Sequence[File] = (), data: Any = None) -> Result:
    """The caller must answer first. `state` is what you need to go on; the answer arrives with it as turn.pending.
    When the question is dropped (cancel, too old, shutdown), state.close() is called. If there is none, the session
    of the conversation ends, because it may still wait for the answer. `files` and `data` go out with the question."""
    pending = True if state is None else state
    return Result(TaskState.TASK_STATE_INPUT_REQUIRED, _text(question), files, data, pending)


class _Sent:
    """What progress() and stream() return, so that both `turn.stream(x)` and `await turn.stream(x)` work."""

    def __await__(self):
        return asyncio.sleep(0).__await__()


@dataclass
class Turn:
    """One message from a caller."""

    text: str  # all text parts, and the address of each url part (never fetched), one per line
    parts: list[File | Data]
    caller: str  # name of the key's owner, or "anonymous"
    context_id: str
    task_id: str
    interactive: bool  # False: nobody can answer a question, so ask() becomes a failure
    metadata: dict[str, Any]
    conversation: Conversation = field(default_factory=Conversation)
    pending: Any = None  # the state of the ask() that this message answers
    cancelled: threading.Event = field(default_factory=threading.Event)  # for code in a thread
    _run: Any = field(default=None, repr=False)

    def progress(self, text: str) -> _Sent:
        """Show a short status while the work goes on; only the newest counts. May be called from a thread."""
        self._run.post("progress", _text(text))
        return _Sent()

    def stream(self, delta: str) -> _Sent:
        """Send a piece of the answer. Callers that do not stream get all pieces at the end."""
        if delta:  # model libraries also send None and empty pieces
            self._run.post("delta", _text(delta))
        return _Sent()

    async def in_thread(self, function: Callable, *args: Any) -> Any:
        """Run blocking code. Python cannot stop a thread, so long code must look at turn.cancelled.is_set()."""
        return await _in_thread(function, *args)

    def session(self, open: Callable[[], Any], idle_seconds: float = 900) -> Awaitable[Any]:
        """The one live thing of this conversation (a process, a client, a thread, a folder): the one that is there,
        or what open() returns. The runtime calls its close() when it was idle for idle_seconds, is dropped or
        replaced, and at shutdown. If it has `alive` and that is false, it is replaced."""
        if threading.get_ident() != self._run.thread:
            raise RuntimeError("Call turn.session() in `async def handle`, then give the session to your thread.")
        return self._run.engine.session(self._run, open, idle_seconds)

    def drop_session(self) -> Awaitable[None]:
        """End the session now: after a cancel or a crash nobody knows what state it is in. The next turn.session()
        opens a new one. May be called from a thread. Await it to wait for close()."""
        run = self._run
        if threading.get_ident() == run.thread:
            return run.engine.drop(run.talk) if run.working else _Sent()
        with contextlib.suppress(RuntimeError):  # the server has already stopped
            run.loop.call_soon_threadsafe(self.drop_session)
        return _Sent()


async def _in_thread(function: Callable, *args: Any, late: Callable[[Any], Any] | None = None) -> Any:
    """`late` gets a result that nobody waits for any more, because of a cancel."""
    future = asyncio.get_running_loop().create_future()

    def deliver(result: Any, error: BaseException | None) -> None:
        if future.done():
            return
        if error is None:
            future.set_result(result)
        else:
            future.set_exception(error)

    def work() -> None:
        result, error = None, None
        try:
            result = context.run(function, *args)
        except Exception as e:
            error = e
        except BaseException as e:  # for example sys.exit() in the agent's code
            error = RuntimeError(f"the code ended with {type(e).__name__}")
        with contextlib.suppress(RuntimeError):  # the server has already stopped
            future.get_loop().call_soon_threadsafe(deliver, result, error)

    context = contextvars.copy_context()
    threading.Thread(target=work, name=f"a2a-{getattr(function, '__name__', 'work')}", daemon=True).start()
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        # The work is over only when the thread is.
        await asyncio.wait({future})
        if not future.cancelled() and not future.exception() and late:
            late(future.result())
        raise


async def _call(function: Callable, *args: Any, late: Callable[[Any], Any] | None = None) -> Any:
    """Code of the agent. An async function runs on the event loop, a plain one in a thread, because it may block."""
    try:
        if inspect.iscoroutinefunction(function) or inspect.iscoroutinefunction(type(function).__call__):
            return await function(*args)
        result = await _in_thread(function, *args, late=late)
        return await result if inspect.isawaitable(result) else result  # for example a lambda, or a decorated function
    except SystemExit:
        raise RuntimeError("the agent's code called sys.exit()") from None  # it would stop the whole server


async def _close(thing: Any, what: str = "close()") -> bool:
    """Calls thing.close(), or `thing` itself when it is a function. False when it failed or took too long."""
    task = asyncio.ensure_future(_call(getattr(thing, "close", thing)))
    ended, _ = await asyncio.wait({task}, timeout=CLOSE_SECONDS)
    error = task.exception() if ended and not task.cancelled() else None
    if not ended:
        task.cancel()
        task.add_done_callback(lambda t: t.cancelled() or t.exception())
        log.error("%s of %s did not end within %s seconds", what, type(thing).__name__, CLOSE_SECONDS)
    elif error:
        log.error("%s of %s failed", what, type(thing).__name__, exc_info=error)
    return bool(ended) and error is None


def _closable(thing: Any) -> bool:
    return callable(getattr(thing, "close", None))


def _alive(session: Any) -> bool:
    try:
        alive = getattr(session, "alive", True)
        return bool(alive() if callable(alive) else alive)
    except Exception:  # else every message of this conversation would fail
        log.exception("`alive` of %s failed. The session is replaced", type(session).__name__)
        return False


class _Refusal(Exception):
    """Ends the turn as rejected. The text is for the caller."""


Handle = Callable[[Turn], "Awaitable[Result] | Result"]


def approved(turn: Turn) -> bool:
    """For a question such as "Delete it?": True only when this message answers it and says nothing but yes.
    Everything else is no. Then do what you kept in turn.pending, never what the message says."""
    yes = re.fullmatch(r"(yes|y|approve|approved)[.!]?", turn.text.strip(), re.IGNORECASE | re.ASCII)
    return turn.pending is not None and not turn.parts and yes is not None


# ---------------------------------------------------------------- settings and start-up checks


class StartError(Exception):
    """The settings are wrong; the server must not start."""


def _number(env: Mapping[str, str], name: str, default: int, least: int = 1) -> int:
    try:
        value = int(env.get(name) or default)
    except ValueError:
        value = least - 1
    if value < least:
        raise StartError(f"{name} must be a whole number of {least} or more.")
    return value


def _is_on(env: Mapping[str, str], name: str) -> bool:
    return env.get(name, "").strip().lower() in ("1", "true", "yes", "on")


def _is_loopback(host: str) -> bool:
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return host == "localhost"


_keys_read: dict[bytes, str] = {}  # what _hide_keys() took out of the environment


def _load_keys(env: Mapping[str, str]) -> dict[bytes, str]:
    """SHA-256 of each key -> name of its owner. Only the hashes stay in memory."""
    if env.get("A2A_KEYS_READ") and not any(env.get(name) for name in KEY_SETTINGS):
        if not _keys_read:  # without this check, the agent would start without keys
            raise StartError("The process that started this one has read the A2A keys and removed them. Load the agent "
                             "in one process only, or set the keys again.")  # fmt: skip
        return _keys_read
    entries = [("A2A_API_KEYS", item) for item in env.get("A2A_API_KEYS", "").split(",")]
    if path := env.get("A2A_API_KEYS_FILE"):
        try:
            lines = Path(path).read_text(encoding="utf-8-sig").splitlines()
        except (OSError, UnicodeDecodeError):
            raise StartError("The file named by A2A_API_KEYS_FILE cannot be read.") from None
        entries += [("A2A_API_KEYS_FILE", item) for line in lines if line[:1] != "#" for item in line.split(",")]
    pairs = [(source, *item.strip().partition(":")[::2]) for source, item in entries if item.strip()]
    if single := env.get("A2A_API_KEY", "").strip():
        pairs.append(("A2A_API_KEY", "default", single))
    keys: dict[bytes, str] = {}
    for source, name, key in pairs:
        name, key = name.strip(), key.strip()
        if not name or not key or not key.isascii() or not key.isprintable() or " " in key:
            raise StartError(f"{source} is not valid. Write name:key, several separated by commas.")
        if keys.setdefault(hashlib.sha256(key.encode()).digest(), name) != name:
            raise StartError(f"{source} gives the same key to two names.")
    if not keys and any(env.get(name) for name in KEY_SETTINGS):
        raise StartError("A key setting is present but holds no key.")
    return keys


def _hide_keys(keys: dict[bytes, str]) -> None:
    """The agent's tools and their programs often get the whole environment. The callers' keys must not be in it."""
    global _keys_read
    if keys:
        _keys_read = keys
        os.environ["A2A_KEYS_READ"] = "1"
    for name in KEY_SETTINGS:
        os.environ.pop(name, None)


@dataclass(frozen=True)
class _Settings:
    url: str
    only_local: bool  # no key is needed because only this computer can call
    keys: dict[bytes, str]
    no_version_ok: bool  # a request without A2A-Version counts as 1.0, against the letter of the spec
    max_body: int
    task_seconds: int
    max_running: int
    max_waiting: int
    max_sessions: int
    keep_seconds: int
    keep_max: int

    @classmethod
    def load(cls, env: Mapping[str, str], host: str | None, port: int) -> _Settings:
        """`host` is None when the agent is mounted in another server, whose address we cannot see."""
        keys = _load_keys(env)
        url = (env.get("A2A_PUBLIC_URL") or "").strip().rstrip("/")
        try:
            parsed = urlsplit(url)
            extra = parsed.query or parsed.fragment or parsed.username or parsed.port == 0  # port: may raise
            valid = not url or (parsed.scheme in ("http", "https") and parsed.hostname and not extra)
        except ValueError:
            valid = False
        if not valid:
            raise StartError("A2A_PUBLIC_URL must be an address such as https://agent.example.com.")
        if parsed.path.endswith("/a2a"):
            raise StartError("A2A_PUBLIC_URL must not end with /a2a: the card adds it.")
        production = _is_on(env, "A2A_PRODUCTION") or any(
            env.get(name, "").lower() in ("production", "prod") for name in ("ENVIRONMENT", "ENV", "APP_ENV")
        )
        if host is None:
            local = bool(url) and _is_loopback(parsed.hostname or "")
        else:
            # A public https address on a loopback host means a proxy or a tunnel in front: the world can call.
            local = _is_loopback(host) and (parsed.scheme != "https" or _is_loopback(parsed.hostname or ""))
        if production or not local:
            why = "in production mode" if production else "when other computers can reach the server"
            if parsed.scheme != "https":
                hint = " (for a local test of a mounted agent: http://127.0.0.1:<port>)" if host is None else ""
                raise StartError(f"A2A_PUBLIC_URL must be the public https address of this agent {why}{hint}.")
            if not keys and not _is_on(env, "A2A_ALLOW_ANONYMOUS"):
                raise StartError(
                    f"A2A_API_KEYS or A2A_API_KEY must be set {why}. "
                    "To let everybody call this agent, set A2A_ALLOW_ANONYMOUS=1."
                )
        shown = f"[{host}]" if host and ":" in host else host
        return cls(
            url=url or f"http://{shown}:{port}",
            only_local=local and not production and not keys,
            keys=keys,
            no_version_ok=_is_on(env, "A2A_ALLOW_NO_VERSION"),
            max_body=_number(env, "A2A_MAX_BODY_BYTES", 1024 * 1024),
            task_seconds=_number(env, "A2A_TASK_SECONDS", 600),
            max_running=_number(env, "A2A_MAX_RUNNING", 8),
            max_waiting=_number(env, "A2A_MAX_WAITING", 32, least=0),
            max_sessions=_number(env, "A2A_MAX_SESSIONS", 32),
            keep_seconds=_number(env, "A2A_KEEP_SECONDS", 24 * 60 * 60),
            keep_max=_number(env, "A2A_KEEP_MAX", 1000),
        )


def _card_modes(card: AgentCard) -> list[str]:
    """What the card takes besides plain text."""
    modes = [*card.default_input_modes, *(mode for skill in card.skills for mode in skill.input_modes)]
    return sorted({_media_type(mode) for mode in modes} - {"text/plain"})


def _build_card(card: Mapping[str, Any], settings: _Settings) -> AgentCard:
    try:
        result = ParseDict(card, AgentCard())
    except ParseError as e:
        raise StartError(f"The card is not valid: {e}") from None
    if _loses_digits(card):
        raise StartError("A number in the card is too large for JSON and would lose digits. Write it as text.")
    if not (result.name and result.description and result.version and result.skills):
        raise StartError("The card needs name, description, version and at least one skill.")
    if not all(skill.id and skill.name and skill.description and skill.tags for skill in result.skills):
        raise StartError("Every skill in the card needs id, name, description and tags.")
    # The runtime fills in what it knows better than the author.
    result.ClearField("supported_interfaces")
    result.supported_interfaces.append(
        AgentInterface(url=settings.url + RPC_PATH, protocol_binding="JSONRPC", protocol_version=VERSION)
    )
    if not result.capabilities.HasField("streaming"):
        result.capabilities.streaming = True
    result.capabilities.push_notifications = False
    result.capabilities.extended_agent_card = False
    if not result.default_input_modes:
        result.default_input_modes.append("text/plain")
    if not result.default_output_modes:
        result.default_output_modes.append("text/plain")
    result.ClearField("security_schemes")
    result.ClearField("security_requirements")
    if settings.keys:
        scheme = SecurityScheme(http_auth_security_scheme=HTTPAuthSecurityScheme(scheme="Bearer"))
        result.security_schemes["bearer"].CopyFrom(scheme)
        result.security_requirements.append(SecurityRequirement(schemes={"bearer": StringList()}))
    return result


def _step_budget(card: AgentCard) -> int | None:
    """How long Agentoverse lets one task run, when the card declares its task transport. It reads a wrong value as 600."""
    for extension in card.capabilities.extensions:
        if extension.uri == TASK_TRANSPORT:
            budget = _plain(MessageToDict(extension.params)).get("stepBudgetSeconds")
            return budget if type(budget) is int and 1 <= budget <= 1500 else 600
    return None


# ---------------------------------------------------------------- state of callers, conversations and messages


class _Caller(User):
    """One caller and everything that belongs to it. Nothing here is ever looked up for another caller."""

    slots: asyncio.Semaphore  # its places among the running turns

    def __init__(self, name: str, authenticated: bool) -> None:
        self.name = name
        self.authenticated = authenticated
        self.seen: dict[str, _Run] = {}  # messageId -> its work, oldest first
        self.talks: dict[str, _Talk] = {}  # contextId -> conversation, longest unused first
        self.parked: dict[str, _Kept] = {}  # taskId -> open question, oldest first
        self.forgotten: dict[str, None] = {}  # contextIds whose state is gone, and that have not been told so
        self.closing: dict[str, set[asyncio.Task]] = {}  # contextId -> what is being closed; outlives the conversation

    def forget(self, context_id: str) -> None:
        self.forgotten[context_id] = None
        while len(self.forgotten) > MAX_SEEN:
            del self.forgotten[next(iter(self.forgotten))]

    def talk(self, context_id: str) -> _Talk:
        return self.talks.get(context_id) or _Talk(self, context_id)

    @property
    def is_authenticated(self) -> bool:
        return self.authenticated

    @property
    def user_name(self) -> str:
        return self.name


class _Talk:
    """One conversation of one caller, with its session."""

    def __init__(self, caller: _Caller, context_id: str) -> None:
        self.caller, self.context_id = caller, context_id
        self.conversation = Conversation()
        self.lock = asyncio.Lock()  # one turn at a time
        self.users = 0  # turns that work or wait
        self.working = False
        self.used = time.monotonic()
        self.session: Any = None  # what open() returned
        self.dropped: Any = None  # the one before: no second close() when it is also the state of a question
        self.opening = asyncio.Lock()
        self.opened_by: _Run | None = None  # the turn that opened it, until that turn ends
        self.idle_seconds: float = 0
        self.timer: asyncio.TimerHandle | None = None
        self.question = ""  # taskId of the open question that the session waits for

    @property
    def closing(self) -> set[asyncio.Task]:
        return self.caller.closing.get(self.context_id, set())

    @property
    def held(self) -> bool:
        """Its session must not be closed to make room for another one."""
        return self.working or bool(self.question)


class _Kept(NamedTuple):
    since: float
    size: int  # bytes of the task
    state: Any = None  # of an open question
    context_id: str = ""  # the same


def _outdated(kept: dict[str, _Kept], settings: _Settings, new: int = 0) -> list[str]:
    """The oldest entries that must go: too old, too many (with `new` more), or too large all together."""
    now, number, size = time.monotonic(), len(kept) + new, sum(item.size for item in kept.values())
    outdated = []
    for key, item in kept.items():
        fits = number <= settings.keep_max and size <= KEEP_BYTES
        if number <= 1 or (fits and now - item.since <= settings.keep_seconds):
            break
        outdated.append(key)
        number, size = number - 1, size - item.size
    return outdated


class _Run:
    """The work for one message. It stays as a small record so that a repeated messageId finds its task."""

    talk: _Talk | None  # until the end

    def __init__(self, engine: _Engine, caller: _Caller, task_id: str, fingerprint: bytes) -> None:
        self.engine = engine
        self.caller = caller
        self.task_id = task_id
        self.fingerprint = fingerprint
        self.since = time.monotonic()
        self.loop, self.thread = asyncio.get_running_loop(), threading.get_ident()
        self.readable = asyncio.Event()  # GetTask finds the task
        self.settled = asyncio.Event()  # GetTask shows the end of this turn
        self.over = asyncio.Event()  # execute() has ended
        self.error: Exception | None = None  # refused before there was a task
        self.pending: Any = None  # state of the question this message answers, until handle() takes it
        self.closing_id = ""  # messageId of the status message that ends this turn
        self.started = self.cancelled = self.asked = False
        self.working = False  # handle() runs
        self.lost = False  # the session that this turn opened was dropped in the same turn
        self.note = ""  # to add to the answer
        self.inbox: asyncio.Queue[tuple[str, Any]] | None = asyncio.Queue()
        self.deltas: list[str] = []  # not sent yet
        self.status: str | None = None  # from progress(), not sent yet

    def post(self, kind: str, value: Any = None) -> None:
        """Everything that happens to a turn goes through one inbox, read by execute(). So there is one order,
        and after the end nothing can change the task any more."""
        if threading.get_ident() == self.thread:
            self._put(kind, value)
        else:
            with contextlib.suppress(RuntimeError):  # the server has already stopped
                self.loop.call_soon_threadsafe(self._put, kind, value)

    def _put(self, kind: str, value: Any) -> None:
        if self.over.is_set():
            return
        if kind == "delta":
            self.deltas.append(value)
            if len(self.deltas) > 1:
                return  # a "delta" is already on its way and will take this piece along
        if kind == "progress":
            waiting, self.status = self.status, value
            if waiting is not None:
                return  # replaced before anybody saw it; so a loop of progress() cannot hold up a cancel
        self.inbox.put_nowait((kind, value))

    def refuse(self, error: Exception) -> None:
        self.error = error
        for event in (self.readable, self.settled, self.over):
            event.set()


class _Store(InMemoryTaskStore):
    """The SDK's store, scoped to the caller, with limits. It tells the engine what callers can read now."""

    def __init__(self, engine: _Engine) -> None:
        super().__init__()
        self.engine = engine
        self.finished: dict[str, dict[str, _Kept]] = {}  # caller -> finished tasks by id, oldest first

    async def save(self, task: Task, context: ServerCallContext) -> None:
        if task.status.state != TaskState.TASK_STATE_WORKING:
            merged = Task()
            merged.CopyFrom(task)
            for i in reversed(range(len(merged.artifacts))):
                _merge_text(merged.artifacts[i])
                if not any(part.WhichOneof("content") != "text" or part.text for part in merged.artifacts[i].parts):
                    del merged.artifacts[i]  # execute() took it back
            task = merged
        await super().save(task, context)
        if task.status.state in FINAL:
            finished = self.finished.setdefault(context.user.user_name, {})
            finished[task.id] = _Kept(time.monotonic(), task.ByteSize())
            for task_id in _outdated(finished, self.engine.settings):  # an unfinished task is not in this list
                del finished[task_id]
                await self.delete(task_id, context)
        self.engine.saved(task)


def _merge_text(artifact: Any) -> None:
    """Streamed pieces arrive as one part each; readers of the finished task want the text in one part."""
    parts: list[Part] = []
    for part in artifact.parts:
        plain = part.WhichOneof("content") == "text" and not part.HasField("metadata")
        if plain and parts and parts[-1].WhichOneof("content") == "text":
            parts[-1].text += part.text
        else:
            parts.append(Part())
            parts[-1].CopyFrom(part)
    del artifact.parts[:]
    artifact.parts.extend(parts)


def _check_sendable(task: Task) -> None:
    """Raises for data that can be read but not sent: NaN, 1e999, or nesting too deep to copy. One such value
    would make its task, and every list with it, unreadable."""
    MessageToDict(ListTasksResponse.FromString(ListTasksResponse(tasks=[task]).SerializeToString()))


def _plain(value: Any) -> Any:
    """Protobuf turns every number into a float, and 900.0 is no whole number for many readers of JSON. Give whole
    numbers back as int, up to the size that JavaScript also writes without an exponent."""
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return int(value)
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def _loses_digits(value: Any) -> bool:
    """A whole number that protobuf, like most readers of JSON, cannot hold exactly."""
    if isinstance(value, Mapping):
        return any(map(_loses_digits, value.values()))
    if isinstance(value, list | tuple):
        return any(map(_loses_digits, value))
    return isinstance(value, int) and int(float(value)) != value


# ---------------------------------------------------------------- running the work


class _Engine(AgentExecutor):
    """Runs handle(turn) for the SDK."""

    def __init__(self, settings: _Settings, handle: Handle, on_close: Callable[[], Any] | None = None) -> None:
        self.settings = settings
        self.handle = handle
        names = set(settings.keys.values()) or {"anonymous"}
        self.callers = {name: _Caller(name, bool(settings.keys)) for name in names}
        self.runs: dict[str, _Run] = {}  # taskId -> work that has not settled
        self.slots = asyncio.Semaphore(settings.max_running)
        for caller in self.callers.values():
            caller.slots = asyncio.Semaphore(self.most(settings.max_running))
        self.on_close = on_close
        self.live: set[_Talk] = set()  # conversations with a session, also while it opens
        cap, number = settings.max_sessions, len(names)
        # So many sessions of one caller may wait for an answer. No caller can take all places with open questions.
        self.share = cap if number == 1 else max(cap // number, min(4, cap // 2), 1)
        self.background: set[asyncio.Task] = set()
        self.sweeper: asyncio.Task | None = None
        self.stopping: asyncio.Task | None = None
        self.end_question: Callable[[_Caller, str, str], Awaitable[bool]]  # set by _Handler

    def most(self, places: int) -> int:
        """So many of the places one caller may take. The last one is for the others, unless there are very few."""
        return places - 1 if len(self.callers) > 1 and places >= 4 else places

    def saved(self, task: Task) -> None:
        run = self.runs.get(task.id)
        if run is None:
            return
        settled = task.status.state in FINAL or (run.closing_id and task.status.message.message_id == run.closing_id)
        if settled or task.status.state not in WAITING_FOR_CALLER:  # else: still the question it answers
            run.readable.set()
        if settled:
            run.settled.set()
            del self.runs[task.id]
            if run.asked and self._waiting(run.caller) > self.share:
                self._background(self._end_oldest_question(run.caller))

    async def execute(self, context: RequestContext, event_queue: EventQueue) -> None:
        run = self.runs.get(context.task_id)
        if run is None or run.cancelled:
            return
        updater = TaskUpdater(event_queue, context.task_id, context.context_id)
        if context.current_task is None:
            task = Task(id=context.task_id, context_id=context.context_id, history=[context.message])
            task.status.state = TaskState.TASK_STATE_SUBMITTED
            task.status.timestamp.GetCurrentTime()
            await event_queue.enqueue_event(task)
        else:
            await updater.start_work()
        if run.cancelled:
            return
        self.sweeper = self.sweeper or asyncio.create_task(self._sweep())
        turn = self._turn(run, context)
        if question := run.caller.parked.pop(turn.task_id, None):
            run.pending = question.state
        run.started, run.talk = True, run.caller.talk(turn.context_id)
        streams = context.call_context.state.get("method") == "SendStreamingMessage"
        begun = time.monotonic()
        work = asyncio.create_task(self._work(run, turn))
        work.add_done_callback(lambda _: run.post("end"))
        limit = self.settings.task_seconds
        timer = run.loop.call_later(limit, run.post, "timeout", "The agent is busy and this request waited too long.")
        streamed: list[str] = []
        answer_id, chunk_sent, status_sent = uuid.uuid4().hex, 0.0, 0.0
        try:
            while True:
                kind, value = await run.inbox.get()
                if kind == "start":
                    timer.cancel()
                    text = f"The work was stopped after the time limit of {limit} seconds."
                    timer = run.loop.call_later(limit, run.post, "timeout", text)
                    if context.current_task is None:
                        await updater.start_work()
                elif kind == "progress":
                    wait = status_sent + STATUS_SECONDS - time.monotonic()
                    if wait > 0:
                        run.loop.call_later(wait, run.inbox.put_nowait, ("progress", None))
                        continue
                    text, run.status = run.status, None
                    await updater.start_work(updater.new_agent_message([Part(text=text)]))
                    status_sent = time.monotonic()
                elif kind == "delta":
                    wait = chunk_sent + CHUNK_SECONDS - time.monotonic()
                    if streams and wait > 0:
                        run.loop.call_later(wait, run.inbox.put_nowait, ("delta", None))
                        continue
                    text = "".join(run.deltas)
                    run.deltas.clear()
                    if streams and text:
                        again = bool(chunk_sent)
                        await updater.add_artifact([Part(text=text)], answer_id, name="answer", append=again)
                        chunk_sent = time.monotonic()
                    streamed.append(text)
                else:
                    break
            if kind == "end":
                before, rest = "".join(streamed), "".join(run.deltas)
                if before or rest:
                    rest += run.note
                result, parts = await self._result(turn, work, before + rest)
                if chunk_sent:  # the caller has the earlier text already
                    parts = [Part(text=rest)] * bool(rest) + [p for p in parts if p.WhichOneof("content") != "text"]
            else:
                await self._stop(turn, work)
                state = TaskState.TASK_STATE_CANCELED if kind == "cancel" else TaskState.TASK_STATE_FAILED
                result, parts = Result(state, value), []
            again, name = bool(chunk_sent), "answer"
            if result.state != TaskState.TASK_STATE_COMPLETED:
                if again:  # there is no answer: take the streamed pieces back
                    await updater.add_artifact([Part(text="")], answer_id, name=name, last_chunk=True)
                answer_id, again, name = uuid.uuid4().hex, False, "files"
                parts = [part for part in parts if part.WhichOneof("content") != "text"]
            if parts:
                await updater.add_artifact(parts, answer_id, name=name, append=again, last_chunk=True)
            message = updater.new_agent_message([Part(text=result.text)])
            run.closing_id = message.message_id
            if result.state == TaskState.TASK_STATE_INPUT_REQUIRED:
                run.asked = True
                size = context.message.ByteSize() + (context.current_task or Task()).ByteSize()
                size += sum(part.ByteSize() for part in parts)
                run.caller.parked[turn.task_id] = _Kept(time.monotonic(), size, result.pending, turn.context_id)
            await updater.update_status(result.state, message)
            name, seconds = TaskState.Name(result.state).removeprefix("TASK_STATE_"), time.monotonic() - begun
            log.info("task=%s caller=%s %s after %.1f s", turn.task_id, turn.caller, name, seconds)
        except BaseException:  # for example: the SDK shuts down
            await self._stop(turn, work)
            raise
        finally:
            timer.cancel()
            self._unanswered(run)
            run.over.set()
            # The record of the run stays for a day. What was said in its conversation must not stay with it.
            run.inbox = None
            work.add_done_callback(lambda _: setattr(run, "talk", None))

    async def cancel(self, context: RequestContext, event_queue: EventQueue) -> None:
        # The SDK calls this BEFORE it stops execute(). So ask execute() to end and let it write the state:
        # with one writer, a late answer of the work cannot overtake CANCELED.
        reason = context.call_context.state.get("a2a.reason", "The task was cancelled.")
        run = self.runs.get(context.task_id)
        if run and run.started:
            run.post("cancel", reason)
            await run.over.wait()
            if not run.asked:
                return
        elif run:
            run.cancelled = True  # an answer to a question has arrived, but its work has not begun
        # The task waits for the caller: there is no work to stop, only a question to forget.
        caller = context.call_context.user
        if question := caller.parked.pop(context.task_id, None):
            await self._dismiss(caller.talk(context.context_id), context.task_id, question.state)
        updater = TaskUpdater(event_queue, context.task_id, context.context_id)
        await updater.cancel(updater.new_agent_message([Part(text=reason)]))

    async def stop(self) -> None:
        """Cancel all work, close all sessions and stop all commands, so that waiting callers still get an answer."""
        self.stopping = self.stopping or asyncio.create_task(self._stop_all())
        await asyncio.shield(self.stopping)

    async def _stop_all(self) -> None:
        try:
            if self.sweeper:
                self.sweeper.cancel()
            runs = list(self.runs.values())
            for run in runs:
                run.post("cancel", "The agent was shut down.")
            self._drop_all(lambda talk: not talk.users)  # these need not wait for the work of others
            if runs:
                await asyncio.wait([asyncio.create_task(r.settled.wait()) for r in runs], timeout=STOP_SECONDS + 1)
            self._drop_all(lambda _: True)
            if self.background:
                await asyncio.wait(self.background, timeout=CLOSE_SECONDS + 1)
            if self.on_close:
                await _close(self.on_close, "on_close")
        finally:
            _kill_all_commands()

    def _drop_all(self, which: Callable[[_Talk], bool]) -> None:
        for caller in self.callers.values():
            for task_id, question in list(caller.parked.items()):
                if which(talk := caller.talk(question.context_id)):
                    del caller.parked[task_id]
                    self._dismiss(talk, task_id, question.state)
            for talk in filter(which, list(caller.talks.values())):
                self._forget(talk)

    def _turn(self, run: _Run, context: RequestContext) -> Turn:
        texts: list[str] = []
        parts: list[File | Data] = []
        for part in context.message.parts:
            kind = part.WhichOneof("content")
            if kind == "text":
                texts.append(part.text)
            elif kind == "url":  # given as text: fetching it would let a caller reach your internal network
                texts.append(f"{part.filename}: {part.url}" if part.filename else part.url)
            elif kind == "raw":
                parts.append(File(part.filename, part.raw, part.media_type))
            elif kind == "data":
                parts.append(Data(_plain(MessageToDict(part.data))))
        flags = (MessageToDict(context.message.metadata), context.metadata)
        return Turn(
            text="\n".join(texts),
            parts=parts,
            caller=run.caller.name,
            context_id=context.context_id,
            task_id=context.task_id,
            interactive=not any(flag.get("agentoverse.non_interactive") is True for flag in flags),
            metadata=_plain({**flags[0], **flags[1]}),
            _run=run,
        )

    async def _work(self, run: _Run, turn: Turn) -> Any:
        caller = run.caller
        self._drop_old_talks(caller, turn.context_id)
        talk = run.talk = caller.talk(turn.context_id)
        caller.talks.pop(talk.context_id, None)
        caller.talks[talk.context_id] = talk  # at the end: the most recently used
        talk.users += 1
        if talk.timer:
            talk.timer.cancel()
        try:
            async with talk.lock, caller.slots, self.slots:
                run.working = talk.working = True
                if talk.question == run.task_id:  # this turn has the answer
                    talk.question = ""
                turn.conversation = talk.conversation
                self._tell(talk, talk.context_id in caller.forgotten)
                turn.pending, run.pending = run.pending, None
                run.post("start")
                expected = run.loop.time() + 1
                run.loop.call_at(expected, _warn_if_late, run.loop, expected)
                try:
                    result = await _call(self.handle, turn)
                    self._returned(run, result)
                    return result
                finally:
                    run.working = talk.working = False
                    talk.opened_by = None
                    if run.lost and talk.session is None:
                        caller.forget(talk.context_id)
        finally:
            talk.users -= 1
            talk.used = time.monotonic()
            self._rest(talk)
            if not (talk.conversation or talk.users or talk.session is not None):
                caller.talks.pop(talk.context_id, None)  # nothing was stored

    def _returned(self, run: _Run, result: Any) -> None:
        if not isinstance(result, Result):
            return
        talk, asks = run.talk, result.state == TaskState.TASK_STATE_INPUT_REQUIRED
        if asks and talk.session is not None:
            talk.question = run.task_id
        if talk.conversation._forgotten and (asks or result.state == TaskState.TASK_STATE_COMPLETED):
            run.note = "" if talk.conversation._told else f"\n\n{FORGOTTEN}"
            talk.caller.forgotten.pop(talk.context_id, None)

    # ------------------------------------------------ sessions

    async def session(self, run: _Run, open: Callable[[], Any], idle_seconds: float) -> Any:
        if (talk := run.talk) is None:
            raise _Refusal("This request has ended.")
        async with talk.opening:
            if talk.closing:  # the old one may still use the same folder or port
                await asyncio.wait(talk.closing)
            if self.stopping or not run.working:
                raise _Refusal("This request has ended.")
            if talk.session is not None and not _alive(talk.session):
                await self.drop(talk)
            if talk.question:  # what waits for a yes must not take another message for it
                raise _Refusal(
                    "A question is still open in this conversation. Answer it with its taskId, or cancel that task."
                )
            await self._make_room(talk)
            if talk.session is None:
                self.live.add(talk)
                programs: list[Program] = []
                token = _opening.set(programs)
                try:
                    session = await _call(open, late=lambda late: self._end(talk, late))
                    if session is None:
                        raise TypeError("the function given to turn.session() must return the session")
                except BaseException:
                    self.live.discard(talk)
                    for program in programs:  # nobody else knows them, so each failure would leave one behind
                        self._end(talk, program)
                    raise
                finally:
                    _opening.reset(token)
                if self.stopping:
                    self.live.discard(talk)
                    self._end(talk, session)
                    raise _Refusal("The agent was shut down.")
                talk.session, talk.opened_by = session, run
                if talk.context_id in talk.caller.forgotten and not talk.conversation._forgotten:
                    self._tell(talk, True)
            talk.idle_seconds = idle_seconds
            return talk.session

    async def _make_room(self, talk: _Talk) -> None:
        while talk not in self.live and len(self.live) >= self.settings.max_sessions:
            if idle := [t for t in self.live if not t.held]:
                number = {c: sum(t.caller is c for t in self.live) + (c is talk.caller) for c in self.callers.values()}
                # First from callers with more than their share. Then the longest unused.
                await self.drop(min(idle, key=lambda t: (number[t.caller] <= self.share, t.users > 0, t.used)))
            elif not await self._end_oldest_question(talk.caller):
                raise _Refusal("Too many conversations are at work in this agent. Try again later.")

    def _waiting(self, caller: _Caller) -> int:
        """Its open questions that hold a session and can be ended."""
        return sum(
            t.caller is caller and t.question in caller.parked and t.question not in self.runs for t in self.live
        )

    async def _end_oldest_question(self, caller: _Caller) -> bool:
        """Of those that hold a session."""
        why = "This question was dropped, because the same caller opened too many other conversations."
        for task_id in list(caller.parked):
            if any(t.question == task_id for t in self.live) and await self.end_question(caller, task_id, why):
                return True
        return False

    def _background(self, work: Any) -> asyncio.Task:
        task = asyncio.create_task(work)
        self.background.add(task)
        task.add_done_callback(self.background.discard)
        return task

    def drop(self, talk: _Talk) -> Awaitable[Any]:
        """Ends the session. The conversation has none from this moment on; its close() may take a little longer."""
        if (session := talk.session) is not None:
            talk.session, talk.dropped, talk.question = None, session, ""
            self.live.discard(talk)
            if talk.timer:
                talk.timer.cancel()
            for key in [k for k, value in talk.conversation.items() if value is session]:
                del talk.conversation[key]
            if talk.opened_by:
                talk.opened_by.lost = True
            else:
                talk.caller.forget(talk.context_id)
            self._end(talk, session)
        return asyncio.shield(asyncio.gather(*talk.closing)) if talk.closing else _Sent()

    def _end(self, talk: _Talk, thing: Any, then: Callable[[bool], Any] | None = None) -> None:
        """Calls close() in the background. A new session of this conversation waits for it."""

        async def work() -> None:
            closed = await _close(thing)
            if then:
                then(closed)

        def ended(task: asyncio.Task) -> None:
            closing.discard(task)
            if not closing:
                talk.caller.closing.pop(talk.context_id, None)

        if _closable(thing):
            closing = talk.caller.closing.setdefault(talk.context_id, set())
            task = self._background(work())
            closing.add(task)
            task.add_done_callback(ended)

    def _dismiss(self, talk: _Talk, task_id: str, state: Any) -> Awaitable[Any]:
        """A question was dropped. What waits for its answer is told so by state.close(), or ends."""
        session = talk.session if talk.question == task_id else None
        if session is not None:
            talk.question = ""
        if session is not None and (state is session or not _closable(state)):
            return self.drop(talk)

        def then(closed: bool) -> None:
            if not closed and session is not None and talk.session is session:
                self.drop(talk)

        if state is not talk.dropped:
            self._end(talk, state, then)
        return asyncio.shield(asyncio.gather(*talk.closing)) if talk.closing else _Sent()

    def _unanswered(self, run: _Run) -> Awaitable[Any]:
        """The answer to a question was cancelled before handle() got it."""
        state, run.pending = run.pending, None
        return _Sent() if state is None else self._dismiss(run.talk, run.task_id, state)

    def _rest(self, talk: _Talk) -> None:
        """Starts the idle time of a session, when no turn needs it."""
        if talk.session is not None and not talk.users and not self.stopping:
            talk.timer = asyncio.get_running_loop().call_later(talk.idle_seconds, self._idle, talk)

    def _idle(self, talk: _Talk) -> None:
        used = talk.used

        async def work() -> None:
            question = talk.question
            if question and not await self.end_question(talk.caller, question, UNANSWERED):
                self._rest(talk)  # an answer or a cancel is on its way, or the task does not show the question yet
            elif not talk.users and talk.used == used:
                self.drop(talk)

        if not talk.users:
            self._background(work())

    @staticmethod
    def _tell(talk: _Talk, forgotten: bool) -> None:
        talk.conversation._forgotten, talk.conversation._told = forgotten, False

    def _forget(self, talk: _Talk) -> None:
        """Drops a conversation with everything in it."""
        talk.caller.talks.pop(talk.context_id, None)
        if talk.conversation or talk.session is not None:
            talk.caller.forget(talk.context_id)
        self.drop(talk)
        for value in {id(value): value for value in talk.conversation.values()}.values():
            self._end(talk, value)

    def _drop_old_talks(self, caller: _Caller, wanted: str | None = None) -> None:
        """Those that are too old, and the longest unused when there are too many. `wanted` is about to be used."""
        now, limits = time.monotonic(), self.settings
        full = len(caller.talks) + (wanted is not None and wanted not in caller.talks) - limits.keep_max
        for talk in list(caller.talks.values()):
            old = now - talk.used > limits.keep_seconds
            if not old and full <= 0:
                break
            if not talk.users and not talk.question and (old or talk.context_id != wanted):
                self._forget(talk)
                full -= 1

    async def _sweep(self) -> None:
        while True:
            await asyncio.sleep(SWEEP_SECONDS)
            for caller in self.callers.values():
                self._drop_old_talks(caller)
                old = time.monotonic() - self.settings.keep_seconds
                for task_id in [task_id for task_id, question in caller.parked.items() if question.since < old]:
                    await self.end_question(caller, task_id, UNANSWERED)

    # ------------------------------------------------ the end of a turn

    async def _result(self, turn: Turn, work: asyncio.Task, streamed: str) -> tuple[Result, list[Part]]:
        """The result of handle() and the parts of its artifact. Any problem becomes a failure without details."""
        run, result = turn._run, None
        try:
            result = work.result()
            if not isinstance(result, Result):
                raise TypeError("handle() must return done(), failed(), rejected() or ask()")
            parts = [
                Part(
                    raw=file.content,
                    filename=_text(file.name),
                    media_type=file.media_type or mimetypes.guess_type(file.name)[0] or "application/octet-stream",
                )
                for file in result.files
            ]
            if result.data is not None:
                parts.append(Part(data=ParseDict(result.data, Value())))
                _check_sendable(Task(artifacts=[Artifact(parts=parts[-1:])]))
                if _loses_digits(result.data):
                    text = "task=%s A number in the data is too large for JSON and loses digits. Send it as text."
                    log.warning(text, turn.task_id)
            if result.state == TaskState.TASK_STATE_INPUT_REQUIRED and not turn.interactive:
                text = f"The agent needs an answer, but this caller cannot be asked. Missing: {result.text}"
                await self._dismiss(run.talk, run.task_id, result.pending)
                return failed(text), parts
            if result.state != TaskState.TASK_STATE_COMPLETED:
                text = result.text or GENERIC_FAILURE
                if run.note:  # first, because a question often ends with what the caller is asked to approve
                    text = f"{FORGOTTEN}\n\n{text}"
                return Result(result.state, text, pending=result.pending), parts
            text = result.text + run.note if result.text else streamed
            if streamed and text.strip() != streamed.strip():
                log.warning("task=%s done(text) differs from the text given to turn.stream()", turn.task_id)
            if not text.strip():  # callers show this text, so it must never be empty
                text = "" if result.data is None else json.dumps(result.data, ensure_ascii=False)
                text = text or ", ".join(file.name for file in result.files) or "The agent finished without any text."
                text += run.note
            return Result(result.state, text), [Part(text=text), *parts]
        except _Refusal as e:
            return rejected(str(e)), []
        except BaseException as e:  # also CancelledError, when the work cancelled itself
            log.error("task=%s caller=%s handle() failed", turn.task_id, turn.caller, exc_info=e)
            if isinstance(result, Result) and result.pending is not None:
                await self._dismiss(run.talk, run.task_id, result.pending)
            return failed(_failure(e)), []

    async def _stop(self, turn: Turn, work: asyncio.Task) -> None:
        latest = turn._run.loop.time() + STOP_SECONDS
        turn.cancelled.set()
        work.cancel()
        ended, _ = await asyncio.wait({work}, timeout=STOP_SECONDS)
        if not ended:
            log.warning(
                "task=%s The work ignores the cancel and still runs. It keeps its place and its conversation "
                "until it ends. Its answer will be dropped.",
                turn.task_id,
            )
        work.add_done_callback(lambda _: self._too_late(turn._run, work))
        await self._unanswered(turn._run)
        if ended and turn._run.talk.closing:  # handle() has dropped the session: say CANCELED when it is gone
            await asyncio.wait(turn._run.talk.closing, timeout=max(0, latest - turn._run.loop.time()))

    def _too_late(self, run: _Run, work: asyncio.Task) -> None:
        """Nobody gets this result. Asking for the exception marks it as seen."""
        if not work.cancelled() and not work.exception():
            if (state := getattr(work.result(), "pending", None)) is not None:
                self._dismiss(run.talk, run.task_id, state)


_NO_ANSWER = {  # in the libraries of OpenAI and Anthropic, httpx, requests, aiohttp and Python
    "APIConnectionError", "APITimeoutError", "ConnectError", "ConnectTimeout", "ReadTimeout", "ClientConnectorError",
    "ConnectionRefusedError",
}  # fmt: skip


def _failure(error: BaseException | None) -> str:
    """What the caller reads after an exception. That a model or another service has failed, and its HTTP status, is
    safe to say; the text of the exception is not."""
    for _ in range(5):  # frameworks wrap the error of the model
        if error is None:
            break
        for source in (error, getattr(error, "response", None)):
            for name in ("status_code", "status", "code"):  # as most client libraries report it
                status = getattr(source, name, None)
                if isinstance(status, int) and 400 <= status <= 599:
                    if isinstance(error, HTTPException):  # from the agent's own web code
                        return f"{GENERIC_FAILURE[:-1]} (HTTP {int(status)})."
                    later = " Try again later." if status in (408, 429) or status >= 500 else ""
                    return f"{SERVICE} answered with HTTP {int(status)}.{later}"
        if type(error).__name__ in _NO_ANSWER:
            return f"{SERVICE} did not answer. Try again later."
        error = error.__cause__
    return GENERIC_FAILURE


def _warn_if_late(loop: asyncio.AbstractEventLoop, expected: float) -> None:
    if loop.time() - expected > 1:
        log.warning(
            "Blocking code in handle() stopped the whole server for more than a second: no other caller and no "
            "cancel got through. Call it with `await turn.in_thread(function, *args)`."
        )


# ---------------------------------------------------------------- requests


class _Ids(SimpleRequestContextBuilder):
    """Gives a new task the id that was chosen when its messageId was claimed."""

    async def build(self, context, params=None, task_id=None, context_id=None, task=None):
        return await super().build(context, params, task_id or context.state.get("a2a.task_id"), context_id, task)


class _Handler(DefaultRequestHandler):
    """The SDK's handler, plus: one messageId is worked on once, limits, and errors without internals."""

    def __init__(self, engine: _Engine, card: AgentCard) -> None:
        super().__init__(engine, _Store(engine), card, request_context_builder=_Ids())
        self.engine = engine
        self.engine.end_question = self._end_question
        self.cancels: dict[str, asyncio.Task] = {}

    async def _claim(self, params: SendMessageRequest, context: ServerCallContext) -> tuple[_Run, bool]:
        """The work for this message, and whether this request is the first and must start it."""
        engine, settings, caller, message = self.engine, self.engine.settings, context.user, params.message
        same = Message()
        same.CopyFrom(message)
        same.ClearField("metadata")  # a retry may carry a new trace id or deadline
        fingerprint = hashlib.sha256(same.SerializeToString(deterministic=True)).digest()
        for task_id in _outdated(caller.parked, settings, new=1):  # one that nobody answers would stay open forever
            if task_id != message.task_id:
                await self._end_question(caller, task_id, UNANSWERED)
        task = await self.task_store.get(message.task_id, context) if message.task_id else None

        # No await from here on: looking up and claiming the messageId is one step.
        if run := caller.seen.get(message.message_id):
            if run.fingerprint != fingerprint:
                raise InvalidParamsError("This messageId was already used for another message.")
            return run, False
        if message.task_id:
            if task is None:
                raise TaskNotFoundError
            if message.context_id and message.context_id != task.context_id:
                raise InvalidParamsError("The contextId is not the one of this task.")
            if task.status.state in FINAL:
                raise UnsupportedOperationError("This task has ended. Send a new message without taskId.")
            if message.task_id in self.cancels:
                raise UnsupportedOperationError("This task is being cancelled.")
            if message.task_id in engine.runs or task.status.state != TaskState.TASK_STATE_INPUT_REQUIRED:
                raise UnsupportedOperationError("This task is still working and does not take a message now.")
        if engine.stopping:
            raise InternalError("The agent is shutting down. Try again later.")
        places, own = settings.max_running + settings.max_waiting, sum(r.caller is caller for r in engine.runs.values())
        if len(engine.runs) >= places or own >= engine.most(places):
            raise InternalError("The agent is busy. Nothing was started. Try again later.")
        now = time.monotonic()
        for key, old in list(caller.seen.items()):
            if len(caller.seen) < MAX_SEEN and now - old.since <= settings.keep_seconds:
                break
            if old.settled.is_set():  # work that still runs is never forgotten
                del caller.seen[key]
        run = _Run(engine, caller, message.task_id or str(uuid.uuid4()), fingerprint)
        caller.seen[message.message_id] = engine.runs[run.task_id] = run
        context.state["a2a.task_id"] = run.task_id
        return run, True

    async def _end_question(self, caller: _Caller, task_id: str, why: str) -> bool:
        """Cancels a task that waits for an answer. False when an answer or a cancel was faster."""
        if task_id not in caller.parked or task_id in self.engine.runs or task_id in self.cancels:
            return False
        context = ServerCallContext(user=caller, state={"headers": {"A2A-Version": VERSION}, "a2a.reason": why})
        with contextlib.suppress(A2AError):
            await self._cancel(task_id, context)  # no await before it is in self.cancels, so no answer gets in between
        if question := caller.parked.pop(task_id, None):  # the SDK did not get as far as our cancel()
            await self.engine._dismiss(caller.talk(question.context_id), task_id, question.state)
        return True

    async def _cancel(self, task_id: str, context: ServerCallContext) -> Task:
        # One cancel per task: when two overlap, a2a-sdk 1.4.1 leaves the streams of the task open forever.
        cancel, sdk_cancel = self.cancels.get(task_id), super().on_cancel_task

        async def work() -> Task:
            if run := self.engine.runs.get(task_id):
                await run.readable.wait()  # an answer that is on its way into the SDK must arrive first
            return await sdk_cancel(CancelTaskRequest(id=task_id), context)

        if cancel is None:
            cancel = asyncio.create_task(work())
            self.cancels[task_id] = cancel
            cancel.add_done_callback(lambda _: self.cancels.pop(task_id, None))
        return await asyncio.shield(cancel)

    def _refused(self, run: _Run, message_id: str, error: BaseException) -> None:
        """The SDK refused the message before the work began: forget it, so that it can be sent again."""
        if not run.started:
            self.engine.runs.pop(run.task_id, None)
            run.caller.seen.pop(message_id, None)
            run.refuse(error if isinstance(error, Exception) else InternalError("The caller hung up."))

    async def on_message_send(self, params: SendMessageRequest, context: ServerCallContext) -> Message | Task:
        send, message_id = super().on_message_send, params.message.message_id

        async def first(run: _Run) -> Message | Task:
            try:
                return await send(params, context)
            except Exception as e:
                self._refused(run, message_id, e)
                raise

        async with _clean_errors():
            run, is_first = await self._claim(params, context)
            if is_first:
                # Its own task: when the caller hangs up, the work goes on.
                return await asyncio.shield(asyncio.create_task(first(run)))
            now = params.configuration.return_immediately
            await (run.readable if now else run.settled).wait()
            return await self._recorded(run, params, context)

    async def on_message_send_stream(self, params: SendMessageRequest, context: ServerCallContext):
        async with _clean_errors():
            if not self.agent_card.capabilities.streaming:
                raise UnsupportedOperationError("This agent does not stream.")
            run, is_first = await self._claim(params, context)
            continues, begun = bool(params.message.task_id), False  # the SDK writes the id of a new task there later
            if is_first:
                try:
                    async with contextlib.aclosing(super().on_message_send_stream(params, context)) as events:
                        async for event in events:
                            if continues and not begun:  # a stream begins with the task, says the spec
                                yield await self._recorded(run, params, context)
                            begun = True
                            yield event
                except BaseException as e:  # also when the caller hangs up before the work begins
                    self._refused(run, params.message.message_id, e)
                    raise
                return
            await run.readable.wait()
            if not run.settled.is_set() and not run.error:
                with contextlib.suppress(UnsupportedOperationError):  # it ended just now
                    request = SubscribeToTaskRequest(id=run.task_id)
                    async with contextlib.aclosing(super().on_subscribe_to_task(request, context)) as events:
                        async for event in events:
                            yield event
                            if run.settled.is_set() and _ends_turn(event):
                                return
            yield await self._recorded(run, params, context)

    async def _recorded(self, run: _Run, params: SendMessageRequest, context: ServerCallContext) -> Task:
        if run.error:
            raise run.error
        request = GetTaskRequest(id=run.task_id)
        if params.configuration.HasField("history_length"):
            request.history_length = params.configuration.history_length
        try:
            return await super().on_get_task(request, context)
        except TaskNotFoundError:
            raise TaskNotFoundError("This message was handled before, but its task is no longer kept.") from None

    async def on_get_task(self, params, context):
        async with _clean_errors():
            return await super().on_get_task(params, context)

    async def on_list_tasks(self, params, context):
        async with _clean_errors():
            return await super().on_list_tasks(params, context)

    async def on_cancel_task(self, params, context):
        async with _clean_errors():
            if await self.task_store.get(params.id, context) is None:  # also when it is another caller's
                raise TaskNotFoundError
            return await self._cancel(params.id, context)

    async def on_subscribe_to_task(self, params, context):
        async with _clean_errors():
            async with contextlib.aclosing(super().on_subscribe_to_task(params, context)) as events:
                async for event in events:
                    yield event


def _ends_turn(event: Any) -> bool:
    return hasattr(event, "status") and event.status.state in FINAL | WAITING_FOR_CALLER


def _clean(error: Exception) -> A2AError:
    """What a caller may see of an error."""
    if isinstance(error, A2AError):
        error.data = None  # the SDK puts parser text here
        return error
    log.error("internal error", exc_info=error)
    return InternalError("The agent has an internal error.")


@contextlib.asynccontextmanager
async def _clean_errors():
    try:
        yield
    except Exception as e:
        error = _clean(e)
        log.warning("refused: %s: %.200r", type(error).__name__, str(error))
        raise error from None


class _ContextBuilder(DefaultServerCallContextBuilder):
    def build(self, request: Request) -> ServerCallContext:
        context = super().build(request)
        # The endpoint has checked key and version. Do not keep the caller's key in the task's context.
        context.state["headers"] = {"A2A-Version": VERSION}
        return context

    def build_user(self, request: Request) -> User:
        return request.scope["a2a.caller"]


class _Dispatcher(JsonRpcDispatcher):
    def _create_response(self, context: ServerCallContext, handler_result: Any) -> Response:
        """Every answer goes through here: the place to write 900.0 as 900 again."""

        async def events():
            async with contextlib.aclosing(handler_result) as items:
                async for item in items:
                    yield _plain(item)

        plain = _plain(handler_result) if isinstance(handler_result, dict) else events()
        return super()._create_response(context, plain)


def _card_route(card: AgentCard) -> Route:
    """The SDK's own route would write 900.0 for a 900 in the params of an extension."""
    body = json.dumps(_plain(agent_card_to_dict(card)), ensure_ascii=False).encode()
    tag = hashlib.sha256(body).hexdigest()

    async def get(request: Request) -> Response:
        headers = {"ETag": f'"{tag}"'}
        if tag in request.headers.get("if-none-match", ""):
            return Response(status_code=304, headers=headers)
        return Response(body, media_type="application/json", headers=headers)

    return Route(CARD_PATH, get, methods=["GET"])


def _bad_number(name: str) -> None:
    raise ValueError(name)  # NaN and Infinity are not JSON


class _Endpoint:
    """The JSON-RPC address: key, size, JSON, version and parameters are checked here, before the SDK."""

    def __init__(self, settings: _Settings, handler: _Handler) -> None:
        self.settings = settings
        self.dispatcher = _Dispatcher(handler, _ContextBuilder(), shutdown_grace_period=STOP_SECONDS + 1)
        self.callers = handler.engine.callers
        self.modes = _card_modes(handler.agent_card)

    def _caller(self, headers: Headers) -> _Caller | None:
        if not self.settings.keys:
            return self.callers["anonymous"]
        scheme, _, token = headers.get("authorization", "").partition(" ")
        for sent in (token.strip() if scheme.lower() == "bearer" else "", headers.get("x-api-key", "").strip()):
            digest, owner = hashlib.sha256(sent.encode("utf-8", "replace")).digest(), None
            for known, name in self.settings.keys.items():  # always compare with all keys
                if hmac.compare_digest(known, digest):
                    owner = name
            if sent and owner:
                return self.callers[owner]
        return None

    def _from_another_site(self, headers: Headers) -> bool:
        """A web page can point its own host name at 127.0.0.1 and so reach a local agent that needs no key.
        The Host header still names that page's host."""
        host = re.sub(r":\d*$", "", headers.get("host", "")).lower()
        known = not host or _is_loopback(host) or host == urlsplit(self.settings.url).hostname
        return self.settings.only_local and not known

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        headers = Headers(scope=scope)
        caller = self._caller(headers)
        unread = True  # is a part of the body still on its way?

        async def refuse(error: A2AError, status: int = 200, code: int = 0, **extra: str) -> None:
            code = code or JSON_RPC_ERROR_CODE_MAP[type(error)]
            log.warning("refused: caller=%s %s %s", caller and caller.name, code, error)
            fault = {"code": code, "message": str(error), "data": build_error_details(error)}
            body = json.dumps({"jsonrpc": "2.0", "id": request_id, "error": fault}).encode()
            fields = {"content-type": "application/json", "content-length": str(len(body)), **extra}
            raw = [(k.replace("_", "-").encode(), v.encode()) for k, v in fields.items()]
            await send({"type": "http.response.start", "status": status, "headers": raw})
            await send({"type": "http.response.body", "body": body, "more_body": unread})
            if unread:
                # The caller has the answer. Read on for a moment: closing now would reset the connection,
                # and the caller could lose the answer it has not read yet.
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(discard(), STOP_SECONDS)
                await send({"type": "http.response.body", "body": b""})

        async def discard() -> None:
            while (await receive()).get("more_body"):
                pass

        async def read() -> bytes | None:
            """The body, or None when it is too large. A wrong Content-Length does not matter."""
            nonlocal unread
            data = bytearray()
            while unread:
                event = await receive()
                unread = event.get("more_body", False)
                data += event.get("body", b"")
                if len(data) > self.settings.max_body:
                    return None
            return bytes(data)

        request_id = None
        if caller is None:
            error = InvalidRequestError("A valid key is required: Authorization: Bearer <key>.")
            return await refuse(error, 401, -32000, www_authenticate="Bearer")
        if self._from_another_site(headers):
            text = "This agent has no key and answers only at a local address, or at the one in A2A_PUBLIC_URL."
            return await refuse(InvalidRequestError(text), 403)
        if scope["method"] != "POST":
            return await refuse(InvalidRequestError("Use POST."), 405, allow="POST")
        try:
            body = await asyncio.wait_for(read(), BODY_SECONDS)
        except asyncio.TimeoutError:
            return await refuse(InvalidRequestError("The request took too long to arrive."), 408)
        if body is None:
            limit = self.settings.max_body
            return await refuse(InvalidRequestError(f"The request is larger than {limit} bytes."), 413)
        try:
            request = json.loads(body, parse_constant=_bad_number)
        except (ValueError, RecursionError):
            return await refuse(JSONParseError("The request is not valid JSON."))
        if not isinstance(request, dict):
            return await refuse(InvalidRequestError("The request must be one JSON-RPC object."))
        sent_id = request.get("id")
        if isinstance(sent_id, str | int) and not isinstance(sent_id, bool) and _text(sent_id) == str(sent_id):
            request_id = sent_id
        method = request.get("method")
        if request.get("jsonrpc") != "2.0" or not isinstance(method, str) or request_id != sent_id:
            return await refuse(InvalidRequestError("The request is not a valid JSON-RPC 2.0 request."))
        media = headers.get("content-type", "").partition(";")[0].strip().lower()
        if media != "application/json" and (media or "a2a-version" not in headers):
            # Without this, any web page could call an agent on the reader's own computer: a browser sends a
            # request with another type, or with none, without asking the agent first.
            return await refuse(ContentTypeNotSupportedError("The Content-Type must be application/json."))
        # The spec allows the version as a query parameter too. No version means 0.3, unless the owner knows callers
        # that speak 1.0 and send none. The method names of 0.3 are different, so nothing can be mixed up.
        query = parse_qs(scope.get("query_string", b"").decode("latin-1"))
        version = headers.get("a2a-version") or (query.get("A2A-Version") or [""])[0]
        version = version or (VERSION if self.settings.no_version_ok else "0.3")
        if version.strip() != VERSION:
            text = f"This agent serves A2A {VERSION} only. Send the header A2A-Version: {VERSION}."
            return await refuse(VersionNotSupportedError(text))
        model = JsonRpcDispatcher.METHOD_TO_MODEL.get(method)
        if model is None:
            return await refuse(MethodNotFoundError())
        try:
            params = ParseDict(request.get("params", {}), model(), ignore_unknown_fields=True)
            MessageToDict(params)  # fails for 1e999, also in the metadata
            if isinstance(params, SendMessageRequest):
                _check_sendable(Task(history=[params.message]))
        except Exception:  # the parser's text is not for callers
            return await refuse(InvalidParamsError(f"The parameters are not valid for {method}."))
        if isinstance(params, SendMessageRequest) and (problem := _message_problem(params.message, self.modes)):
            return await refuse(problem if isinstance(problem, Exception) else InvalidParamsError(problem))

        replayed = False

        async def replay() -> Any:
            nonlocal replayed
            if replayed:
                return await receive()  # tells the SDK when the caller hangs up
            replayed = True
            return {"type": "http.request", "body": body, "more_body": False}

        scope = {**scope, "a2a.caller": caller}
        response = await self.dispatcher.handle_requests(Request(scope, replay))
        await response(scope, replay, send)


def _media_type(text: str) -> str:
    return text.partition(";")[0].strip().lower()


def _message_problem(message: Message, modes: Sequence[str]) -> str | Exception | None:
    """`modes`: what the card takes besides text."""
    if not message.message_id:
        return "message.messageId is missing."
    if max(len(message.message_id), len(message.context_id), len(message.task_id)) > MAX_ID:
        return f"messageId, contextId and taskId may have at most {MAX_ID} characters."
    if message.role != Role.ROLE_USER:
        return "message.role must be ROLE_USER."
    kinds = [part.WhichOneof("content") for part in message.parts]
    if None in kinds:
        return "Every part needs one of text, raw, url or data."
    parts = list(zip(message.parts, kinds, strict=True))
    if not any(kind == "data" or str(getattr(part, kind) or "").strip() for part, kind in parts):
        return "The message is empty. Send at least one part with content."
    for part, kind in parts:
        # An agent that does not expect a file would ignore it and answer as if it had read it.
        media = _media_type(part.media_type) or ("application/json" if kind == "data" else "application/octet-stream")
        if kind != "text" and not any(fnmatchcase(media, mode) for mode in modes):
            also = f" and parts with one of these media types: {', '.join(modes)}" if modes else " only"
            return ContentTypeNotSupportedError(
                f"This agent takes text{also}. The message has another part, so nothing was done."
            )
    return None


# ---------------------------------------------------------------- the server


class A2A:
    """The agent as an ASGI app (`app`), or as `routes` for a FastAPI or Starlette app that you already have.

    With your own app, call `await a2a.close()` in its lifespan after the `yield`. `on_close`, a plain or an async
    function, runs last: for things that belong to the whole server.
    """

    lifespan: Callable[[], Any] = contextlib.nullcontext  # set by serve()

    def __init__(
        self,
        card: Mapping[str, Any],
        handle: Handle,
        host: str | None = None,
        port: int = 0,
        on_close: Callable[[], Any] | None = None,
    ) -> None:
        settings = _Settings.load(os.environ, host, port)
        self.card = _build_card(card, settings)
        budget = _step_budget(self.card)
        if budget and not os.environ.get("A2A_TASK_SECONDS"):
            # End a little earlier than the platform, so that the caller reads our text and no work goes on unseen.
            settings = replace(settings, task_seconds=budget - min(30, budget // 10))
        if not os.environ.get("A2A_MAX_BODY_BYTES") and set(_card_modes(self.card)) - {"application/json"}:
            settings = replace(settings, max_body=FILE_BODY_BYTES)  # an ordinary photo is larger than 1 MiB
        self.settings = settings
        _hide_keys(settings.keys)
        self.engine = _Engine(settings, handle, on_close)
        self.handler = _Handler(self.engine, self.card)
        endpoint = _Endpoint(settings, self.handler)
        self.routes = [_card_route(self.card), Route(RPC_PATH, endpoint)]
        self.app = Starlette(routes=self.routes, lifespan=self._lifespan)
        callers = ", ".join(sorted(set(settings.keys.values()))) or "anybody, no key is set"
        log.info(
            "%s at %s. Callers: %s. State is in memory: run one process; a restart forgets tasks, conversations "
            "and seen messageIds.",
            self.card.name, settings.url + RPC_PATH, callers,
        )  # fmt: skip
        if settings.task_seconds > (waits := budget or AGENTOVERSE_SECONDS):
            log.log(
                logging.WARNING if budget else logging.INFO,
                "Work on one message may take %s s. If Agentoverse calls this agent: it gives up after %s s. "
                "See A2A_TASK_SECONDS in README.md.",
                settings.task_seconds, waits,
            )  # fmt: skip

    async def close(self) -> None:
        """Cancel running work, close sessions, stop commands, free everything."""
        await self.engine.stop()
        await self.handler.aclose()

    @contextlib.asynccontextmanager
    async def _lifespan(self, _app: Any):
        async with self.lifespan():
            yield
            await self.close()


class _Server(uvicorn.Server):
    engine: _Engine
    owns_process = False

    async def shutdown(self, sockets: Any = None) -> None:
        if self.owns_process:  # code that blocks or ignores every cancel would keep the process alive
            last_resort = threading.Timer(EXIT_SECONDS, _exit_now)
            last_resort.daemon = True
            last_resort.start()
        # Uvicorn waits for open requests first. End their work now, or a long task would block the shutdown.
        await self.engine.stop()
        await super().shutdown(sockets)


def _exit_now() -> None:
    log.error("The shutdown took longer than %s seconds. Ending the process.", EXIT_SECONDS)
    _kill_all_commands()
    os._exit(1)


def serve(
    card: Mapping[str, Any],
    handle: Handle,
    on_close: Callable[[], Any] | None = None,
    lifespan: Callable[[], contextlib.AbstractAsyncContextManager[Any]] | None = None,
) -> None:
    """Start the agent as its own server. --host and --port win over HOST and PORT. `on_close` runs at the end, also
    after SIGTERM; code after serve() and atexit functions do not. `lifespan` returns an async context manager, for
    example to open a database: entered before the first request, left when all work has stopped, after on_close."""
    parser = argparse.ArgumentParser(description=str(card.get("name", "A2A agent")))
    parser.add_argument("--host", default=os.environ.get("HOST") or "127.0.0.1")
    parser.add_argument("--port", type=int, default=os.environ.get("PORT") or 9000)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        a2a = A2A(card, handle, args.host, args.port, on_close)
    except StartError as e:
        raise SystemExit(f"Not starting: {e}") from None
    a2a.lifespan = lifespan or a2a.lifespan
    config = uvicorn.Config(
        a2a.app, args.host, args.port, log_config=None, access_log=False, server_header=False,
        timeout_graceful_shutdown=3,  # after the work has stopped
    )  # fmt: skip
    server = _Server(config)
    server.engine, server.owns_process = a2a.engine, True
    if threading.current_thread() is threading.main_thread() and hasattr(signal, "SIGHUP"):
        if signal.getsignal(signal.SIGHUP) == signal.SIG_DFL:  # not under nohup
            signal.signal(signal.SIGHUP, server.handle_exit)  # the terminal was closed: end as after SIGTERM
    server.run()
    if not server.started:  # the lifespan failed; the log has the reason. Newer versions of uvicorn exit by themselves
        raise SystemExit(1)


# ---------------------------------------------------------------- commands and paths


class CommandResult(NamedTuple):
    code: int
    stdout: str
    stderr: str
    truncated: bool  # the end of stdout was dropped because of max_output: the answer is not complete
    stderr_truncated: bool = False  # the beginning of stderr was dropped; its end, where the cause stands, is kept


_ENV_ALLOWED = {
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR", "TEMP", "TMP",
    "SSL_CERT_FILE", "SSL_CERT_DIR",
    "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
}  # fmt: skip
_commands: dict[asyncio.subprocess.Process, dict[int, str]] = {}  # and what it started: process number, start time
_opening: contextvars.ContextVar[list[Program] | None] = contextvars.ContextVar("a2a_opening", default=None)


async def _spawn(
    argv: Sequence[str | os.PathLike[str]],
    cwd: str | os.PathLike[str] | None,
    env: Mapping[str, str] | None,
    **pipes: Any,
) -> asyncio.subprocess.Process:
    if isinstance(argv, str | bytes):
        raise TypeError("argv must be a list, such as ['git', 'status']")
    extra = dict(env or {})
    if any(name.upper().startswith("A2A_API_KEY") for name in extra):
        raise ValueError("Do not give the A2A keys to a command.")
    basic = {k: v for k, v in os.environ.items() if k.upper() in _ENV_ALLOWED or k.startswith("LC_")}
    group: dict[str, Any] = {"start_new_session": True}
    if os.name == "nt":
        group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    process = await asyncio.create_subprocess_exec(
        *map(os.fspath, argv), cwd=cwd, env={**basic, **extra}, stdout=subprocess.PIPE, **pipes, **group
    )
    _commands[process] = {}
    return process


async def _end_tree(process: asyncio.subprocess.Process) -> None:
    try:
        if process.returncode is None:
            _signal_tree(process, force=False)
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(_exit_code(process), 2)
    finally:
        if process in _commands:  # else all have ended, and another program may have the number by now
            _signal_tree(process, force=True)
            _commands.pop(process, None)
        process._transport.close()  # there is no public way to close the pipes


class Program:
    """A program that goes on running: write to `stdin`, read from `stdout` (both are asyncio streams). `stdin` is
    None after start_command(..., stdin=False)."""

    def __init__(self, process: asyncio.subprocess.Process) -> None:
        self.process, self.stdin, self.stdout = process, process.stdin, process.stdout
        self._watcher = asyncio.create_task(self._watch())

    async def _watch(self) -> None:
        """When it ends by itself, its children would hold the output open, and readline() would wait for ever."""
        while self.alive:
            await asyncio.sleep(0.2)
        if self.process in _commands:
            _signal_tree(self.process, force=True)
            _commands.pop(self.process, None)
        await asyncio.sleep(1)  # time to read the rest
        await self.close()

    @property
    def alive(self) -> bool:
        return self.process.returncode is None

    async def close(self) -> None:
        """Stop it with everything it started."""
        await _end_tree(self.process)


async def start_command(
    argv: Sequence[str | os.PathLike[str]],
    cwd: str | os.PathLike[str] | None = None,
    env: Mapping[str, str] | None = None,
    stdin: bool = True,
) -> Program:
    """Start a program that keeps a conversation, with the same rules as run_command(). Use it with turn.session():

        program = await turn.session(lambda: start_command(["my-agent", "chat"]))

    Its stderr goes to the stderr of the server. A line on its stdout may have up to 16 MB. `stdin=False` is for a
    program that you call over a port: some read a piped standard input to its end before they start."""
    pipe = subprocess.PIPE if stdin else subprocess.DEVNULL
    program = Program(await _spawn(argv, cwd, env, stdin=pipe, limit=16 * 1024 * 1024))
    if (programs := _opening.get()) is not None:
        programs.append(program)
    return program


async def run_command(
    argv: Sequence[str | os.PathLike[str]],
    input: str | bytes | None = None,
    cwd: str | os.PathLike[str] | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float | None = None,
    max_output: int = 1_000_000,
) -> CommandResult:
    """Run a program without a shell. A cancel, the time limit and a shutdown stop it with all its children.

    Text from a caller goes in as `input`, or in `argv` after "--", or through safe_arg().
    The program sees only basic variables such as PATH and HOME, plus those you name in `env`.
    `max_output` limits stdout and stderr, in bytes each: the beginning of stdout and the end of stderr are kept.
    Raises TimeoutError after `timeout` seconds.
    Children that still run when the program ends by itself are stopped too, except those in a session of their own.
    """
    process = await _spawn(
        argv, cwd, env, stdin=subprocess.DEVNULL if input is None else subprocess.PIPE, stderr=subprocess.PIPE
    )

    async def write() -> None:
        if input is not None:
            with contextlib.suppress(ConnectionError):  # it did not read all of its input
                process.stdin.write(input.encode() if isinstance(input, str) else input)
                await process.stdin.drain()
            process.stdin.close()

    out, err, cut = bytearray(), bytearray(), [False, False]

    async def read(stream: asyncio.StreamReader, kept: bytearray) -> None:
        while chunk := await stream.read(65536):
            kept += chunk
            if (extra := len(kept) - max_output) > 0:
                if kept is out:
                    del kept[max_output:]
                else:
                    del kept[:extra]
                cut[kept is err] = True

    pipes = asyncio.gather(read(process.stdout, out), read(process.stderr, err), write())
    pipes.add_done_callback(lambda p: p.cancelled() or p.exception())  # mark a late error as seen
    try:
        try:
            code = await asyncio.wait_for(_exit_code(process), timeout)
        except asyncio.TimeoutError:
            raise TimeoutError(f"{os.fspath(argv[0])} took longer than {timeout} seconds") from None
        _signal_tree(process, force=True)  # children it left behind would keep the output open
        with contextlib.suppress(asyncio.TimeoutError):  # a daemon it started may still do so
            await asyncio.wait_for(pipes, 2)
        return CommandResult(code, out.decode("utf-8", "replace"), err.decode("utf-8", "replace"), *cut)
    finally:
        try:
            await _end_tree(process)
        finally:
            pipes.cancel()


async def _exit_code(process: asyncio.subprocess.Process) -> int:
    # Not process.wait(): in some Python versions it also waits until children have closed the output.
    while process.returncode is None:
        await asyncio.sleep(0.02)
    return process.returncode


def _signal_tree(process: asyncio.subprocess.Process, force: bool) -> None:
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True, check=False)
        return
    number = signal.SIGKILL if force else signal.SIGTERM
    known = _commands.get(process, {})
    running = process.returncode is None
    if running or known:  # look before the kill: the children of a program that has ended have another parent
        table = _processes()
        family = [pid for pid, began in known.items() if pid in table and table[pid][1] == began]
        family += [process.pid] if running else []
        for parent in family:  # it grows while the loop runs
            family += [pid for pid, (its_parent, _) in table.items() if its_parent == parent and pid not in family]
        known = {pid: table[pid][1] for pid in family if pid in table and pid != process.pid}
        if process in _commands:
            _commands[process] = known
    with contextlib.suppress(ProcessLookupError, PermissionError):  # all gone, or only zombies are left (macOS)
        os.killpg(process.pid, number)
    for pid in known:  # those with a session of their own are not in the group
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.kill(pid, number)


def _processes() -> dict[int, tuple[int, str]]:
    """All processes of this computer: number -> (number of the parent, start time)."""
    table = {}
    if os.path.exists("/proc/self/stat"):  # Linux, where small images have no `ps`
        for name in filter(str.isdigit, os.listdir("/proc")):
            with contextlib.suppress(OSError):  # it has just ended
                fields = Path("/proc", name, "stat").read_text(errors="replace").rpartition(")")[2].split()
                table[int(name)] = (int(fields[1]), fields[19])
        return table
    try:
        ps = ["ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart="]
        for line in subprocess.run(ps, capture_output=True, text=True, timeout=2, check=True).stdout.splitlines():
            pid, parent, began = line.split(None, 2)
            table[int(pid)] = (int(parent), began.strip())
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        log.warning("`ps` does not work (%s). Commands that run in a session of their own are not stopped.", e)
    return table


def _kill_all_commands() -> None:
    for process in list(_commands):
        _signal_tree(process, force=True)


atexit.register(_kill_all_commands)


def safe_arg(value: str) -> str:
    """For a program that has no "--": refuse a value that it would read as an option."""
    if value.startswith("-") or "\0" in value:
        raise ValueError("The value must not start with '-'.")
    return value


def safe_path(root: str | os.PathLike[str], name: str) -> Path:
    """The path of `name` inside the folder `root`, links followed. Raises ValueError when it would be outside.
    "." is the folder itself, for a tool that lists it; think of that before you delete."""
    base = Path(root).resolve(strict=True)
    try:
        path = (base / name).resolve() if name else None
    except (OSError, RuntimeError, ValueError):  # a loop of links, or a zero byte
        path = None
    if path is None or not path.is_relative_to(base):
        raise ValueError("The path is not inside the allowed folder.")
    return path
