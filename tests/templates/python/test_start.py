"""Guarantees 1 (card), 9 (start-up checks), 10 (shutdown) and mounting."""

import contextlib
import json
import os
import runpy
import signal
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

from support import (
    CARD,
    SECONDS,
    TEMPLATE,
    Agent,
    Test,
    answer,
    as_written,
    free_port,
    logs,
    params,
    runtime,
    settings,
    state,
    until,
)

HTTPS = "https://agent.example.com"
TRANSPORT = "urn:agentoverse:extensions:task-transport:v1"


async def hello(turn):
    return runtime.done(f"hello {turn.caller}")


def start(host="127.0.0.1", card=CARD, **env):
    with settings(**env):
        return runtime.A2A(card, hello, host, 9000)


class Card(Test):
    def test_public_card_in_the_1_0_form(self):
        with Agent(hello, A2A_API_KEY="key-one") as agent:
            status, headers, body = agent.request(None, method="GET", path="/.well-known/agent-card.json", key=None)
        card = json.loads(body)
        self.assertEqual((status, headers["content-type"]), (200, "application/json"))
        url = f"http://127.0.0.1:{agent.port}/a2a"
        interface = {"url": url, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}
        self.assertEqual(card["supportedInterfaces"], [interface])
        self.assertEqual(card["securitySchemes"], {"bearer": {"httpAuthSecurityScheme": {"scheme": "Bearer"}}})
        self.assertEqual(list(card["securityRequirements"][0]["schemes"]), ["bearer"])
        self.assertIs(card["capabilities"]["streaming"], True)
        self.assertNotIn("key-one", body)

    def test_public_url_and_no_auth_without_keys(self):
        card = start(host="0.0.0.0", A2A_PUBLIC_URL=HTTPS + "/", A2A_ALLOW_ANONYMOUS="1").card
        self.assertEqual(card.supported_interfaces[0].url, HTTPS + "/a2a")
        self.assertFalse(card.security_schemes or card.security_requirements)

    def test_streaming_off_is_declared_and_true(self):
        with Agent(hello, card={**CARD, "capabilities": {"streaming": False}}) as agent:
            self.assertFalse(agent.a2a.card.capabilities.streaming)
            self.assertEqual(agent.rpc("SendStreamingMessage", params("x"))["error"]["code"], -32004)

    def test_whole_numbers_stay_whole_on_the_wire(self):
        numbers = {
            "a": [{"b": 1}, -2, 0],
            "large": 2**53,
            "id": 10**18,
            "real": 0.5,
            "float": 3.0,
            "text": "900.0",
            "on": True,
        }
        extension = {"uri": TRANSPORT, "params": {"stepBudgetSeconds": 900, "more": numbers}}
        with Agent(hello, card={**CARD, "capabilities": {"extensions": [extension]}}) as agent:
            _, headers, body = agent.request(None, method="GET", path="/.well-known/agent-card.json")
            again = {"If-None-Match": headers["etag"]}
            self.assertEqual(agent.request(None, again, "GET", "/.well-known/agent-card.json")[0], 304)
        written = as_written(body)["capabilities"]["extensions"][0]["params"]
        self.assertEqual(written, {"stepBudgetSeconds": 900, "more": {**numbers, "real": "written as 0.5", "float": 3}})
        self.assertEqual(json.loads(body)["capabilities"]["extensions"], [extension])
        with self.assertRaisesRegex(runtime.StartError, "digits"):
            start(card={**CARD, "capabilities": {"extensions": [{"uri": "x", "params": {"id": 2**53 + 1}}]}})

    def test_the_time_limit_fits_the_task_transport(self):
        def limit(budget=None, **env):
            transport = {"uri": TRANSPORT, "params": {} if budget is None else {"stepBudgetSeconds": budget}}
            with logs() as records:
                a2a = start(card={**CARD, "capabilities": {"extensions": [transport]}}, **env)
            return a2a.settings.task_seconds, "gives up after" in str(records)

        # A value that the platform does not take counts as 600 there.
        for budget, wanted in (
            (900, 870),
            (1500, 1470),
            (20, 18),
            (1, 1),
            (None, 570),
            (1501, 570),
            (0.5, 570),
            ("9", 570),
        ):
            with self.subTest(budget):
                self.assertEqual(limit(budget), (wanted, False))
        self.assertEqual(limit(900, A2A_TASK_SECONDS=100), (100, False))
        self.assertEqual(limit(300, A2A_TASK_SECONDS=600), (600, True))
        for env, told in (({}, True), ({"A2A_TASK_SECONDS": 200}, False)):  # without the transport
            with self.assertLogs("a2a_runtime", "INFO") as log:
                self.assertEqual(start(**env).settings.task_seconds, env.get("A2A_TASK_SECONDS", 600))
            self.assertEqual("gives up after 205 s" in str(log.output), told)

    def test_a_wrong_card_does_not_start(self):
        for wrong in ({"nam": "x"}, {"skills": []}, {"description": ""}, {"skills": [{"id": "x"}]}):
            with self.subTest(wrong), self.assertRaises(runtime.StartError):
                start(card={**CARD, **wrong})


