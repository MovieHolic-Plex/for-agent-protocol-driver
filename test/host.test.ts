import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { launchEnv } from "../src/launch.ts";
import { connect } from "../src/sdk.ts";
import type { Spec } from "../src/specs.ts";
import { stateDir } from "../src/state.ts";

let root: string;
const forAgentProtocol = connect();
const make = async (params: Record<string, unknown>) => {
  const made = await forAgentProtocol.thread_create(params);
  if (made.kind !== "ok") throw new Error(JSON.stringify(made));
  return made.thread.thread as string;
};
/** Resolves at the first event of the thread that matches, so a test acts only once the agent is really in its turn. */
async function until(thread: string, match: (e: Record<string, unknown>) => boolean) {
  for await (const e of forAgentProtocol.events({ thread, replay: true })) if (match(e)) return e;
  throw new Error("stream ended");
}

/** A Unix socket in a folder of the test's own that a fixture signals on (test/fixtures/signal.ts), one line per signal.
 * `next` resolves at the first line equal to `text`, whether it came before or after the call. */
function signals() {
  const path = join(mkdtempSync(join(root, "signal-")), "s.sock");
  const lines: string[] = [];
  const waiting: { text: string; resolve: () => void }[] = [];
  const pending = new WeakMap<object, string>();
  const server = Bun.listen({ unix: path, socket: { data(socket, data) {
    const parts = ((pending.get(socket) ?? "") + data.toString()).split("\n");
    pending.set(socket, parts.pop() ?? "");
    for (const line of parts) { lines.push(line); for (const w of waiting) if (w.text === line) w.resolve(); }
  } } });
  return {
    path, lines,
    next: (text: string) => lines.includes(text) ? Promise.resolve() : new Promise<void>(resolve => waiting.push({ text, resolve })),
    stop: () => server.stop(true),
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "for-agent-protocol-driver-test-"));
  process.env.FOR_AGENT_PROTOCOL_DRIVER_STATE = join(root, "state");
  process.env.FOR_AGENT_PROTOCOL_DRIVER_DRIVERS = join(import.meta.dir, "fixtures", "drivers");
  process.env.FOR_AGENT_PROTOCOL_DRIVER_WORKSPACE = root;
  writeFileSync(join(root, "note.txt"), "inside");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("harnesses lists the ACP and For Agent Protocol specs and rejects a wire this host does not serve", async () => {
  const list = await forAgentProtocol.harnesses();
  const fake = list.harnesses.find((h: any) => h.id === "fake");
  expect(fake.available).toBe(true);
  expect(fake.surfaces[0].id).toBe("acp-v1");
  expect(fake.surfaces[0].acp.agent.name).toBe("fake-acp");
  expect(fake.capabilities.presets).toEqual(["full-access", "read-only"]);
  expect(fake.capabilities.resume).toBe(true);
  expect(list.harnesses.find((h: { id: string; capabilities: { reasoning: string[] } }) => h.id === "agy")?.capabilities.reasoning).toEqual(["low", "medium", "high", "xhigh"]);
  expect(list.rejected.map((r: any) => r.reason)).toContain('For Agent Protocol spec: wire: must be for-agent-protocol or acp (this host does not serve "terminal")');
});

test("an ACP turn folds updates into the answer and usage, and a second runner resumes the session", async () => {
  const thread = await make({ harness: "fake", prompt: "one" });
  const first = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(first.turn.status).toBe("success");
  expect(first.turn.response).toBe("session:s-1 said:one");
  expect(first.turn.usage.total_tokens).toBe(10);
  expect(first.thread.session_id).toBe("s-1");
  await forAgentProtocol.thread_send({ thread, message: "two" });
  const second = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  // The next runner loaded s-1 (its replayed update is not this turn's) instead of opening s-2.
  expect(second.turn.response).toBe("session:s-1 said:two");
  expect((await forAgentProtocol.thread_close({ thread })).reason).toBe("closed");
});

