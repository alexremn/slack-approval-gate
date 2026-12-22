import { randomUUID } from "node:crypto";
import * as core from "@actions/core";
import { App, LogLevel } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import { loadConfig } from "./config";
import {
  baseMessageBlocks,
  defaultMainPayload,
  hasPayload,
  readGithubContext,
  type MessagePayload,
  type Outcome,
} from "./payloads";
import { ApprovalState } from "./approval-state";
import { SlackClient, WEB_CLIENT_OPTIONS } from "./slack-client";
import { mintActionId } from "./action-id";
import {
  registerHandlers,
  renderProgress,
  updateFinalMessage,
  type HandlersDeps,
} from "./handlers";

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let to: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    to = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (to) clearTimeout(to);
  }
}

const CONNECT_TIMEOUT_MS = 60_000;

// On cancel the runner sends SIGINT and kills the process 10 s later. If the
// final message update takes longer than this, stop without it, so that the
// outputs are still written.
const SIGNAL_GRACE_MS = 6_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const ghCtx = readGithubContext();

  // The nonce keeps button ids unique per gate: matrix legs and parallel jobs
  // share every run-level value, and must never act on each other's clicks.
  const aidSeed = `${ghCtx.repo}-${ghCtx.workflow}-${ghCtx.runId}-${ghCtx.runNumber}-${ghCtx.runAttempt}-${randomUUID()}`;
  const deadline = Date.now() + config.timeoutMs;

  const app = new App({
    token: config.slackBotToken,
    signingSecret: config.slackSigningSecret || undefined,
    appToken: config.slackAppToken,
    socketMode: true,
    // init() is awaited below. Otherwise Bolt checks the bot token in the
    // background, and after a failed check silently ignores every click.
    deferInitialization: true,
    logLevel: LogLevel.INFO,
    // Bolt keeps its own retry policy, which also covers Socket Mode
    // reconnects, but by default a stalled request would never be retried.
    clientOptions: { timeout: WEB_CLIENT_OPTIONS.timeout },
  });
  const slack = new SlackClient(
    new WebClient(config.slackBotToken, WEB_CLIENT_OPTIONS),
    config.channelId,
  );
  const state = new ApprovalState(
    config.approvers,
    config.minimumApprovalCount,
    config.minimumRejectCount,
  );

  const shutdown = async (outcome: Outcome): Promise<void> => {
    let code = 1;
    try {
      core.setOutput("result", outcome);
      core.setOutput("approvers-json", JSON.stringify(state.getApprovers()));
      core.setOutput("approvals-json", JSON.stringify(state.getApprovalRecords()));
      core.info(`Outcome: ${outcome}`);
      if (outcome === "approved") code = 0;
      await withTimeout(app.stop(), 5000, "Bolt app.stop");
    } catch (e) {
      core.warning(`Shutdown failed: ${(e as Error).message}`);
    }
    process.exit(code);
  };

  const basePayload: MessagePayload = config.baseMessageTs
    ? {}
    : hasPayload(config.baseMessagePayload)
      ? (config.baseMessagePayload as MessagePayload)
      : defaultMainPayload(ghCtx);
  let posted: Promise<string> | undefined;

  const deps: HandlersDeps = {
    app,
    slack,
    state,
    messageTs: () => posted,
    approveActionId: mintActionId(`approve:${aidSeed}`, deadline),
    rejectActionId: mintActionId(`reject:${aidSeed}`, deadline),
    successPayload: config.successMessagePayload as MessagePayload,
    failPayload: config.failMessagePayload as MessagePayload,
    preventSelfApproval: config.preventSelfApproval,
    selfApprovalSlackIds: config.selfApprovalSlackIds,
    baseBlocks: baseMessageBlocks(basePayload),
    baseText: typeof basePayload.text === "string" ? basePayload.text : undefined,
    // Handlers call this only after state closed on their vote, so the
    // outcome is already claimed.
    onTerminal: shutdown,
  };

  const post = async (): Promise<string> => {
    const message = renderProgress(deps);
    const ts = config.baseMessageTs
      ? await slack.postApprovalReply(config.baseMessageTs, message.blocks ?? [])
      : await slack.postMain({ ...message });
    core.setOutput("main-message-ts", config.baseMessageTs ?? ts);
    core.setOutput("approval-message-ts", ts);
    return ts;
  };

  /** Ends the gate without a decision, unless one was already made. */
  const end = async (outcome: "canceled" | "timed-out"): Promise<void> => {
    if (!state.close(outcome)) return;
    try {
      await updateFinalMessage(deps, outcome);
    } catch (e) {
      core.warning(`Final message update failed: ${(e as Error).message}`);
    }
    await shutdown(outcome);
  };

  // Everything that can end or answer the gate is in place before the message
  // is: a click, cancel or crash while it is being posted must not be lost.
  registerHandlers(deps);
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as NodeJS.Signals[]) {
    process.on(signal, () => {
      const canceling = end("canceled");
      // Also covers a gate already decided whose final update is still going.
      const { outcome } = state;
      if (outcome) setTimeout(() => shutdown(outcome), SIGNAL_GRACE_MS);
      return canceling;
    });
  }
  // Bolt throws from its own event handlers when it cannot reconnect (e.g. the
  // app token was revoked): nobody could vote any more, so end the gate.
  process.on("uncaughtException", (e: unknown) => {
    core.error(`Unexpected error: ${e}`);
    return end("canceled");
  });
  setTimeout(() => end("timed-out"), config.timeoutMs);

  try {
    // Connect before posting: Socket Mode only delivers clicks once the socket
    // is open, and a gate that cannot connect must not post buttons nobody can
    // answer.
    const connect = async () => {
      await app.init();
      await app.start();
    };
    await withTimeout(connect(), CONNECT_TIMEOUT_MS, "Slack Socket Mode connection");
    if (state.isClosed()) return;
    posted = post();
    await posted;
  } catch (e) {
    if (!state.close("canceled")) return; // already ending with its own outcome
    throw e;
  }

  core.info("Waiting for approval...");
}

main().catch((e: Error) => {
  core.setOutput("result", "canceled");
  core.setFailed(e.message);
  process.exit(1);
});
