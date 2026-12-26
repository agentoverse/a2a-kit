"""Guarantees 11 (run_command) and 12 (safe_path)."""

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

from support import SECONDS, Test, Timed, runtime, settings

PARENT = """
import signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('up', flush=True); time.sleep(600)"
p = subprocess.Popen([sys.executable, "-c", child], stdout=subprocess.PIPE)
p.stdout.readline()
open(sys.argv[1], "w").write(str(p.pid))
"""


def run(code, *arguments, **options):
    return runtime.run_command([sys.executable, "-c", code, *arguments], **options)


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


class RunCommand(Timed, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.pid = self.folder / "pid"

    async def child(self):
        for _ in range(50 * SECONDS):
            if self.pid.exists() and self.pid.read_text():
                break
            await asyncio.sleep(0.02)
        return int(self.pid.read_text())

    async def gone(self, pid):
        for _ in range(50 * SECONDS):
            if not alive(pid):
                return True
            await asyncio.sleep(0.02)
        return False

    async def test_code_output_and_input(self):
        code = "import sys; print(sys.stdin.read().upper()); print('oops', file=sys.stderr); sys.exit(3)"
        result = await run(code, input="žluťoučký")
        self.assertEqual(tuple(result), (3, "ŽLUŤOUČKÝ\n", "oops\n", False, False))
        self.assertEqual((await run("import sys; print(repr(sys.stdin.read()))")).stdout, "''\n")
        self.assertEqual((await run("print(1)", input="x" * 1_000_000)).code, 0)  # input that nobody reads
        self.assertEqual((await run("import os; print(os.getcwd())", cwd=self.folder)).code, 0)

    async def test_no_shell(self):
        result = await run("import sys; print(sys.argv[1:])", "--", "$(id); `id` | x")
        self.assertEqual(result.stdout, "['--', '$(id); `id` | x']\n")
        with self.assertRaises(TypeError):
            await runtime.run_command("ls -l")

    async def test_environment_is_an_allow_list(self):
        with settings(A2A_API_KEY="sesame", A2A_API_KEYS="ann:sesame", OTHER_SECRET="sesame", LC_ALL="C"):
            result = await run("import os; print(dict(os.environ))", env={"WANTED": "yes"})
        self.assertNotIn("sesame", result.stdout)
        self.assertIn("'WANTED': 'yes'", result.stdout)
        self.assertIn("'PATH'", result.stdout)
        with self.assertRaises(ValueError):
            await run("", env={"A2A_API_KEY": "x"})

    async def test_output_limit(self):
        result = await run("print('x' * 5_000_000)", max_output=1000)
        self.assertEqual((result.code, len(result.stdout), result.truncated), (0, 1000, True))
        self.assertFalse(result.stderr_truncated)

    async def test_a_long_log_does_not_cut_the_answer_and_keeps_its_end(self):
        code = "import sys; sys.stderr.write('debug\\n' * 500_000 + 'REAL CAUSE'); print('the answer')"
        result = await run(code)
        self.assertEqual((result.stdout, result.truncated, result.stderr_truncated), ("the answer\n", False, True))
        self.assertEqual((len(result.stderr), result.stderr[-10:]), (1_000_000, "REAL CAUSE"))
        for size, kept, cut in ((3, "abc", False), (2, "bc", True), (0, "", True)):
            result = await run("import sys; sys.stderr.write('abc')", max_output=size)
            self.assertEqual(result[2:], (kept, False, cut))

    async def test_a_program_without_standard_input(self):
        program = await runtime.start_command([sys.executable, "-c", "import sys; print(repr(sys.stdin.read()))"])
        with self.assertRaises(asyncio.TimeoutError):  # it reads until the pipe is closed
            await asyncio.wait_for(program.stdout.readline(), 1)
        await program.close()
        code = "import os, stat; print(stat.S_ISFIFO(os.fstat(0).st_mode), repr(os.read(0, 9)))"
        program = await runtime.start_command([sys.executable, "-c", code], stdin=False)
        self.assertIsNone(program.stdin)
        self.assertEqual(await asyncio.wait_for(program.stdout.readline(), SECONDS), b"False b''\n")
        await program.close()

    @unittest.skipIf(os.name == "nt", "signals")
    async def test_timeout_stops_the_whole_tree(self):
        for limit in (0.5, 5, SECONDS):  # on a busy computer the program may not even start in half a second
            with self.assertRaises(TimeoutError):
                await run(PARENT + "time.sleep(600)", self.pid, timeout=limit)
            if self.pid.exists():
                break
        self.assertTrue(await self.gone(await self.child()))

    @unittest.skipIf(os.name == "nt", "signals")
    async def test_cancel_stops_the_whole_tree(self):
        work = asyncio.create_task(run(PARENT + "time.sleep(600)", self.pid))
        pid = await self.child()
        self.assertTrue(alive(pid))
        work.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await work
        self.assertTrue(await self.gone(pid))
        self.assertFalse(runtime._commands)

    @unittest.skipIf(os.name == "nt", "sessions")
    async def test_a_child_with_a_session_of_its_own_is_stopped_too(self):
        own = PARENT.replace("stdout=", "start_new_session=True, stdout=")  # as the shell tool of many agents does
        self.assertNotEqual(own, PARENT)
        for how in ("cancel", "close", "exit"):
            with self.subTest(how):
                self.pid.unlink(missing_ok=True)
                # A shell without exec: its own child, two steps below the program, must not go on with the next command.
                late = self.folder / f"late-{how}"
                default = "preexec_fn=lambda: signal.signal(signal.SIGTERM, signal.SIG_DFL)"
                shell = f"subprocess.Popen(['sh', '-c', 'sleep 1; echo x > {late}'], start_new_session=True, {default})"
                command = [sys.executable, "-c", f"{own}{shell}\ntime.sleep(600)", self.pid]
                if how == "cancel":
                    work = asyncio.create_task(runtime.run_command(command))
                    pid = await self.child()
                    work.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await work
                else:
                    program = await runtime.start_command(command)
                    pid = await self.child()
                    if how == "exit":
                        runtime._kill_all_commands()  # what the end of the server does
                    await program.close()
                self.assertTrue(await self.gone(pid))
                await asyncio.sleep(1.2)
                self.assertFalse(late.exists())
                self.assertFalse(runtime._commands)

    @unittest.skipIf(os.name == "nt", "sessions")
    async def test_without_ps_the_group_is_stopped_and_the_log_says_so(self):
        with settings(PATH=str(self.folder)), self.assertLogs("a2a_runtime", "WARNING") as log:
            if os.path.exists("/proc/self/stat"):
                self.skipTest("Linux does not need ps")
            work = asyncio.create_task(run(PARENT + "time.sleep(600)", self.pid))
            pid = await self.child()
            work.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await work
        self.assertTrue(await self.gone(pid))
        self.assertIn("`ps` does not work", log.output[0])

    @unittest.skipIf(os.name == "nt", "signals")
    async def test_a_child_left_behind_does_not_hang_the_call(self):
        code = "import subprocess, sys; p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)']);"
        result = await asyncio.wait_for(run(code + "print(p.pid)"), SECONDS)
        self.assertEqual(result.code, 0)
        self.assertTrue(await self.gone(int(result.stdout)))

    @unittest.skipIf(os.name == "nt", "signals")
    async def test_a_daemon_does_not_hang_the_call(self):
        code = "import subprocess, sys; p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'],"
        result = await asyncio.wait_for(run(code + "start_new_session=True); print(p.pid)"), SECONDS)
        os.kill(int(result.stdout), 9)
        self.assertEqual(result.code, 0)


class Safety(Test):
    def test_safe_arg(self):
        self.assertEqual(runtime.safe_arg("a-b"), "a-b")
        for value in ("-x", "--upload-pack=x", "a\0b"):
            with self.assertRaises(ValueError):
                runtime.safe_arg(value)

    def test_safe_path(self):
        with tempfile.TemporaryDirectory() as folder:
            root, outside = Path(folder, "root"), Path(folder, "root-2")
            (root / "sub").mkdir(parents=True)
            outside.mkdir()
            (root / "link").symlink_to(outside)
            (root / "inside").symlink_to(root / "sub")
            (root / "loop").symlink_to(root / "loop")
            real = root.resolve()
            self.assertEqual(runtime.safe_path(root, "sub/new.txt"), real / "sub/new.txt")
            self.assertEqual(runtime.safe_path(root, "sub/../a"), real / "a")
            self.assertEqual(runtime.safe_path(root, "inside/a"), real / "sub/a")
            for folder_itself in (".", "./", "sub/..", str(real)):  # a tool that lists files asks for it
                self.assertEqual(runtime.safe_path(root, folder_itself), real)
            wrong = ["../root-2/a", "/etc/passwd", "link", "link/a", "", "..", "sub/../..", "a\0b", str(outside)]
            for name in wrong:
                with self.subTest(name), self.assertRaises(ValueError):
                    runtime.safe_path(root, name)
            try:  # what a loop gives depends on the Python version; it must stay inside
                self.assertTrue(runtime.safe_path(root, "loop/a").is_relative_to(real))
            except ValueError:
                pass


if __name__ == "__main__":
    unittest.main()
