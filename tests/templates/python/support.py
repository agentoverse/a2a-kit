"""Starts an agent of the Python template in this process and talks to it over real HTTP.

Run the tests from the repo root (the FastAPI tests are skipped without fastapi):

    uv run --no-project --python 3.14 --with "a2a-sdk[http-server]==1.4.1" --with uvicorn==0.54.0 --with fastapi \\
        python -m unittest discover -s tests/templates/python
"""

import contextlib
import faulthandler
import http.client
import json
import logging
import os
import socket
import sys
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest import mock

TEMPLATE = Path(__file__).resolve().parents[3] / "skills/add-a2a/templates/python"
sys.path[:0] = [str(TEMPLATE), str(Path(__file__).resolve().parent)]

import uvicorn  # noqa: E402

import a2a_runtime as runtime  # noqa: E402

CARD = {
    "name": "Test Agent",
    "description": "For tests.",
    "version": "1.0.0",
    "skills": [{"id": "s", "name": "S", "description": "Does it.", "tags": ["t"]}],
}
SECONDS = 60  # nothing here takes so long, also on a busy computer; a longer wait is a failure


class Timed:
    """Mixin for a TestCase: a test that hangs ends the process with the stack of every thread, not the whole run."""

    def run(self, result=None):
        faulthandler.dump_traceback_later(3 * SECONDS, exit=True)
        try:
            return super().run(result)
        finally:
            faulthandler.cancel_dump_traceback_later()


class Test(Timed, unittest.TestCase):
    pass


def until(condition, what="the condition"):
    """Polls. Tests wait for what must happen, never for a time in which it should have happened."""
    end = time.monotonic() + SECONDS
    while not (value := condition()):
        assert time.monotonic() < end, f"{what} did not come true"
        time.sleep(0.01)
    return value


SETTINGS = ("A2A_", "HOST", "PORT", "ENVIRONMENT", "ENV", "APP_ENV")


def settings(**values):
    """The environment with only these settings of the runtime."""
    clean = {k: v for k, v in os.environ.items() if not k.startswith("A2A_") and k not in SETTINGS}
    return mock.patch.dict(os.environ, {**clean, **{k: str(v) for k, v in values.items()}}, clear=True)


def listen(first=26110, count=50):
    """A listening socket. Test files that run at the same time begin their search at different ports."""
    for i in range(count):
        s = socket.socket()
        with contextlib.suppress(OSError):
            s.bind(("127.0.0.1", first + (os.getpid() + i) % count))
            s.listen()
            return s
        s.close()
    raise RuntimeError("no free port")


def free_port():
    """For a server in its own process. Not a port that listen() gives to another test in the meantime."""
    with listen(26160, 30) as s:
        return s.getsockname()[1]


class Agent:
    """`with Agent(handle, A2A_API_KEY="...") as agent:`; `app` replaces the ASGI app that is served."""

    def __init__(self, handle, card=None, app=None, host=None, **env):
        self.socket = listen()
        self.port = self.socket.getsockname()[1]
        with settings(**env):
            host = host or (None if "A2A_PUBLIC_URL" in env else "127.0.0.1")
            self.a2a = runtime.A2A(card or CARD, handle, host, self.port)
        self.app = app(self.a2a) if app else self.a2a.app
        self.key = env.get("A2A_API_KEY")

    def __enter__(self):
        config = uvicorn.Config(self.app, log_config=None, timeout_graceful_shutdown=10)
        self.server = runtime._Server(config)
        self.server.engine = self.a2a.engine
        self.thread = threading.Thread(target=self.server.run, args=([self.socket],), daemon=True)
        self.thread.start()
        until(lambda: self.server.started or not self.thread.is_alive())
        assert self.server.started, "the server did not start"
        return self

    def __exit__(self, *_):
        self.server.should_exit = True
        self.thread.join(SECONDS)
        assert not self.thread.is_alive(), "the server did not stop"

    def request(self, body, headers=None, method="POST", path="/a2a", key="", timeout=SECONDS):
        """Returns (status, headers, body)."""
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        key = self.key if key == "" else key
        sent = {"A2A-Version": "1.0", "Content-Type": "application/json"}
        if key:
            sent["Authorization"] = f"Bearer {key}"
        sent.update(headers or {})
        sent = {k: v for k, v in sent.items() if v is not None}
        with contextlib.closing(connection):
            connection.request(method, path, body, sent)
            response = connection.getresponse()
            return response.status, response.headers, response.read().decode()

    def rpc(self, method, params, key="", **options):
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": method, "params": params})
        status, _, reply = self.request(body, key=key, **options)
        reply = json.loads(reply)
        assert reply["id"] == (None if status == 401 else 7), reply
        return reply

    def send(self, text, now=False, key="", **fields):
        """SendMessage. Returns the task, or the error."""
        reply = self.rpc("SendMessage", params(text, now, **fields), key)
        return reply["result"]["task"] if "result" in reply else reply["error"]

    def get(self, task, key=""):
        reply = self.rpc("GetTask", {"id": task["id"]}, key)
        return reply.get("result") or reply["error"]

    def cancel(self, task, key=""):
        reply = self.rpc("CancelTask", {"id": task["id"]}, key)
        return reply.get("result") or reply["error"]

    def wait(self, task, *states):
        """Polls until the task has one of the states."""
        until(lambda: state(self.get(task)) in states, f"one of the states {states}")
        return self.get(task)

    @contextlib.contextmanager
    def events(self, method, request):
        """The events of a stream, as an iterator. Leaving the block hangs up."""
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=SECONDS)
        headers = {"A2A-Version": "1.0", "Accept": "text/event-stream"}
        if self.key:
            headers["Authorization"] = f"Bearer {self.key}"
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": method, "params": request})
        connection.request("POST", "/a2a", body, headers)
        response = connection.getresponse()
        assert response.headers["content-type"].startswith("text/event-stream"), response.read()

        def lines():
            for line in response:
                if line.startswith(b"data:"):
                    event = json.loads(line[5:])
                    yield event.get("result") or event

        try:
            yield lines()
        finally:
            response.close()
            connection.close()


def params(text, now=False, parts=None, request_metadata=None, **fields):
    """`now` is returnImmediately; `fields` go into the message."""
    message = {"messageId": str(uuid.uuid4()), "role": "ROLE_USER", "parts": parts or [{"text": text}], **fields}
    request = {"message": message, "configuration": {"returnImmediately": now}}
    return {**request, "metadata": request_metadata} if request_metadata else request


def as_written(text):
    """JSON in which 900.0 is another value than 900, as it is for many readers."""
    return json.loads(text, parse_float=lambda number: f"written as {number}")


def state(task):
    return task["status"]["state"].removeprefix("TASK_STATE_") if "status" in task else task


def answer(task):
    return task["status"]["message"]["parts"][0]["text"]


@contextlib.contextmanager
def logs():
    """The records of the runtime's log."""
    records = []
    handler = logging.Handler()
    handler.emit = lambda record: records.append(handler.format(record))
    logger = logging.getLogger("a2a_runtime")
    logger.addHandler(handler)
    try:
        yield records
    finally:
        logger.removeHandler(handler)