class StartChecks(Test):
    def refuses(self, word, **env):
        with self.assertRaises(runtime.StartError) as caught:
            start(**env)
        self.assertIn(word, str(caught.exception))
        self.assertNotIn("sesame", str(caught.exception))

    def test_loopback_needs_nothing(self):
        for host in ("127.0.0.1", "localhost", "::1", "127.0.0.2"):
            start(host)
        self.assertEqual(start("::1").settings.url, "http://[::1]:9000")

    def test_public_start(self):
        hosts = ({"host": "0.0.0.0"}, {"host": "10.0.0.1"})
        flags = ({"A2A_PRODUCTION": "1"}, {"A2A_PRODUCTION": "true"}, {"ENVIRONMENT": "production"})
        for exposed in (*hosts, *flags):
            with self.subTest(exposed):
                self.refuses("A2A_PUBLIC_URL", A2A_API_KEY="sesame", **exposed)
                self.refuses("A2A_PUBLIC_URL", A2A_API_KEY="sesame", A2A_PUBLIC_URL="http://a.example", **exposed)
                self.refuses("A2A_API_KEY", A2A_PUBLIC_URL=HTTPS, **exposed)
                start(A2A_PUBLIC_URL=HTTPS, A2A_API_KEY="sesame", **exposed)
                start(A2A_PUBLIC_URL=HTTPS, A2A_ALLOW_ANONYMOUS="1", **exposed)

    def test_a_public_address_on_a_loopback_host_is_a_public_start(self):
        self.refuses("A2A_API_KEY", host="127.0.0.1", A2A_PUBLIC_URL=HTTPS)
        start("127.0.0.1", A2A_PUBLIC_URL=HTTPS, A2A_API_KEY="sesame")
        start("127.0.0.1", A2A_PUBLIC_URL="http://localhost:9000")
        self.refuses("/a2a", host="127.0.0.1", A2A_PUBLIC_URL=HTTPS.rstrip("/") + "/a2a", A2A_API_KEY="sesame")

    def test_mounted_the_address_is_unknown(self):
        self.refuses("A2A_PUBLIC_URL", host=None)
        self.refuses("A2A_API_KEY", host=None, A2A_PUBLIC_URL=HTTPS)
        start(host=None, A2A_PUBLIC_URL="http://127.0.0.1:8000")

    def test_wrong_settings(self):
        self.refuses("A2A_API_KEYS", A2A_API_KEYS="sesame")
        self.refuses("A2A_API_KEYS", A2A_API_KEYS="ann:")
        self.refuses("two names", A2A_API_KEYS="ann:sesame,bob:sesame")
        self.refuses("no key", A2A_API_KEYS=" , ")
        self.refuses("cannot be read", A2A_API_KEYS_FILE="/does/not/exist")
        self.refuses("A2A_TASK_SECONDS", A2A_TASK_SECONDS="soon")
        for url in ("agent.example.com", "http://[::1", "https://a.example:port", "https://user:sesame@a.example"):
            self.refuses("A2A_PUBLIC_URL", A2A_PUBLIC_URL=url)

    def test_keys_from_a_file(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder, "keys")
            file.write_text("\ufeff# callers\nann:sesame\n\nann:second:key\nbob:other\n")
            keys = start(A2A_API_KEYS_FILE=str(file)).settings.keys
        self.assertEqual(sorted(keys.values()), ["ann", "ann", "bob"])
        self.assertNotIn("sesame", repr(keys))