test("the preset answers a permission request with allow_once, never allow_always, and records the pair", async () => {
  const thread = await make({ harness: "fake", prompt: "tool" });
  const read = await forAgentProtocol.thread_read({ thread, wait_ms: 20000, view: "full" });
  expect(read.turn.response).toBe("picked:once");
  const resolved = await until(thread, e => e.kind === "request_resolved");
  expect(resolved).toMatchObject({ outcome: "auto", answer: { option_id: "once" }, by: { actor: "preset" } });
  expect(read.items.filter((i: any) => i.role === "tool").map((i: any) => i.content)).toEqual(['{"command":"ls"}', "ran"]);
});

test("read-only declines the command and sets the mapped session mode", async () => {
  const thread = await make({ harness: "fake", prompt: "tool", permission_preset: "read-only" });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("picked:no");
  expect((await forAgentProtocol.thread_read({ thread })).turn.failures.count).toBe(1);
  await forAgentProtocol.thread_send({ thread, message: "mode" });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("mode:plan");
  expect((await forAgentProtocol.thread_create({ harness: "fake", permission_preset: "auto" })).error.code).toBe("unsupported");
});

test("a preset mode the agent does not offer ends the turn error with mode_not_found, naming the modes it offers", async () => {
  const thread = await make({ harness: "nomode", prompt: "one" });
  const turn = (await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn;
  expect(turn.status).toBe("error");
  expect(turn.error_kind).toBe("mode_not_found");
  expect(turn.error).toContain("It offers: default, plan.");
});

test("reasoning reaches the agent's thought_level option, and a level the spec does not list is refused", async () => {
  const thread = await make({ harness: "fake", prompt: "thought", reasoning: "low" });
  const read = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(read.turn.status).toBe("success");
  expect(read.turn.response).toBe("thought:low");
  expect((await forAgentProtocol.thread_create({ harness: "fake", reasoning: "max" })).error).toMatchObject({
    code: "unsupported",
    details: { reason: "reasoning_unsupported", supported: ["low", "high"] },
  });
});

test("skills are named at the start of the first turn only, shown on the thread, and a bad path is refused", async () => {
  const skillFile = join(root, "SKILL.md");
  const skillDir = join(root, "skill-dir");
  writeFileSync(skillFile, "# Demo skill");
  mkdirSync(skillDir);
  writeFileSync(join(skillDir, "SKILL.md"), "# Dir skill");
  const skills = [skillFile, skillDir];
  const thread = await make({ harness: "fake", prompt: "hello", skills });
  const read = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(read.turn.status).toBe("success");
  expect(read.turn.response).toContain(skillFile);
  expect(read.turn.response).toContain(skillDir);
  expect(read.turn.response).toMatch(/said:Before you start, read these skill files[\s\S]*\n\nhello$/);
  expect(read.thread.skills).toEqual(skills);
  expect(read.thread.handed_skills).toBe(2);
  const listed = (await forAgentProtocol.thread_list({})).threads.find((t: { thread: string }) => t.thread === thread);
  expect(listed?.skills).toEqual(skills);
  expect(listed?.handed_skills).toBe(2);
  await forAgentProtocol.thread_send({ thread, message: "again" });
  const next = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(next.turn.response).toEndWith("said:again");
  expect(next.turn.response).not.toContain("skill files");
  expect((await forAgentProtocol.thread_create({ harness: "fake", skills: ["rel/SKILL.md"] })).error).toMatchObject({
    code: "invalid_arguments",
    details: { path: "rel/SKILL.md", reason: "not_absolute" },
  });
  const missing = join(root, "missing");
  expect((await forAgentProtocol.thread_create({ harness: "fake", skills: [missing] })).error).toMatchObject({
    code: "invalid_arguments",
    details: { path: missing, reason: "not_found" },
  });
  const noSkillDir = join(root, "no-skill-dir");
  mkdirSync(noSkillDir);
  writeFileSync(join(noSkillDir, "README.md"), "# Not a skill");
  expect((await forAgentProtocol.thread_create({ harness: "fake", skills: [noSkillDir] })).error).toMatchObject({
    code: "invalid_arguments",
    details: { path: noSkillDir, reason: "no_skill_md" },
  });
  const dirNamedSkill = join(root, "dir-named-skill");
  mkdirSync(join(dirNamedSkill, "SKILL.md"), { recursive: true });
  expect((await forAgentProtocol.thread_create({ harness: "fake", skills: [dirNamedSkill] })).error).toMatchObject({
    code: "invalid_arguments",
    details: { path: dirNamedSkill, reason: "no_skill_md" },
  });
  const notSkillFile = join(root, "README-skill.md");
  writeFileSync(notSkillFile, "# x");
  expect((await forAgentProtocol.thread_create({ harness: "fake", skills: [notSkillFile] })).error).toMatchObject({
    code: "invalid_arguments",
    details: { path: notSkillFile, reason: "not_skill_md" },
  });
  if (process.getuid?.() !== 0) {
    const lockedDir = join(root, "locked-skill");
    const locked = join(lockedDir, "SKILL.md");
    mkdirSync(lockedDir);
    writeFileSync(locked, "# Locked");
    chmodSync(locked, 0o000);
    expect((await forAgentProtocol.thread_create({ harness: "fake", skills: [locked] })).error).toMatchObject({
      code: "invalid_arguments",
      details: { path: locked, reason: "not_readable" },
    });
  }
  expect((await forAgentProtocol.thread_create({ harness: "fake", skills: "x" })).error.code).toBe("invalid_arguments");
});

test("skills reach a thread created without a prompt, and the agent may read a handed skill outside the thread's folder", async () => {
  const cwd = join(root, "work-skills");
  mkdirSync(cwd);
  const outsideDir = join(root, "outside-skill");
  mkdirSync(outsideDir);
  const outsideSkill = join(outsideDir, "SKILL.md");
  writeFileSync(outsideSkill, "# Outside skill");
  const thread = await make({ harness: "fake", cwd, skills: [outsideSkill] });
  await forAgentProtocol.thread_send({ thread, message: "hello" });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toMatch(/said:Before you start, read these skill files[\s\S]*\n\nhello$/);
  await forAgentProtocol.thread_send({ thread, message: `read ${outsideSkill}` });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("content:# Outside skill");
  await forAgentProtocol.thread_send({ thread, message: `read ${join(root, "note.txt")}` });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toStartWith("error:");
});

test("the skill instruction is sent once, even when the turn that carried it failed", async () => {
  const skillFile = join(root, "SKILL.md");
  writeFileSync(skillFile, "# Demo skill");
  const thread = await make({ harness: "fake", prompt: "refuse", skills: [skillFile] });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.status).toBe("error");
  await forAgentProtocol.thread_send({ thread, message: "again" });
  const next = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(next.turn.response).toEndWith("said:again");
  expect(next.turn.response).not.toContain("skill files");
});

