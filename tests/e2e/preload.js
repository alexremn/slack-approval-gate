// Loaded into the action's process with --require: sends Slack Web API calls
// to the fake server. The WebSocket URL already comes from that server.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  realFetch(String(url).replace("https://slack.com/api/", process.env.FAKE_SLACK_URL), init);