SHUTDOWN_AGENT = """
import sys
from a2a_runtime import Turn, run_command, done, serve
async def handle(turn):
    if turn.text == "process":
        code = "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(600)']);"
        code += "open(sys.argv[1],'w').write(str(p.pid)); time.sleep(600)"
        await run_command([sys.executable, "-c", code, turn.metadata["file"]])
    return done("hello")
serve(%r, handle)
"""


SESSION_AGENT = """
import asyncio, os, sys, time
from pathlib import Path
import a2a_runtime
from a2a_runtime import Turn, ask, done, serve, start_command
a2a_runtime.CLOSE_SECONDS = 0.5
folder = Path(sys.argv.pop(1))
def note(what):
    with open(folder / "log", "a") as file:
        file.write(what + "\\n")
class Session:
    async def start(self, name):
        self.name, self.program = name, await start_command([sys.executable, "-c", "import time; time.sleep(600)"])
        note(f"pid {self.program.process.pid}")
        return self
    async def close(self):
        note("closing " + self.name)
        if self.name == "hangs":
            while True:
                try:
                    await asyncio.sleep(1)
                except asyncio.CancelledError:
                    pass
        if self.name == "fails":
            raise RuntimeError("no")
        if self.name == "freezes":  # the whole server
            time.sleep(600)
        await self.program.close()
        note("closed " + self.name)
class Blocks(Session):
    def close(self):
        note("closing blocks")
        time.sleep(600)
class Value:
    def close(self):
        note("closed value")
async def handle(turn):
    turn.conversation["value"] = Value()
    session = await turn.session(lambda: (Blocks if turn.text == "blocks" else Session)().start(turn.text))
    if turn.text == "works":
        await asyncio.sleep(600)
    return ask("?", session) if turn.text == "asks" else done("x")
serve(%r, handle, on_close=lambda: note("closed all"))
"""


LIFESPAN_AGENT = """
import asyncio, contextlib, sys
from pathlib import Path
from a2a_runtime import done, serve
folder = Path(sys.argv.pop(1))
state = []
def note(what):
    with open(folder / "log", "a") as file:
        file.write(what + "\\n")
@contextlib.asynccontextmanager
async def lifespan():
    note("open")
    async with asyncio.timeout(600) if hasattr(asyncio, "timeout") else contextlib.nullcontext():  # one task for both ends
        state.append("open")
        yield
        note("closed")
async def handle(turn):
    if turn.text == "wait":
        try:
            await asyncio.sleep(600)
        finally:
            note("cancelled")
    return done(state[0])
serve(%r, handle, on_close=lambda: note("on_close"), lifespan=lifespan)
"""


