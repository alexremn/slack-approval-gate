import * as core from "@actions/core";
import type { App, Logger } from "@slack/bolt";
import { WebAPIPlatformError } from "@slack/web-api";
import type { ApprovalState } from "./approval-state";
import type { SlackClient } from "./slack-client";
import { isExpiredActionId } from "./action-id";
import {
  hasPayload,
  renderApprovalReply,
  renderFinalStatus,
  substituteTemplateVars,
  type MessagePayload,
  type Outcome,
} from "./payloads";

export interface HandlersDeps {
  app: App;
  slack: SlackClient;
  state: ApprovalState;
  /** Ts of the message that carries the buttons; undefined until posting starts. */
  messageTs: () => Promise<string> | undefined;
  approveActionId: string;
  rejectActionId: string;
  successPayload: MessagePayload;
  failPayload: MessagePayload;
  preventSelfApproval?: boolean;
  selfApprovalSlackIds?: string[];
  baseBlocks?: unknown[];
  baseText?: string;
  onTerminal: (outcome: Outcome, rejectedBy?: string) => Promise<void>;
}

interface ClickBody {
  user: { id: string };
  channel?: { id: string };
  message?: { thread_ts?: string };
}

const MISROUTED_TEXT =
  "This click reached a different approval gate and was not counted. If the request is still pending, click again.";
const EXPIRED_TEXT =
  "This approval request is no longer active (its run timed out or ended), so the click was not counted.";

function withBase(deps: HandlersDeps, status: MessagePayload): MessagePayload {
  return {
    text: status.text ?? deps.baseText,
    blocks: [...(deps.baseBlocks ?? []), ...(status.blocks ?? [])],
  };
}

/** The message while the gate waits: base blocks, vote status, buttons. */
export function renderProgress(deps: HandlersDeps): MessagePayload {
  const { state } = deps;
  const blocked = deps.preventSelfApproval ? (deps.selfApprovalSlackIds ?? []) : [];
  return withBase(deps, {
    blocks: renderApprovalReply({
      minimumCount: state.minimumCount,
      remaining: state.getRemaining().filter(u => !blocked.includes(u)),
      approved: state.getApprovers(),
      rejected: state.getRejecters(),
      approveActionId: deps.approveActionId,
      rejectActionId: deps.rejectActionId,
    }),
  });
}

/** Replaces the buttons with the outcome. Throws if Slack cannot be updated. */
export async function updateFinalMessage(deps: HandlersDeps, outcome: Outcome): Promise<void> {
  const { slack, state } = deps;
  const ts = await deps.messageTs();
  if (!ts) return;
  const approvers = state.getApprovers();
  const rejecters = state.getRejecters();
  const rendered = withBase(deps, { blocks: renderFinalStatus(outcome, approvers, rejecters) });
  const custom = outcome === "approved" ? deps.successPayload : deps.failPayload;
  if (!hasPayload(custom)) {
    await slack.updateApprovalReply(ts, rendered);
    return;
  }
  try {
    // A custom payload replaces the whole message, base blocks included.
    await slack.updateApprovalReply(ts, substituteTemplateVars(custom, { approvers, rejecters }));
  } catch (e) {
    if (!(e instanceof WebAPIPlatformError)) throw e;
    // Refused (e.g. invalid_blocks): do not leave live buttons on a decided gate.
    core.warning(
      `Slack refused the custom ${outcome === "approved" ? "success" : "fail"}-message-payload, showing the default status: ${(e as Error).message}`,
    );
    await slack.updateApprovalReply(ts, rendered);
  }
}

