"""Guarantees 2 (keys), 3 (version) and 4 (broken requests), and what handle() sees of a message."""

import base64
import json
import socket
import unittest

from support import CARD, SECONDS, Agent, Test, answer, logs, params, runtime, state

seen = []


async def handle(turn):
    seen.append(turn)
    if turn.text == "remember":
        turn.conversation["mark"] = True
    return runtime.done(f"{turn.caller} {'mark' in turn.conversation}")


METHODS = {
    "SendMessage": params("x"),
    "SendStreamingMessage": params("x"),
    "GetTask": {"id": "x"},
    "ListTasks": {},
    "CancelTask": {"id": "x"},
    "SubscribeToTask": {"id": "x"},
    "NoSuchMethod": {},
}


class Keys(Test):
    @classmethod
    def setUpClass(cls):
        cls.agent = Agent(handle, A2A_API_KEYS="ann:key-of-ann,bob:key-of-bob,ann:new-key-of-ann").__enter__()
        cls.addClassCleanup(cls.agent.__exit__)

    def caller(self, **headers):
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "SendMessage", "params": params("x")})
        status, _, reply = self.agent.request(body, headers={k.replace("_", "-"): v for k, v in headers.items()})
        return answer(json.loads(reply)["result"]["task"]).split()[0] if status == 200 else status

    def test_who_is_calling(self):
        self.assertEqual(self.caller(Authorization="Bearer key-of-ann"), "ann")
        self.assertEqual(self.caller(Authorization="bearer new-key-of-ann"), "ann")
        self.assertEqual(self.caller(Authorization="BEARER key-of-bob"), "bob")
        self.assertEqual(self.caller(X_Api_Key="key-of-bob"), "bob")
        self.assertEqual(self.caller(X_Api_Key="key-of-bob", Authorization="Basic abc"), "bob")
        for wrong in ("Bearer key-of-an", "Bearer key-of-annn", "Bearer", "Basic key-of-ann", "key-of-ann", "Bearer é"):
            with self.subTest(wrong):
                self.assertEqual(self.caller(Authorization=wrong), 401)

    def test_401_on_every_method(self):
        count = len(seen)
        for method, request in METHODS.items():
            body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": method, "params": request})
            for key in (None, "wrong"):
                status, headers, reply = self.agent.request(body, key=key)
                self.assertEqual((method, status, headers["www-authenticate"]), (method, 401, "Bearer"))
                self.assertIn("error", json.loads(reply))
        self.assertEqual(self.agent.request(None, method="GET", key=None)[0], 401)
        self.assertEqual(len(seen), count)

    def test_the_key_is_checked_before_the_body_arrives(self):
        with socket.create_connection(("127.0.0.1", self.agent.port), timeout=SECONDS / 2) as s:
            s.sendall(b"POST /a2a HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n")
            self.assertIn(b"401", s.recv(100))

    def test_callers_do_not_see_each_other(self):
        ann, bob = "key-of-ann", "key-of-bob"
        message = {"messageId": "same-id", "contextId": "same-context"}
        first = self.agent.send("remember", key=ann, **message)
        other = self.agent.send("something else", key=bob, **message)
        self.assertNotEqual(first["id"], other["id"])
        self.assertEqual(answer(other), "bob False")
        self.assertEqual(answer(self.agent.send("x", key="new-key-of-ann", contextId="same-context")), "ann True")
        self.assertEqual(self.agent.get(first, key=bob)["code"], -32001)
        self.assertEqual(self.agent.cancel(first, key=bob)["code"], -32001)
        self.assertEqual(self.agent.send("x", key=bob, taskId=first["id"])["code"], -32001)
        subscribe = self.agent.rpc("SubscribeToTask", {"id": first["id"]}, key=bob)
        self.assertEqual(subscribe["error"]["code"], -32001)
        listed = self.agent.rpc("ListTasks", {}, key=bob)["result"]["tasks"]
        self.assertNotIn(first["id"], [task["id"] for task in listed])
        self.assertEqual(self.agent.get(first, key=ann)["id"], first["id"])