test("a turn the agent never answered does not use up the skill instruction", async () => {
  const skillFile = join(root, "SKILL.md");
  writeFileSync(skillFile, "# Demo skill");
  const thread = await make({ harness: "fake", prompt: "die", skills: [skillFile] });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.status).toBe("error");
  await forAgentProtocol.thread_send({ thread, message: "again" });
  const next = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(next.turn.status).toBe("success");
  expect(next.turn.response).toMatch(/said:Before you start, read these skill files[\s\S]*\n\nagain$/);
});

test("an update that is not part of an answer does not use up the skill instruction", async () => {
  const skillFile = join(root, "SKILL.md");
  writeFileSync(skillFile, "# Demo skill");
  const thread = await make({ harness: "fake", prompt: "meta-die", skills: [skillFile] });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.status).toBe("error");
  await forAgentProtocol.thread_send({ thread, message: "again" });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toMatch(/said:Before you start, read these skill files[\s\S]*\n\nagain$/);
});

test("a turn the agent began answering uses up the skill instruction, even if the agent then exits", async () => {
  const skillFile = join(root, "SKILL.md");
  writeFileSync(skillFile, "# Demo skill");
  for (const prompt of ["stream-die", "plan-die"]) {
    const thread = await make({ harness: "fake", prompt, skills: [skillFile] });
    expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.status).toBe("error");
    await forAgentProtocol.thread_send({ thread, message: "again" });
    const next = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
    expect(next.turn.response).toEndWith("said:again");
    expect(next.turn.response).not.toContain("skill files");
  }
});

