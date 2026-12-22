# slack-approval-gate

GitHub Action that gates a workflow on Slack approval. Two modes:

- **Threaded**: pass `base-message-ts` and the action posts the approval reply in that message's thread. The pre-existing main message is never modified; state is reflected on the reply.
- **Standalone**: omit `base-message-ts` and the action posts a single message combining `base-message-payload` (or a default GitHub-context block) with the approval prompt, then updates that same message in place as state changes. No thread reply is created.

In both modes the message carrying the buttons is the one updated as approvals/rejections come in (in-progress, approved, rejected, canceled, timed-out). In standalone, that's the main message itself; in threaded, it's the reply. On the terminal update, a custom `success-message-payload`/`fail-message-payload` fully replaces that message; with no custom payload, the default one-line status is appended below the base blocks (standalone) or replaces the reply (threaded).

## Slack app setup

Create a Slack App in your workspace with this manifest:

```json
{
  "display_information": { "name": "ApproveApp" },
  "features": {
    "bot_user": { "display_name": "ApproveApp", "always_online": false }
  },
  "oauth_config": {
    "scopes": {
      "bot": ["chat:write"]
    }
  },
  "settings": {
    "interactivity": { "is_enabled": true },
    "org_deploy_enabled": false,
    "socket_mode_enabled": true,
    "token_rotation_enabled": false
  }
}
```

Then:

1. Under **Basic Information → App-Level Tokens**, generate a token with the
   `connections:write` scope. This is `SLACK_APP_TOKEN`.
2. Install the app to the workspace and copy the bot token. This is `SLACK_BOT_TOKEN`.
3. Invite the bot to the channel: `/invite @ApproveApp`.

## Required env

| Variable | Description |
|----------|-------------|
| `SLACK_APP_TOKEN` | App-level token from Basic Information (`xapp-…`). |
| `SLACK_BOT_TOKEN` | Bot token from OAuth & Permissions (`xoxb-…`). |
| `SLACK_CHANNEL_ID` | Default channel ID (overridable by `channel-id` input). |

