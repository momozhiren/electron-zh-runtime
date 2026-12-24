/* Minimal RFC6455 server, enough for a fake CDP endpoint. No dependencies. */
import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function attachWsServer(httpServer, onConnection) {
  httpServer.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);

    const conn = {
      send(text) {
        const payload = Buffer.from(text, "utf8");
        const len = payload.length;
        let head;
        if (len < 126) head = Buffer.from([0x81, len]);
        else if (len < 65536) {
          head = Buffer.alloc(4);
          head[0] = 0x81;
          head[1] = 126;
          head.writeUInt16BE(len, 2);
        } else {
          head = Buffer.alloc(10);
          head[0] = 0x81;
          head[1] = 127;
          head.writeBigUInt64BE(BigInt(len), 2);
        }
        socket.write(Buffer.concat([head, payload]));
      },
      close() { try { socket.end(); } catch {} },
    };

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        let payload = buf.subarray(off + maskLen, off + maskLen + len);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          const out = Buffer.alloc(len);
          for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4];
          payload = out;
        }
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode === 0x9) { conn.send(""); continue; }
        if (opcode === 0x1) onConnection(conn, payload.toString("utf8"));
      }
    });
    socket.on("error", () => {});
    onConnection(conn, null);
  });
}