test("with requests: wait a caller answers the request through request_answer", async () => {
  const thread = await make({ harness: "fake", prompt: "tool", requests: "wait" });
  const request = await until(thread, e => e.kind === "request");
  const runners = Bun.spawn(["pgrep", "-f", `cli.ts runner ${thread}`], { stdout: "pipe" });
  expect((await new Response(runners.stdout).text()).trim().split("\n")).toHaveLength(1);
  expect((await forAgentProtocol.thread_read({ thread })).requests[0].request_id).toBe(request.request_id);
  const answered = await forAgentProtocol.request_answer({ thread, request_id: request.request_id, option_id: "no" });
  expect(answered.outcome).toBe("answered");
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("picked:no");
  expect((await forAgentProtocol.request_answer({ thread, request_id: request.request_id, option_id: "once" })).error.code).toBe("already_answered");
});

test("file reads stay inside the thread's folder", async () => {
  const thread = await make({ harness: "fake", prompt: `read ${join(root, "note.txt")}` });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("content:inside");
  await forAgentProtocol.thread_send({ thread, message: "read /etc/hostname" });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("error:-32602");
  await forAgentProtocol.thread_send({ thread, message: `read ${join(root, "missing.txt")}` });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("error:-32002");
});

test("an ACP stop reason other than end_turn ends the turn error with harness_status", async () => {
  const thread = await make({ harness: "fake", prompt: "refuse" });
  const read = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(read.turn.status).toBe("error");
  expect(read.turn.harness_status).toBe("refusal");
});

test("thread_interrupt sends session/cancel and the turn ends interrupted", async () => {
  const thread = await make({ harness: "fake", prompt: "block" });
  await until(thread, e => e.kind === "tool");
  expect((await forAgentProtocol.thread_interrupt({ thread })).interrupted).toBe(true);
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.status).toBe("interrupted");
  expect((await forAgentProtocol.thread_interrupt({ thread })).interrupted).toBe(false);
});

test("a For Agent Protocol thread queues a follow-up behind the running turn, steers it, and close refuses while it runs", async () => {
  const thread = await make({ harness: "block", prompt: "go", name: "blocker" });
  await until(thread, e => e.kind === "tool");
  const queued = await forAgentProtocol.thread_send({ thread: "blocker", message: "later", delivery: "follow_up" });
  expect(queued).toMatchObject({ delivery: "follow_up", turn_id: "t0002" });
  expect((await forAgentProtocol.thread_send({ thread, message: "a" })).delivery).toBe("steer");
  expect((await forAgentProtocol.thread_close({ thread })).reason).toBe("turn_running");
  expect((await forAgentProtocol.thread_send({ thread, message: "finish", delivery: "steer", expected_turn_id: "t0001" })).delivery).toBe("steer");
  await until(thread, e => e.kind === "turn_ended" && e.turn_id === "t0001");
  const closed = await forAgentProtocol.thread_close({ thread, force: true });
  expect(closed.closed).toBe(true);
  const read = await forAgentProtocol.thread_read({ thread });
  expect(read.thread.status).toBe("archived");
  expect((await forAgentProtocol.thread_send({ thread, message: "x" })).error.code).toBe("closed");
  expect((await forAgentProtocol.thread_close({ thread })).reason).toBe("already_closed");
});

test("a steer whose turn ends before it is answered is uncertain and is not queued again", async () => {
  const thread = await make({ harness: "block", prompt: "go" });
  await until(thread, e => e.kind === "tool");
  const sent = await forAgentProtocol.thread_send({ thread, message: "late" });
  expect(sent).toMatchObject({ delivery: "uncertain", turn_id: "t0001" });
  const read = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(read.thread.turns).toBe(1);
  expect(read.turn.response).toBe("ended first");
});