class Requests(Test):
    @classmethod
    def setUpClass(cls):
        cls.agent = Agent(handle, A2A_MAX_BODY_BYTES=20_000).__enter__()
        cls.addClassCleanup(cls.agent.__exit__)
        # An agent that takes images and data, one of them only in one skill.
        skill = {**CARD["skills"][0], "inputModes": ["Application/JSON; charset=utf-8"]}
        card = {**CARD, "defaultInputModes": ["text/plain", "image/*"], "skills": [skill]}
        cls.open = Agent(handle, card=card).__enter__()
        cls.addClassCleanup(cls.open.__exit__)

    def code(self, body, status=200, **options):
        """The code of a clean JSON-RPC error."""
        with logs() as records:
            got, headers, reply = self.agent.request(body, **options)
        self.assertEqual((got, headers["content-type"]), (status, "application/json"), reply)
        for bad in ("Traceback", "site-packages", ".py", "Failed to parse", "line 1", "Expecting", "parseError"):
            self.assertNotIn(bad, reply)
        self.assertEqual(len(records), 1, records)
        self.assertNotIn("\n", records[0])
        return json.loads(reply)["error"]["code"]

    def test_version(self):
        for method, request in METHODS.items():
            body = json.dumps({"jsonrpc": "2.0", "id": "id-1", "method": method, "params": request})
            for version in (None, "", "0.3", "1.1", "1", "1.0.0", "99.0", "x"):
                status, _, reply = self.agent.request(body, headers={"A2A-Version": version})
                reply = json.loads(reply)
                self.assertEqual((status, reply["error"]["code"], reply["id"]), (200, -32009, "id-1"), version)
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ListTasks"})
        _, _, reply = self.agent.request(body, headers={"A2A-Version": None}, path="/a2a?A2A-Version=1.0")
        self.assertIn("result", json.loads(reply))

    def test_a_card_that_takes_files_allows_larger_requests(self):
        photo = {"raw": base64.b64encode(bytes(3_000_000)).decode(), "mediaType": "image/jpeg"}
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "SendMessage", "params": params("x", parts=[{"text": "x"}, photo])})
        for modes, env, code in (
            (["text/plain", "image/*"], {}, None),
            (["text/plain", "image/*"], {"A2A_MAX_BODY_BYTES": "2000"}, -32600),
            (["text/plain", "application/json"], {}, -32600),
        ):
            with self.subTest(modes), Agent(handle, card={**CARD, "defaultInputModes": modes}, **env) as agent:
                _, _, reply = agent.request(body)
                self.assertEqual(json.loads(reply).get("error", {}).get("code"), code)

    def test_the_owner_may_accept_callers_without_a_version(self):
        with Agent(handle, A2A_ALLOW_NO_VERSION="1") as agent:
            for version, method, code in ((None, "ListTasks", None), ("", "ListTasks", None), ("0.3", "ListTasks", -32009), (None, "message/send", -32601)):
                body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method})
                _, _, reply = agent.request(body, headers={"A2A-Version": version})
                self.assertEqual(json.loads(reply).get("error", {}).get("code"), code, (version, method))

    def test_broken_requests(self):
        def rpc(method="SendMessage", **fields):
            return json.dumps({"jsonrpc": "2.0", "id": 7, "method": method, **fields})

        for body in ("", "{broken", b"\xff\xfe\x00", '{"id": NaN}', "[" * 9000):
            with self.subTest(body[:20]):
                self.assertEqual(self.code(body), -32700)
        ids = (rpc(id=1.5), rpc(id=True), rpc(id="\ud800"))
        for body in ("[]", "5", "null", "{}", *ids, rpc(jsonrpc="1.0"), rpc(method=5)):
            with self.subTest(body):
                self.assertEqual(self.code(body), -32600)
        self.assertEqual(self.code(rpc("message/send", params={})), -32601)
        message = params("x")["message"]
        for wrong in (
            {},
            {"message": 5},
            {"message": {}},
            [],
            "x",
            {"message": {**message, "messageId": ""}},
            {"message": {**message, "messageId": "x" * 300}},
            {"message": {**message, "role": "ROLE_AGENT"}},
            {"message": {**message, "parts": []}},
            {"message": {**message, "parts": [{}]}},
            {"message": {**message, "parts": [{"text": " \n"}]}},
            {"message": {**message, "parts": [{"raw": ""}]}},
            {"message": {**message, "parts": [{"text": "\ud800"}]}},
        ):
            with self.subTest(wrong):
                self.assertEqual(self.code(rpc(params=wrong)), -32602)
        self.assertEqual(self.code(rpc(params=5).replace("5", '{"message":{"parts":[{"data":1e999}]}}')), -32602)
        self.assertEqual(self.code(rpc("GetTask", params={})), -32602)
        self.assertEqual(self.code(rpc("GetTask", params={"id": "none"})), -32001)
        self.assertEqual(self.code(None, method="GET", status=405), -32600)

    def test_nested_data(self):
        """What the SDK cannot copy is refused; what is accepted does not break a list of tasks."""
        value, codes = 1, set()
        for depth in range(1, 60):
            value = {"a": value}
            for message in ({"parts": [{"data": value}]}, {"metadata": value}):
                reply = self.open.send("x", **message)
                codes.add(state(reply) if "id" in reply else reply["code"])
                self.assertIn("result", self.open.rpc("ListTasks", {"pageSize": 1}), depth)
        self.assertEqual(codes, {"COMPLETED", -32602})

    def test_the_host_name_of_a_web_page_does_not_reach_a_local_agent(self):
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "SendMessage", "params": params("x")})
        self.assertEqual(self.code(body, headers={"Host": "attacker.example:9000"}, status=403), -32600)
        for host in ("localhost:9000", "LOCALHOST", "[::1]:9000", "[::1]", "127.0.0.1"):
            self.assertEqual(self.agent.request(body, headers={"Host": host})[0], 200, host)
        with Agent(handle, A2A_API_KEY="key-one") as agent:  # a page does not know the key
            self.assertEqual(agent.request(body, headers={"Host": "agent.example.com"})[0], 200)
        with Agent(handle, host="127.0.0.1", A2A_PUBLIC_URL="http://host.docker.internal:9000") as agent:
            self.assertEqual(agent.request(body, headers={"Host": "host.docker.internal:9000"})[0], 200)
            self.assertEqual(agent.request(body, headers={"Host": "attacker.example"})[0], 403)

    def test_a_web_page_cannot_call_a_local_agent(self):
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "SendMessage", "params": params("x")})
        for kind in ("text/plain", None, "application/x-www-form-urlencoded"):
            headers = {"Content-Type": kind, "A2A-Version": None}
            self.assertEqual(self.code(body, headers=headers, path="/a2a?A2A-Version=1.0"), -32005)
        json_type = {"Content-Type": "application/json; charset=utf-8"}
        self.assertIn("result", self.agent.request(body, headers=json_type)[2])

    def test_too_large(self):
        self.assertEqual(self.code("x" * 20_001, status=413), -32600)
        self.assertEqual(self.code("x" * 8_000_000, status=413), -32600)  # the answer survives the rest of the body

        def chunks():  # no Content-Length
            for _ in range(100):
                yield b"x" * 1000

        self.assertEqual(self.code(chunks(), status=413), -32600)
        self.assertEqual(state(self.agent.send("still works")), "COMPLETED")

    def test_a_body_that_never_ends_is_given_up(self):
        old, runtime.BODY_SECONDS = runtime.BODY_SECONDS, 0.3
        self.addCleanup(setattr, runtime, "BODY_SECONDS", old)
        with socket.create_connection(("127.0.0.1", self.agent.port), timeout=SECONDS) as s:
            s.sendall(b"POST /a2a HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{")
            self.assertIn(b"408", s.recv(100))

    def test_parts_that_the_card_does_not_declare_are_refused(self):
        image = {"raw": "AAEC", "mediaType": "image/png", "filename": "a.png"}
        link = {"url": "https://example.com/a.png", "mediaType": "image/png"}
        count, tasks = len(seen), self.agent.rpc("ListTasks", {})["result"]
        for part in (image, link, {"data": {"a": 1}}, {"raw": "AAEC"}, {"raw": "YQ==", "mediaType": "text/plain"}):
            for method in ("SendMessage", "SendStreamingMessage"):
                for parts in ([part], [{"text": "describe it"}, part]):
                    with self.subTest(method, parts=parts):
                        error = self.agent.rpc(method, params("", parts=parts))["error"]
                        self.assertEqual(error["code"], -32005)
                        self.assertIn("takes text only", error["message"])
        self.assertEqual(self.agent.rpc("ListTasks", {})["result"], tasks)  # refused before there was a task
        for part in (
            image,
            {**image, "mediaType": "IMAGE/PNG; x=1"},
            link,
            {"data": [1]},
            {"data": 1, "mediaType": "application/json"},
        ):
            self.assertEqual(state(self.open.send("", parts=[part])), "COMPLETED", part)
        for part in ({"raw": "AAEC"}, {"url": "https://example.com/a.pdf", "mediaType": "application/pdf"}):
            error = self.open.send("", parts=[{"text": "read it"}, part])
            self.assertEqual(error["code"], -32005)
            self.assertIn("application/json, image/*", error["message"])
        self.assertEqual(len(seen), count + 5)

    def test_what_the_handler_sees(self):
        self.open.send("", contextId="ctx-1", metadata={"agentoverse.non_interactive": True, "n": 3}, parts=[
            {"text": "one"},
            {"raw": base64.b64encode(b"\x00abc").decode(), "filename": "../a.bin", "mediaType": "image/png"},
            {"url": "http://127.0.0.1:1/never-fetched", "filename": "b.png", "mediaType": "image/png"},
            {"data": {"list": [1, 2.5, None]}},
            {"text": "two"},
        ])  # fmt: skip
        turn = seen[-1]
        self.assertEqual(turn.text, "one\nb.png: http://127.0.0.1:1/never-fetched\ntwo")
        file, data = turn.parts
        self.assertEqual(file, runtime.File("../a.bin", b"\x00abc", "image/png"))
        self.assertEqual(repr(data.value), "{'list': [1, 2.5, None]}")
        self.assertEqual((turn.caller, turn.context_id, turn.interactive), ("anonymous", "ctx-1", False))
        self.assertEqual((turn.metadata["n"], turn.pending), (3, None))
        self.agent.send("x")
        self.assertIs(seen[-1].interactive, True)
        self.agent.rpc("SendMessage", params("x", request_metadata={"agentoverse.non_interactive": True}))
        self.assertIs(seen[-1].interactive, False)


if __name__ == "__main__":
    unittest.main()
