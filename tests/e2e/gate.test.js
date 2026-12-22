// Runs the committed bundle as GitHub does, as a node process, against a fake
// Slack. Covers what the mocked unit tests cannot: the real Bolt, Socket Mode
// and Web API clients, process signals and exit codes.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { FakeSlack, buttons } = require("./fake-slack");

const DIST = path.join(__dirname, "../../dist/index.js");
const APPROVER = "U01ABCDEF12";
const DEADLINE_MS = 60_000;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function until(what, cond) {
  const end = Date.now() + DEADLINE_MS;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await sleep(20);
  }
}

async function startGate(t, { slack: overrides, inputs = {} } = {}) {
  const slack = await new FakeSlack(overrides).listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
  const outputFile = path.join(dir, "output");
  fs.writeFileSync(outputFile, "");
  const env = {
    PATH: process.env.PATH,
    FAKE_SLACK_URL: slack.url,
    GITHUB_OUTPUT: outputFile,
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_APP_TOKEN: "xapp-test",
    SLACK_CHANNEL_ID: "C0123ABCDE",
    INPUT_APPROVERS: APPROVER,
  };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  const proc = spawn(process.execPath, ["--require", path.join(__dirname, "preload.js"), DIST], { env });
  let log = "";
  for (const stream of [proc.stdout, proc.stderr]) stream.on("data", d => { log += d; });
  let ended = false;
  const exit = new Promise(r => proc.on("close", (code, signal) => { ended = true; r({ code, signal }); }));
  t.after(() => {
    proc.kill("SIGKILL");
    slack.close();
    fs.rmSync(dir, { recursive: true });
  });
  return {
    slack,
    proc,
    log: () => log,
    message: () => slack.callsTo("chat.postMessage")[0],
    lastUpdate: () => JSON.stringify(slack.callsTo("chat.update").at(-1)),
    waiting: () => until("the gate waits for approval", () => ended || log.includes("Waiting for approval")),
    // Resolves with how the step ended and the `result` it reported.
    async finished() {
      await until(`the gate exits; log so far:\n${log}`, () => ended);
      const result = fs.readFileSync(outputFile, "utf8").match(/^result<<.*\n(.*)\n/m)?.[1];
      return { ...(await exit), result };
    },
  };
}

test("the action gates on Slack", { concurrency: true }, async t => {
  await Promise.all([
    t.test("approval passes the step", async t => {
      const gate = await startGate(t);
      await gate.waiting();
      const click = gate.slack.click(buttons(gate.message()).approve, APPROVER);
      assert.deepEqual(await gate.finished(), { code: 0, signal: null, result: "approved" });
      assert.ok(gate.slack.acks.has(click), "the click was acknowledged");
      assert.match(gate.lastUpdate(), /Approved/);
    }),

    t.test("rejection fails the step", async t => {
      const gate = await startGate(t);
      await gate.waiting();
      gate.slack.click(buttons(gate.message()).reject, APPROVER);
      assert.deepEqual(await gate.finished(), { code: 1, signal: null, result: "rejected" });
      assert.match(gate.lastUpdate(), /Rejected/);
    }),

    t.test("a click made before Slack has answered the post counts", async t => {
      const gate = await startGate(t, {
        slack: {
          "chat.postMessage": async (message, slack) => {
            slack.click(buttons(message).approve, APPROVER);
            await sleep(500);
          },
        },
      });
      assert.deepEqual(await gate.finished(), { code: 0, signal: null, result: "approved" });
      assert.match(gate.lastUpdate(), /Approved/);
    }),

    t.test("cancel while the message is being posted removes its buttons", async t => {
      const gate = await startGate(t, { slack: { "chat.postMessage": () => sleep(1000) } });
      await until("the post is sent", () => gate.message());
      gate.proc.kill("SIGINT");
      assert.deepEqual(await gate.finished(), { code: 1, signal: null, result: "canceled" });
      assert.match(gate.lastUpdate(), /Canceled/);
    }),

    t.test("cancel while Slack stalls the final update still reports the outcome", async t => {
      const gate = await startGate(t, { slack: { "chat.update": () => new Promise(() => {}) } });
      await gate.waiting();
      gate.slack.click(buttons(gate.message()).reject, APPROVER);
      await until("the final update is sent", () => gate.slack.callsTo("chat.update").length > 0);
      gate.proc.kill("SIGINT");
      assert.deepEqual(await gate.finished(), { code: 1, signal: null, result: "rejected" });
    }),

    t.test("a dropped connection is restored and clicks count again", async t => {
      const gate = await startGate(t);
      await gate.waiting();
      gate.slack.dropSockets();
      await until("the gate reconnects", () => gate.slack.sockets.size > 0);
      gate.slack.click(buttons(gate.message()).approve, APPROVER);
      assert.deepEqual(await gate.finished(), { code: 0, signal: null, result: "approved" });
    }),

    t.test("an app token revoked while waiting cancels the gate", async t => {
      let connects = 0;
      const gate = await startGate(t, {
        slack: {
          "apps.connections.open": () =>
            connects++ > 0 ? { ok: false, error: "invalid_auth" } : undefined,
        },
      });
      await gate.waiting();
      gate.slack.dropSockets();
      assert.deepEqual(await gate.finished(), { code: 1, signal: null, result: "canceled" });
      assert.match(gate.lastUpdate(), /Canceled/);
    }),

    t.test("a custom payload Slack refuses does not leave the buttons up", async t => {
      const gate = await startGate(t, {
        slack: {
          "chat.update": body => (body.text === "bad" ? { ok: false, error: "invalid_blocks" } : undefined),
        },
        inputs: { "success-message-payload": '{"text":"bad","blocks":[{"type":"nope"}]}' },
      });
      await gate.waiting();
      gate.slack.click(buttons(gate.message()).approve, APPROVER);
      assert.deepEqual(await gate.finished(), { code: 0, signal: null, result: "approved" });
      assert.match(gate.lastUpdate(), /Approved/);
      assert.match(gate.log(), /::warning::Slack refused the custom success-message-payload/);
    }),

    t.test("an invalid bot token fails the step without posting", async t => {
      const gate = await startGate(t, {
        slack: { "auth.test": () => ({ ok: false, error: "invalid_auth" }) },
      });
      assert.deepEqual(await gate.finished(), { code: 1, signal: null, result: "canceled" });
      assert.match(gate.log(), /::error::.*invalid_auth/);
      assert.equal(gate.message(), undefined, "nothing was posted");
    }),
  ]);
});