test("a steer not settled within the host's 10 s wait answers pending, and the runner's receipt says where it went", async () => {
  const thread = await make({ harness: "block", prompt: "go" });
  await until(thread, e => e.kind === "tool");
  const pending = await forAgentProtocol.thread_send({ thread, message: "hold" });
  expect(pending).toMatchObject({ delivery: "steer", status: "pending" });
  expect((await forAgentProtocol.thread_send({ thread, message: "finish" })).delivery).toBe("steer");
  const read = await forAgentProtocol.thread_read({ thread, wait_ms: 20000 });
  expect(read.turn.response).toBe("done after hold");
  expect(read.thread.turns).toBe(1);
  expect(await Bun.file(pending.receipt_path).json()).toMatchObject({ delivery: "steer", turn_id: "t0001" });
}, 30000);

test("a steer refused after the thread closed fails instead of queuing a turn", async () => {
  const thread = await make({ harness: "block", prompt: "go" });
  await until(thread, e => e.kind === "tool");
  const pending = await forAgentProtocol.thread_send({ thread, message: "holdno" });
  expect(pending.status).toBe("pending");
  const closed = await forAgentProtocol.thread_close({ thread, force: true });
  expect(closed).toMatchObject({ closed: true, canceled_turns: [] });
  expect((await forAgentProtocol.thread_read({ thread })).thread.turns).toBe(1);
  expect(await Bun.file(pending.receipt_path).json()).toMatchObject({ delivery: "steer", status: "failed" });
}, 30000);

test("a steer that fails within the host's wait answers the failed shape, not a turn receipt", async () => {
  const signal = signals();
  process.env.BLOCK_SIGNAL = signal.path;
  try {
    const thread = await make({ harness: "block", prompt: "go" });
    await until(thread, e => e.kind === "tool");
    const held = signal.next("held");
    const sending = forAgentProtocol.thread_send({ thread, message: "holdno" });
    await held;
    expect((await forAgentProtocol.thread_close({ thread, force: true })).closed).toBe(true);
    const sent = await sending;
    expect(sent).toMatchObject({ delivery: "steer", status: "failed" });
    expect(sent.turn_id).toBeUndefined();
    expect(await Bun.file(sent.receipt_path).json()).toMatchObject({ status: "failed" });
  } finally { delete process.env.BLOCK_SIGNAL; signal.stop(); }
});

test("a spec's env expands a leading ~ and ${NAME} from the host's environment, and leaves an unset name as written", () => {
  process.env.FAPD_TEST_ROOT = "/srv/agents";
  const env = launchEnv({ env: { HOME: "~/.accounts/a", AT: "${FAPD_TEST_ROOT}/b", KEEP: "x~/${FAPD_TEST_UNSET}" } } as unknown as Spec, {});
  delete process.env.FAPD_TEST_ROOT;
  expect(env.HOME).toBe(join(homedir(), ".accounts/a"));
  expect(env.AT).toBe("/srv/agents/b");
  expect(env.KEEP).toBe("x~/${FAPD_TEST_UNSET}");
});

test("the state folder resolves to an absolute path, so a receipt path means one file to every process", () => {
  const before = process.env.FOR_AGENT_PROTOCOL_DRIVER_STATE!;
  process.env.FOR_AGENT_PROTOCOL_DRIVER_STATE = "relative-state";
  expect(stateDir()).toBe(join(process.cwd(), "relative-state"));
  process.env.FOR_AGENT_PROTOCOL_DRIVER_STATE = before;
});

test("the CLI answers a bare call while stdin stays open, and reads stdin only for -", async () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");
  const bare = Bun.spawn(["bun", cli, "call", "thread_list"], { stdin: "pipe", stdout: "pipe", env: process.env });
  const exited = await Promise.race([bare.exited, Bun.sleep(15000).then(() => "hung" as const)]);
  if (exited === "hung") bare.kill();
  expect(exited).toBe(0);
  expect(JSON.parse(await new Response(bare.stdout).text())).toMatchObject({ kind: "ok", scope: "workspace" });
  const piped = Bun.spawn(["bun", cli, "call", "thread_list", "-"], { stdin: "pipe", stdout: "pipe", env: process.env });
  piped.stdin.write('{"all_scope":true}');
  await piped.stdin.end();
  expect(await piped.exited).toBe(0);
  expect(JSON.parse(await new Response(piped.stdout).text()).scope).toBe("all");
}, 20000);