export function registerHandlers(deps: HandlersDeps): void {
  const {
    app,
    slack,
    state,
    messageTs,
    approveActionId,
    rejectActionId,
    preventSelfApproval = false,
    selfApprovalSlackIds = [],
    onTerminal,
  } = deps;

  const updateProgress = async (logger: Logger): Promise<void> => {
    try {
      const ts = await messageTs();
      // Another vote may have closed the gate meanwhile; its final update wins.
      if (!ts || state.isClosed()) return;
      await slack.updateApprovalReply(ts, renderProgress(deps));
    } catch (e) {
      logger.error(e as Error);
    }
  };

  // A click whose ack fails (the socket just closed) was still received: count it.
  const tryAck = async (ack: () => Promise<void>, logger: Logger): Promise<void> => {
    try {
      await ack();
    } catch (e) {
      logger.error(e as Error);
    }
  };

  // Slack shows a threaded ephemeral only in a thread that already has replies,
  // so use the thread the button is in, if any, never the button message itself.
  const notify = (click: ClickBody, text: string): Promise<void> =>
    slack.postEphemeral(click.user.id, text, click.message?.thread_ts);

  // Socket Mode hands each click to just one of the app's open connections,
  // so a gate can receive clicks on another concurrently running gate's
  // message. Tell the clicker it was not counted instead of dropping it.
  // Buttons left live by a run killed without cleanup carry a past deadline;
  // say so instead of asking for a retry that can never land.
  const notifyMisrouted = async (click: ClickBody, value: string, logger: Logger): Promise<void> => {
    if (!click.channel?.id) return;
    const expired = isExpiredActionId(value);
    core.info(`Click by ${click.user.id} belongs to ${expired ? "an expired" : "another"} approval gate`);
    try {
      await slack.postEphemeral(
        click.user.id,
        expired ? EXPIRED_TEXT : MISROUTED_TEXT,
        click.message?.thread_ts,
        click.channel.id,
      );
    } catch (e) {
      logger.error(e as Error);
    }
  };

  app.action("slack-approval-approve", async ({ ack, body, action, logger }) => {
    await tryAck(ack, logger);
    if (action.type !== "button") return;
    const click = body as ClickBody;
    const value = (action as { value?: string }).value ?? "";
    if (value !== approveActionId) {
      await notifyMisrouted(click, value, logger);
      return;
    }
    if (state.isClosed()) return;

    const userId = click.user.id;

    try {
      if (preventSelfApproval && selfApprovalSlackIds.includes(userId)) {
        await notify(click, "Self-approval is disabled for this run (you triggered the workflow).");
        core.info(`Self-approval blocked for ${userId}`);
        return;
      }

      const result = await state.tryApprove(userId);
      if (result === "closed") return;
      if (result === "not-authorized") {
        core.info(`Unauthorized approve attempt by ${userId}`);
        await notify(click, "You are not authorized to approve this request.");
        return;
      }
      if (result === "already-approved") {
        await notify(click, "You have already approved this request.");
        return;
      }
      if (result === "remaining") {
        core.info(`Approval recorded from ${userId}; ${state.getApprovers().length}/${state.minimumCount}`);
        await updateProgress(logger);
        return;
      }
      // result === "approved"
      core.info(`Approval threshold reached; final approver ${userId}`);
      // State is closed now and timeout/cancel will bail out, so nothing may
      // stand between here and onTerminal: render and update inside the try.
      try {
        await updateFinalMessage(deps, "approved");
      } catch (e) {
        logger.error(e as Error);
      }
      await onTerminal("approved");
    } catch (e) {
      logger.error(e as Error);
    }
  });

  app.action("slack-approval-reject", async ({ ack, body, action, logger }) => {
    await tryAck(ack, logger);
    if (action.type !== "button") return;
    const click = body as ClickBody;
    const value = (action as { value?: string }).value ?? "";
    if (value !== rejectActionId) {
      await notifyMisrouted(click, value, logger);
      return;
    }
    if (state.isClosed()) return;

    const userId = click.user.id;
    try {
      const result = await state.tryReject(userId);
      if (result === "closed") return;
      if (result === "not-authorized") {
        core.info(`Unauthorized reject attempt by ${userId}`);
        await notify(click, "You are not authorized to reject this request.");
        return;
      }
      if (result === "already-rejected") {
        await notify(click, "You have already rejected this request.");
        return;
      }
      if (result === "remaining") {
        core.info(`Rejection recorded from ${userId}; ${state.getRejecters().length}/${state.minimumRejectCount}`);
        await updateProgress(logger);
        return;
      }
      // result === "rejected"
      core.info(`Rejection threshold reached; final rejecter ${userId}`);
      try {
        await updateFinalMessage(deps, "rejected");
      } catch (e) {
        logger.error(e as Error);
      }
      await onTerminal("rejected", userId);
    } catch (e) {
      logger.error(e as Error);
    }
  });
}