def gone(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True


class Server(Test):
    """The real start command, in its own process."""

    @contextlib.contextmanager
    def process(self, *arguments, code=None, **env):
        command = [sys.executable, "-c", code, *arguments] if code else [sys.executable, "a2a_agent.py", *arguments]
        with settings(**env, PYTHONDONTWRITEBYTECODE="1"):
            process = subprocess.Popen(command, cwd=TEMPLATE, stderr=subprocess.PIPE, text=True)
        try:
            yield process
        finally:
            process.kill()
            process.communicate()

    @contextlib.contextmanager
    def server(self, code=None, *arguments, **env):
        """The process and a client for it. The key shows that no server of another test is on the port."""
        client = Agent.__new__(Agent)  # only its client side
        client.key = str(uuid.uuid4())
        listed = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "ListTasks"})

        def answers():
            with contextlib.suppress(OSError):
                return client.request(listed)[0] == 200

        while True:
            client.port = free_port()
            port = ("--port", str(client.port))
            with self.process(*arguments, *port, code=code, A2A_API_KEY=client.key, **env) as process:
                until(lambda: answers() or process.poll() is not None, "the start of the server")
                if process.poll() is None:
                    yield process, client
                    return

    def test_the_shipped_agent_works(self):
        with self.server(PORT="1") as (process, client):
            self.assertIn("I greet people", answer(client.send("Hello.")))
            question = client.send("greet me")
            self.assertEqual(state(question), "INPUT_REQUIRED")
            reply = client.send("Ada", taskId=question["id"], contextId=question["contextId"])
            self.assertEqual(answer(reply), "Hello, Ada!")
            self.assertEqual(answer(client.send("greet me", contextId=reply["contextId"])), "Hello, Ada!")
            process.send_signal(signal.SIGTERM)
            process.wait(SECONDS)
            self.assertIn("State is in memory: run one process", process.stderr.read())

    def test_host_from_the_environment_is_checked(self):
        with self.process(HOST="0.0.0.0") as process:
            _, error = process.communicate(timeout=SECONDS)
        self.assertEqual(process.returncode, 1)
        self.assertEqual(len(error.strip().splitlines()), 1, error)
        self.assertIn("Not starting: A2A_PUBLIC_URL", error)

    @unittest.skipIf(os.name == "nt", "signals")
    def test_an_open_stream_does_not_hold_up_the_shutdown(self):
        with self.server() as (process, client):
            question = client.send("greet me")
            with client.events("SubscribeToTask", {"id": question["id"]}) as events:
                next(events)
                process.send_signal(signal.SIGTERM)
                process.wait(10)  # as `docker stop` does

    @unittest.skipIf(os.name == "nt", "signals")
    def test_shutdown_cancels_work_and_stops_processes(self):
        code = SHUTDOWN_AGENT % CARD
        with tempfile.TemporaryDirectory() as folder, self.server(code) as (process, client):
            file = Path(folder, "pid")
            with client.events("SendStreamingMessage", params("process", metadata={"file": str(file)})) as events:
                next(events)
                until(lambda: file.exists() and file.read_text(), "the start of the program")
                process.send_signal(signal.SIGTERM)
                last = list(events)[-1]
            process.wait(SECONDS)
            self.assertEqual(state(last["statusUpdate"]), "CANCELED")
            until(lambda: gone(int(file.read_text())), "the end of the program")

    @unittest.skipIf(os.name == "nt", "signals")
    def test_shutdown_closes_sessions(self):
        for names, how in ((("rests", "asks", "works"), signal.SIGTERM), (("rests", "asks", "works"), signal.SIGHUP),
                           (("hangs", "fails", "blocks", "rests"), signal.SIGTERM),
                           (("freezes",), signal.SIGTERM)):  # fmt: skip
            with self.subTest(names, how=how), tempfile.TemporaryDirectory() as folder:
                log = Path(folder, "log")
                with self.server(SESSION_AGENT % CARD, folder) as (process, client):
                    for name in names:
                        client.send(name, now=name == "works")
                    until(lambda: log.exists() and log.read_text().count("pid") == len(names))
                    process.send_signal(how)
                    process.wait(15)
                lines = log.read_text().splitlines()
                for name in names:
                    self.assertEqual(lines.count(f"closing {name}"), 1, lines)
                    self.assertEqual(lines.count(f"closed {name}"), name in ("rests", "asks", "works"), lines)
                if "freezes" not in names:
                    self.assertEqual((lines.count("closed value"), lines[-1]), (len(names), "closed all"))
                for line in lines:
                    if line.startswith("pid "):
                        until(lambda pid=int(line[4:]): gone(pid), "the end of the program")

    @unittest.skipIf(os.name == "nt", "signals")
    def test_a_lifespan_is_open_before_the_first_message_and_closed_last(self):
        with tempfile.TemporaryDirectory() as folder, self.server(LIFESPAN_AGENT % CARD, folder) as (process, client):
            self.assertEqual(answer(client.send("x")), "open")
            client.send("wait", now=True)
            process.send_signal(signal.SIGTERM)
            process.wait(SECONDS)
            self.assertEqual(Path(folder, "log").read_text().split(), ["open", "cancelled", "on_close", "closed"])

    def test_a_lifespan_that_fails_stops_the_start(self):
        code = LIFESPAN_AGENT % CARD
        with self.process("/does/not/exist", "--port", str(free_port()), code=code) as process:
            _, error = process.communicate(timeout=SECONDS)
        self.assertIn(process.returncode, (1, 3))  # 3 comes from newer versions of uvicorn
        self.assertIn("No such file", error)