test("watch_command prints the turn and exits at idle", async () => {
  const made = await forAgentProtocol.thread_create({ harness: "fake", prompt: "w" });
  const watch = Bun.spawn(["sh", "-c", made.prompt.watch_command], { stdout: "pipe", env: process.env });
  const lines = (await new Response(watch.stdout).text()).trim().split("\n");
  expect(await watch.exited).toBe(0);
  expect(lines[0]).toStartWith("turn_started t0001");
  expect(lines).toContain(`turn_ended t0001 success session:s-1 said:w`);
  expect(lines.at(-1)).toBe("idle");
});

test("an interrupt while a resumed session loads withdraws the load and ends the turn interrupted", async () => {
  const signal = signals();
  process.env.FAKE_SLOW_LOAD = signal.path;
  try {
    const thread = await make({ harness: "fake", prompt: "one" });
    for await (const e of forAgentProtocol.events({ thread, replay: true, until_idle: true })) if (e.kind === "idle") break;
    const loading = signal.next("loading");
    await forAgentProtocol.thread_send({ thread, message: "two" });
    await loading;
    const cancelled = signal.next("cancelled");
    expect((await forAgentProtocol.thread_interrupt({ thread })).interrupted).toBe(true);
    expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn).toMatchObject({ turn_id: "t0002", status: "interrupted" });
    for await (const e of forAgentProtocol.events({ thread, until_idle: true })) if (e.kind === "idle") break;
    await cancelled;
    // The withdrawn load was not followed by a fresh session.
    expect(signal.lines).toEqual(["loading", "cancelled"]);
  } finally { delete process.env.FAKE_SLOW_LOAD; signal.stop(); }
});

test("a request the agent withdraws resolves cancelled and the agent gets -32800", async () => {
  const thread = await make({ harness: "fake", prompt: "withdraw", requests: "wait" });
  expect((await forAgentProtocol.thread_read({ thread, wait_ms: 20000 })).turn.response).toBe("withdrawn:-32800");
  const resolved = await until(thread, e => e.kind === "request_resolved");
  expect(resolved).toMatchObject({ outcome: "cancelled", by: { actor: "agent" } });
  expect((await forAgentProtocol.request_answer({ thread, request_id: resolved.request_id, option_id: "once" })).error.code).toBe("already_answered");
});

test("a receipt's address works as the next call's thread", async () => {
  const made = await forAgentProtocol.thread_create({ harness: "fake", prompt: "addr" });
  const read = await forAgentProtocol.thread_read({ thread: made.prompt.address, wait_ms: 20000 });
  expect(read.turn.response).toBe("session:s-1 said:addr");
  expect((await forAgentProtocol.thread_read({ thread: "elsewhere/x" })).error.details.reason).toBe("no_link");
});

test("an ACP v2 surface is listed but unusable, and a bridge is available only with its agent binary", async () => {
  const list = await forAgentProtocol.harnesses();
  const two = list.harnesses.find((h: any) => h.id === "twover");
  expect(two.surfaces.map((s: any) => [s.id, s.available])).toEqual([["acp-v2", false], ["acp-v1", true]]);
  expect((await forAgentProtocol.thread_create({ harness: "twover", surface: "acp-v2" })).error.details.reason).toBe("acp_v2_unsupported");
  const only = list.harnesses.find((h: any) => h.id === "onlytwo");
  expect(only.surfaces.map((s: any) => s.id)).toEqual(["acp-v2"]);
  const refused = await forAgentProtocol.thread_create({ harness: "onlytwo" });
  expect(refused.error).toMatchObject({ code: "unsupported", details: { reason: "acp_v2_unsupported" } });
  expect(refused.error.next_action).toContain("acp-v1");
  expect(list.harnesses.find((h: any) => h.id === "nobridge").available).toBe(false);
  const bridge = list.harnesses.find((h: any) => h.id === "bridge");
  expect(bridge).toMatchObject({ available: false, binary: null, capabilities: { presets: ["full-access"] } });
  expect((await forAgentProtocol.thread_create({ harness: "bridge", prompt: "x" })).error.code).toBe("harness_unavailable");
});