> **Note:** `SLACK_SIGNING_SECRET` is not required when using Socket Mode (the default).

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `channel-id` | no | env `SLACK_CHANNEL_ID` | Slack channel ID. Must match `^[CGD][A-Z0-9]{6,}$`. |
| `base-message-ts` | no | — | Enables threaded mode. |
| `base-message-payload` | no | `{}` (uses built-in GH-context block when empty) | Standalone-mode main message JSON. Must be a JSON object. Only `text` and `blocks` are used, here and in the two payloads below; a payload with neither is ignored with a warning. |
| `approvers` | yes | — | Comma-separated Slack user IDs (`U…`/`W…`). |
| `minimum-approval-count` | no | `1` | Approvals needed. Must be a positive integer and `≤ approvers.length`. With `prevent-self-approval`, it must also be reachable without the triggering actor. |
| `minimum-reject-count` | no | `1` | Rejections needed. Must be a positive integer and `≤ approvers.length`. |
| `prevent-self-approval` | no | `false` | If `true`, the workflow's triggering actor cannot approve. Requires `self-approval-slack-id`. If that is empty, the run continues **without** the check and shows a "Self-approval not prevented" warning naming the actor. If only some of the ids are given, it blocks those and warns that self-approval is only partly prevented. |
| `self-approval-slack-id` | no | — | Comma-separated Slack user ids barred from approving (mapping is the caller's responsibility). Pass the ids of both `github.actor` (who started the run) and `github.triggering_actor` (who started this attempt): they differ when someone else re-runs it, and with only one of them the other can approve. Compute them in the gate's own job, since "Re-run failed jobs" reuses the outputs of earlier ones. |
| `success-message-payload` | no | rendered block | Replaces the approval message on full approval. In standalone mode it replaces the entire message (base blocks included), so include any context you want to keep. Supports [template variables](#template-variables). |
| `fail-message-payload` | no | rendered block | Replaces the approval message on reject/cancel/timeout. Same standalone-mode semantics as `success-message-payload`. Supports [template variables](#template-variables). |
| `timeout-minutes` | no | `30` | Action-level approval timeout. **Independent of step-level `timeout-minutes:`** — whichever fires first wins. Always pass this with `with:` rather than relying on the step-level setting. Max `35791` (~24.8 days). |

### Template variables

`success-message-payload` and `fail-message-payload` may contain template
variables that are substituted when the message is updated — after the
decision is made, so they reflect who actually clicked:

| Variable | Replaced with |
|----------|---------------|
| `{{approvers}}` | Mention list of everyone who approved, e.g. `<@U111>, <@U222>` |
| `{{rejecters}}` | Mention list of everyone who rejected |

An empty list substitutes to an empty string. Whitespace inside the braces
is allowed (`{{ approvers }}`). Variables work anywhere in the payload —
`text` or any block content. Example:

```yaml
fail-message-payload: |
  {
    "text": "Deployment denied",
    "blocks": [
      { "type": "section", "text": { "type": "mrkdwn", "text": "❌ Deployment denied by {{rejecters}}" } }
    ]
  }
```

The default (no custom payload) terminal status already includes who
approved or rejected.

## Outputs

| Output | Description |
|--------|-------------|
| `main-message-ts` | Main message ts. In threaded mode, equals the input. |
| `approval-message-ts` | Ts of the message that carries the buttons and gets updated. Equals `main-message-ts` in standalone mode; the thread reply ts in threaded mode. |
| `result` | `approved`, `rejected`, `canceled`, or `timed-out`. Also `canceled` when the gate could not run (bad input, Slack refused the connection or the message). |
| `approvers-json` | JSON array of user IDs who approved. |
| `approvals-json` | JSON array of `{user, ts}` records (`ts` = epoch milliseconds). |

## Usage

### Standalone mode

```yaml
jobs:
  approval:
    runs-on: ubuntu-latest
    steps:
      - name: gate
        uses: alexremn/slack-approval-gate@v1
        env:
          SLACK_APP_TOKEN: ${{ secrets.SLACK_APP_TOKEN }}
          SLACK_BOT_TOKEN: ${{ secrets.SLACK_BOT_TOKEN }}
          SLACK_CHANNEL_ID: ${{ secrets.SLACK_CHANNEL_ID }}
        with:
          approvers: U12345,U67890
          minimum-approval-count: 2
```

### Threaded mode

```yaml
- name: post context
  id: post
  uses: slackapi/slack-github-action@v4
  with:
    method: chat.postMessage
    token: ${{ secrets.SLACK_BOT_TOKEN }}
    errors: true
    payload: |
      {
        "channel": "${{ secrets.SLACK_CHANNEL_ID }}",
        "text": "Deploy requested for ${{ github.sha }}"
      }

- name: gate
  uses: alexremn/slack-approval-gate@v1
  env:
    SLACK_APP_TOKEN: ${{ secrets.SLACK_APP_TOKEN }}
    SLACK_BOT_TOKEN: ${{ secrets.SLACK_BOT_TOKEN }}
    SLACK_CHANNEL_ID: ${{ secrets.SLACK_CHANNEL_ID }}
  with:
    base-message-ts: ${{ steps.post.outputs.ts }}
    approvers: U12345,U67890
```

## Behavior

- Approve / reject buttons live on the approval reply.
- Non-approver click → ephemeral "not authorized" reply to that user (approve and reject both).
- Double-approve / double-reject click → ephemeral "already approved/rejected".
- A user's latest vote counts: rejecting after approving withdraws the approval, and approving after rejecting withdraws the rejection. `approvers-json` / `approvals-json` list only approvals still standing.
- Self-approval, when `prevent-self-approval=true` and the clicker's Slack id is in `self-approval-slack-id`, is blocked with an ephemeral reply.
- Reject reaches terminal after `minimum-reject-count` rejections (default 1).
- SIGTERM / SIGINT / SIGBREAK → reply updated with the cancel block, job exits with code 1 (`result=canceled`).
- Timeout → reply updated with the timed-out block, job exits with code 1 (`result=timed-out`).
- Slack connection lost for good (e.g. the app token was revoked) → same as a cancel.
- Slack refuses a custom success/fail payload → a warning is logged and the default status is shown instead, so the buttons never outlive the decision.
- Exactly one terminal outcome is applied: the first of approval threshold, rejection threshold, timeout, or cancel. Presses after that are dropped.
- A click on another gate's message that reaches this gate is not counted; the clicker gets an ephemeral "click again" reply (see [Concurrent gates](#concurrent-gates)).
- Slack API calls retry network errors, timeouts, HTTP 5xx and 429 up to 4 times with jittered exponential backoff. Each request is aborted after 10 s, so a stalled or failing Slack API gives up within about two minutes and the run still ends with its outcome. Rate-limit pauses follow Slack's `Retry-After`.
- The gate connects to Slack before posting, so clicks count from the moment the message appears. If it cannot connect within 60 s, the step fails without posting. The approval timeout includes the time spent connecting.
- `core.info` logs include each approve / reject event, threshold reached, and final outcome.

### Timeout caveat

`timeout-minutes` is the **action's own approval timer**. GitHub Actions' step-level `timeout-minutes:` is a separate killer of the whole step. They are independent — set them consistently:

```yaml
- name: gate
  uses: alexremn/slack-approval-gate@v1
  timeout-minutes: 240           # GitHub step kill
  with:
    timeout-minutes: 240         # action's own approval timer
    approvers: U12345,U67890
```

If you only set the step-level `timeout-minutes:` the action will still default to 30 minutes internally and exit early as `timed-out`.

### Concurrent gates

Each waiting gate holds its own Socket Mode connection to your Slack app.
Slack delivers each button click to only **one** of the app's open
connections, and allows at most 10 connections per app. When several gates
wait at once on the same app (matrix legs, parallel jobs or workflows):

- Gates never act on each other's clicks: every gate's buttons carry a unique id.
- A click can reach the wrong gate. It is not counted, and the clicker gets an
  ephemeral reply asking them to click again.
- Buttons left behind by a run that died without cleanup look live until that
  gate's `timeout-minutes` passes. After that, a running gate that receives a
  click on them replies "no longer active" instead of "click again".
- Keep fewer than 10 gates waiting at once per Slack app. If clicks often land
  on the wrong gate, use a separate Slack app per environment.

## Contributing

Contributions welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, the
`dist/` rebuild rule, and commit conventions. Security issues: see
[SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE) © Aleksandr Remniov
