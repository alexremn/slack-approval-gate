// Minimal Slack: the Web API methods the action calls, plus a Socket Mode
// WebSocket endpoint. Only what these tests need.
const http = require("node:http");
const { createHash } = require("node:crypto");

function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126
    ? Buffer.from([0x80 | opcode, len])
    : Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]);
  return Buffer.concat([head, payload]);
}

// Client frames are always masked; calls onFrame(opcode, payload).
function readFrames(socket, onFrame) {
  let buf = Buffer.alloc(0);
  socket.on("data", chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      let len = buf[1] & 0x7f;
      let at = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        at = 4;
      }
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4);
      const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]);
      const opcode = buf[0] & 0x0f;
      buf = buf.subarray(at + 4 + len);
      onFrame(opcode, payload);
    }
  });
}

class FakeSlack {
  constructor(overrides = {}) {
    this.overrides = overrides; // method -> (body, slack) => response object
    this.calls = [];
    this.acks = new Set();
    this.sockets = new Set();
    this.envelopes = 0;
    this.server = http.createServer((req, res) => this.#api(req, res));
    this.server.on("upgrade", (req, socket) => this.#upgrade(req, socket));
  }

  async listen() {
    await new Promise(r => this.server.listen(0, "127.0.0.1", r));
    this.port = this.server.address().port;
    this.url = `http://127.0.0.1:${this.port}/api/`;
    return this;
  }

  close() {
    this.dropSockets();
    this.server.closeAllConnections();
    this.server.close();
  }

  dropSockets() {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  callsTo(method) {
    return this.calls.filter(c => c.method === method).map(c => c.body);
  }

  #api(req, res) {
    let raw = "";
    req.on("data", d => { raw += d; });
    req.on("end", async () => {
      const method = req.url.replace("/api/", "");
      const body = Object.fromEntries(new URLSearchParams(raw));
      if (body.blocks) body.blocks = JSON.parse(body.blocks);
      this.calls.push({ method, body });
      const defaults = {
        "auth.test": { ok: true, user_id: "UBOT00000", bot_id: "BBOT00000", team_id: "T0000000" },
        "apps.connections.open": { ok: true, url: `ws://127.0.0.1:${this.port}/link` },
        "chat.postMessage": { ok: true, ts: "1700000000.000100" },
      };
      const out = (await this.overrides[method]?.(body, this)) ?? defaults[method] ?? { ok: true };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  }

  #upgrade(req, socket) {
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    this.sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => this.sockets.delete(socket));
    readFrames(socket, (opcode, payload) => {
      if (opcode === 0x9) socket.write(frame(0xa, payload));
      if (opcode === 0x8) socket.end(frame(0x8, payload));
      if (opcode === 0x1) this.acks.add(JSON.parse(payload.toString()).envelope_id);
    });
    socket.write(frame(0x1, Buffer.from(JSON.stringify({ type: "hello" }))));
  }

  /** Sends a button click over the open socket; returns its envelope id. */
  click(button, user, ts = "1700000000.000100") {
    const envelope_id = `env-${++this.envelopes}`;
    const payload = {
      type: "block_actions",
      user: { id: user, team_id: "T0000000" },
      team: { id: "T0000000" },
      channel: { id: "C0123ABCDE" },
      container: { type: "message", message_ts: ts, channel_id: "C0123ABCDE" },
      message: { ts },
      actions: [{ ...button, block_id: "b", action_ts: "1" }],
    };
    const data = Buffer.from(JSON.stringify({ type: "interactive", envelope_id, accepts_response_payload: false, payload }));
    [...this.sockets].at(-1).write(frame(0x1, data));
    return envelope_id;
  }
}

function buttons(message) {
  const { elements } = message.blocks.find(b => b.type === "actions");
  return { approve: elements[0], reject: elements[1] };
}

module.exports = { FakeSlack, buttons };