class Keys(Test):
    def test_they_leave_the_environment(self):
        with settings(A2A_API_KEYS="ann:sesame", A2A_API_KEY="other"):
            first = runtime.A2A(CARD, hello, "127.0.0.1", 9000)
            self.assertNotIn("sesame", str(os.environ))
            self.assertFalse([name for name in os.environ if name.startswith("A2A_API_KEY")])
            second = runtime.A2A(CARD, hello, "127.0.0.1", 9001)  # a second agent in the same process
            self.assertEqual(second.settings.keys, first.settings.keys)
            # A child process must not start without keys, as if none had been set.
            code = f"import a2a_runtime as r; r.serve({CARD!r}, None)"
            child = subprocess.run([sys.executable, "-c", code], cwd=TEMPLATE, capture_output=True, text=True)
            self.assertEqual(child.returncode, 1)
            self.assertIn("Not starting: The process that started this one has read the A2A keys", child.stderr)
            os.environ["A2A_API_KEY"] = "new"
            self.assertEqual(list(start(A2A_API_KEY="new").settings.keys.values()), ["default"])

    def test_not_before_the_settings_are_right(self):
        with settings(A2A_API_KEY="sesame", A2A_TASK_SECONDS="soon"):
            with self.assertRaises(runtime.StartError):
                runtime.A2A(CARD, hello, "127.0.0.1", 9000)
            self.assertEqual(os.environ["A2A_API_KEY"], "sesame")


class Packages(Test):
    def test_an_old_package_is_named(self):
        versions = {"a2a-sdk": "1.4.1", "sse-starlette": "3.0.4", "uvicorn": "0.54.0"}
        with mock.patch("importlib.metadata.version", versions.__getitem__):
            with self.assertRaisesRegex(ImportError, r"sse-starlette 3.2.1 or newer, but 3.0.4 is installed.*bridge"):
                runpy.run_path(str(TEMPLATE / "a2a_runtime.py"))
            for fine in ("3.2.1", "3.3.0", "3.10.0", "4.0", "4.0.0rc1"):
                versions["sse-starlette"] = fine
                runtime._check_packages(sse_starlette="3.2.1")
        with self.assertRaisesRegex(ImportError, "not installed"):
            runtime._check_packages(no_such_package="1.0")


class Mounting(Test):
    def check(self, build):
        with Agent(hello, app=build, A2A_API_KEY="key-one") as agent:
            status, _, body = agent.request(None, method="GET", path="/own")
            self.assertEqual((status, json.loads(body)), (200, {"own": True}))
            self.assertEqual(agent.request(None, method="GET", path="/.well-known/agent-card.json")[0], 200)
            self.assertEqual(answer(agent.send("x")), "hello default")
            self.assertEqual(agent.request("{}", key=None)[0], 401)
            with agent.events("SendStreamingMessage", params("x")) as events:
                self.assertEqual(state(list(events)[-1]["statusUpdate"]), "COMPLETED")
        return agent

    def test_starlette(self):
        from starlette.applications import Starlette
        from starlette.responses import JSONResponse
        from starlette.routing import Route

        def build(a2a):
            return Starlette(routes=[Route("/own", lambda _: JSONResponse({"own": True})), *a2a.routes])

        self.check(build)

    def fastapi(self):
        try:
            from fastapi import FastAPI
        except ImportError:
            self.skipTest("fastapi is not installed")
        return FastAPI

    def test_fastapi_routes_with_middleware_and_lifespan(self):
        FastAPI = self.fastapi()
        closed = []

        def build(a2a):
            @contextlib.asynccontextmanager
            async def lifespan(_):
                yield
                await a2a.close()
                closed.append(True)

            app = FastAPI(lifespan=lifespan)
            app.get("/own")(lambda: {"own": True})
            app.router.routes.extend(a2a.routes)

            @app.middleware("http")
            async def passes(request, call_next):
                return await call_next(request)

            return app

        self.check(build)
        self.assertEqual(closed, [True])

    def test_fastapi_mount(self):
        FastAPI = self.fastapi()

        def build(a2a):
            app = FastAPI()
            app.get("/own")(lambda: {"own": True})
            app.mount("/", a2a.app)
            return app

        self.check(build)


if __name__ == "__main__":
    unittest.main()