test("a probe that fails on OpenCode's database error points to a fresh data folder, other failures still to installing", async () => {
  const list = await forAgentProtocol.harnesses();
  const bad = list.harnesses.find((h: any) => h.id === "baddb");
  expect(bad.available).toBe(false);
  expect(bad.surfaces[0]).toMatchObject({ reason: "probe_failed" });
  expect(bad.surfaces[0].probe_error).toContain("Database is not empty and has no session table");
  expect(bad.surfaces[0].next_action).toContain("XDG_DATA_HOME=$(mktemp -d)");
  expect(bad.surfaces[0].next_action).toContain("OPENCODE_DB=opencode.db");
  const refused = await forAgentProtocol.thread_create({ harness: "baddb", prompt: "x" });
  expect(refused.error).toMatchObject({ code: "harness_unavailable", details: { reason: "probe_failed" } });
  expect(refused.error.next_action).toContain("XDG_DATA_HOME");
  expect(list.harnesses.find((h: any) => h.id === "bridge").surfaces[0].next_action).toContain("Install the agent");
  expect(list.harnesses.find((h: any) => h.id === "noagent").surfaces[0]).toMatchObject({ reason: "probe_failed", next_action: expect.stringContaining("Install the agent") });
});

test("a probe error in ANSI colours is shown without the escape codes and still points to a fresh data folder", async () => {
  const list = await forAgentProtocol.harnesses();
  const surface = list.harnesses.find((h: any) => h.id === "colour").surfaces[0];
  expect(surface).toMatchObject({ reason: "probe_failed", probe_error: "the agent exited with code 1: Error: Database is not empty and has no session table" });
  expect(surface.next_action).toContain("XDG_DATA_HOME=$(mktemp -d)");
});

test("refusals: unknown and left-out parameters, keyed repeats, names and scope", async () => {
  expect((await forAgentProtocol.thread_create({ harness: "fake", prompt: null, name: "nulled" })).kind).toBe("ok");
  expect((await forAgentProtocol.thread_create({ harness: "fake", cwd: 5 })).error.code).toBe("invalid_arguments");
  expect((await forAgentProtocol.thread_create({ harness: "fake", bogus: 1 })).error.code).toBe("invalid_arguments");
  expect((await forAgentProtocol.thread_create({ harness: "fake", fork_from: "x" })).error).toMatchObject({ code: "unsupported", details: { reason: "fork_from_unsupported" } });
  expect((await forAgentProtocol.thread_create({})).error.details.harnesses).toContain("fake");
  const a = await forAgentProtocol.thread_create({ harness: "fake", name: "keyed", idempotency_key: "k1" });
  const b = await forAgentProtocol.thread_create({ harness: "fake", name: "keyed", idempotency_key: "k1" });
  expect(b.thread.thread).toBe(a.thread.thread);
  expect((await forAgentProtocol.thread_create({ harness: "fake", name: "other", idempotency_key: "k1" })).error.code).toBe("idempotency_conflict");
  expect((await forAgentProtocol.thread_create({ harness: "fake", name: "keyed" })).error.code).toBe("name_conflict");
  expect((await forAgentProtocol.thread_read({ thread: "nope-nope-nope" })).error.code).toBe("not_found");
  expect((await forAgentProtocol.call("thread_fork", {})).error.details.op).toBe("thread_fork");
  expect((await forAgentProtocol.thread_read({ thread: "keyed", wait_ms: 0 })).error.code).toBe("invalid_arguments");
  process.env.FOR_AGENT_PROTOCOL_DRIVER_WORKSPACE = tmpdir();
  expect((await forAgentProtocol.thread_read({ thread: "keyed" })).error.code).toBe("scope_denied");
  expect((await forAgentProtocol.thread_read({ thread: "keyed", all_scope: true })).kind).toBe("ok");
  process.env.FOR_AGENT_PROTOCOL_DRIVER_WORKSPACE = root;
});
