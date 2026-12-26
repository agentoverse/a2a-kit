// Starts the finished examples on 127.0.0.1 and runs the tester on them: with two callers and without a key,
// each with both profiles. Exit code 0 when every run ended with 0.
//
//   node examples/tests/check.mjs [python] [typescript] [bridge]
//
// Build the examples first (their READMEs say how). A2A_TEST_PORT_BASE=26400 takes the ports from there on.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { freePort, waitFor, writeKeys } from "../../skills/add-a2a/scripts/local.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const python = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
export const EXAMPLES = {
  python: (dir) => [join(dir, python), "a2a_agent.py"],
  typescript: () => [process.execPath, "--import", "tsx", "src/a2aAgent.ts"],
  bridge: (dir) => [join(dir, python), "a2a_agent.py"],
};

let nextPort = Number(process.env.A2A_TEST_PORT_BASE) || 0;

/** Starts one example. Returns its address, the folder with the test keys, and stop(). */
export async function start(name, withKeys) {
  const cwd = join(root, "examples", name, "after");
  const work = mkdtempSync(join(tmpdir(), "a2a-kit-example-"));
  const [caller, other] = withKeys ? writeKeys(work).slice(1) : [];
  const port = nextPort ? nextPort++ : await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(A2A_|HOST$|PORT$)/.test(key)));
  if (withKeys) env.A2A_API_KEYS_FILE = join(work, "keys.txt");
  env.NOTES_DIR = join(work, "notes");
  const [program, ...args] = EXAMPLES[name](cwd);
  let log = "";
  const child = spawn(program, [...args, "--host", "127.0.0.1", "--port", String(port)], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const ended = new Promise((resolve) => { child.once("exit", resolve); child.once("error", (error) => { log += error.message; resolve(); }); });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => { log += text; });
  const stop = async () => { child.kill(); await ended; rmSync(work, { recursive: true, force: true }); };
  const url = `http://127.0.0.1:${port}`;
  try {
    await Promise.race([waitFor(`${url}/.well-known/agent-card.json`), ended.then(() => { throw new Error("it ended at once"); })]);
  } catch (error) {
    await stop();
    throw new Error(`${name} did not start: ${error.message}\n${log}`);
  }
  return { url, work, caller, other, cwd, stop, log: () => log };
}

function run(args) {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => { out += text; });
    child.once("close", (code) => resolve({ code, out }));
  });
}

async function check(name, withKeys, profile) {
  const title = `${name}, ${withKeys ? "two callers" : "no key"}, ${profile}`;
  const agent = await start(name, withKeys);
  try {
    const report = join(agent.work, "report.json");
    const keys = withKeys ? ["--header-file", `Authorization=${agent.caller}`, "--other-header-file", `Authorization=${agent.other}`] : [];
    const { code, out } = await run([join(root, "skills/add-a2a/scripts/verify.mjs"), "--url", agent.url, "--profile", profile,
      "--scenarios", join(agent.cwd, "scenarios.json"), "--allow-side-effects", "--report", report, ...keys]);
    if (code !== 0) { console.log(`FAILED ${title}: exit code ${code}\n${out}\n${agent.log()}`); return false; }
    const { summary, warnings } = JSON.parse(readFileSync(report, "utf8"));
    console.log(`ok ${title}: ${JSON.stringify(summary)}${warnings.map((w) => `\n   warning: ${typeof w === "string" ? w : JSON.stringify(w)}`).join("")}`);
    return true;
  } finally {
    await agent.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(EXAMPLES);
  const unknown = names.filter((name) => !Object.hasOwn(EXAMPLES, name));
  if (unknown.length) { console.error(`Unknown example: ${unknown.join(", ")}`); process.exit(3); }
  const runs = names.flatMap((name) => [true, false].flatMap((keys) => ["a2a-1.0", "agentoverse-1"].map((profile) =>
    check(name, keys, profile).catch((error) => { console.log(`FAILED ${name}: ${error.message}`); return false; }))));
  process.exitCode = (await Promise.all(runs)).every(Boolean) ? 0 : 1;
}
