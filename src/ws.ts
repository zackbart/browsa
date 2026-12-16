import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { connect, Socket } from "node:net";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_CONTROL_BYTES = 125;
const ZERO_MASK = Buffer.alloc(4);

export type WebSocketPeer = {
  sendText(text: string): boolean;
  sendBinary(data: Buffer): boolean;
  sendRaw(opcode: number, data: Buffer): boolean;
  sendPing(): boolean;
  bufferedBytes(): number;
  onMessage(handler: (opcode: number, data: Buffer) => void): void;
  onDrain(handler: () => void): void;
  onClose(handler: () => void): void;
  close(code?: number): void;
  readonly closed: boolean;
};

function acceptKey(key: string) {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

function encodeFrame(opcode: number, payload: Buffer, mask: boolean, fastMask = false) {
  const len = payload.length;
  const maskBit = mask ? 0x80 : 0;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, maskBit | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) return Buffer.concat([header, payload]);
  if (fastMask) return Buffer.concat([header, ZERO_MASK, payload]);
  const key = randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ key[i & 3]!;
  }
  return Buffer.concat([header, key, masked]);
}

function attachPeer(socket: Duplex, maskedInput: boolean, initial: Buffer, maxBytes: number, fastMask = false): WebSocketPeer {
  if (socket instanceof Socket) {
    socket.setNoDelay(true);
    socket.setTimeout(0);
  }
  const maskOut = !maskedInput;
  let closed = false;
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;
  let messageHandler: ((opcode: number, data: Buffer) => void) | undefined;
  let drainHandler: (() => void) | undefined;
  let closeHandler: (() => void) | undefined;
  let pendingInitial: Buffer | undefined = initial.length ? Buffer.from(initial) : undefined;

  function notifyClose() {
    if (closed) return;
    closed = true;
    buffer = Buffer.alloc(0);
    fragChunks = [];
    closeHandler?.();
  }

  function writeFrame(opcode: number, payload: Buffer) {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeFrame(opcode, payload, maskOut, fastMask));
      return true;
    } catch {
      socket.destroy();
      notifyClose();
      return false;
    }
  }

  function close(code = 1000) {
    if (closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    writeFrame(0x8, payload);
    notifyClose();
    socket.end();
  }

  function feed(chunk: Buffer) {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (!closed && buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0 || masked !== maskedInput) {
        close(1002);
        return;
      }
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(maxBytes)) {
          close(1009);
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > maxBytes) {
        close(1009);
        return;
      }
      const need = offset + (masked ? 4 : 0) + len;
      if (buffer.length < need) return;
      let payload: Buffer;
      if (masked) {
        const key = buffer.subarray(offset, offset + 4);
        const raw = buffer.subarray(offset + 4, need);
        payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          payload[i] = raw[i]! ^ key[i & 3]!;
        }
      } else {
        payload = Buffer.from(buffer.subarray(offset, need));
      }
      buffer = buffer.subarray(need);
      if (opcode >= 0x8) {
        if (!fin || len > MAX_CONTROL_BYTES) {
          close(1002);
          return;
        }
        if (opcode === 0x8) {
          writeFrame(0x8, Buffer.alloc(0));
          notifyClose();
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          writeFrame(0xa, payload);
          continue;
        }
        if (opcode === 0xa) continue;
        close(1002);
        return;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode !== 0) {
          close(1002);
          return;
        }
        if (fin) {
          messageHandler?.(opcode, payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (fragOpcode === 0) {
          close(1002);
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > maxBytes) {
          close(1009);
          return;
        }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks, fragBytes);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          fragBytes = 0;
          messageHandler?.(op, full);
        }
      } else {
        close(1002);
        return;
      }
    }
  }

  socket.on("data", (chunk: Buffer) => {
    if (pendingInitial) {
      pendingInitial = Buffer.concat([pendingInitial, chunk]);
      return;
    }
    feed(chunk);
  });
  socket.on("drain", () => drainHandler?.());
  socket.on("close", notifyClose);
  socket.on("error", () => {
    socket.destroy();
    notifyClose();
  });

  return {
    sendText: text => writeFrame(0x1, Buffer.from(text, "utf8")),
    sendBinary: data => writeFrame(0x2, data),
    sendRaw: (opcode, data) => writeFrame(opcode, data),
    sendPing: () => writeFrame(0x9, Buffer.alloc(0)),
    bufferedBytes: () => socket.writableLength,
    onMessage(handler) {
      messageHandler = handler;
      if (pendingInitial) {
        const queued = pendingInitial;
        pendingInitial = undefined;
        feed(queued);
      }
    },
    onDrain(handler) {
      drainHandler = handler;
    },
    onClose(handler) {
      closeHandler = handler;
      if (closed) handler();
    },
    close,
    get closed() {
      return closed;
    },
  };
}

export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  maxBytes = 131_072,
): WebSocketPeer | undefined {
  const upgrade = req.headers.upgrade;
  const version = req.headers["sec-websocket-version"];
  const key = req.headers["sec-websocket-key"];
  if (typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket" || version !== "13" || typeof key !== "string" || !key) {
    return;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  return attachPeer(socket, true, head, maxBytes);
}

export function acceptRawWebSocket(
  headers: Record<string, string>,
  rest: Buffer,
  socket: Duplex,
  maxBytes = 64 * 1024 * 1024,
): WebSocketPeer | undefined {
  const upgrade = headers.upgrade;
  const version = headers["sec-websocket-version"];
  const key = headers["sec-websocket-key"];
  if (upgrade?.toLowerCase() !== "websocket" || version !== "13" || !key) {
    return;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  return attachPeer(socket, true, rest, maxBytes);
}

export function connectWebSocket(
  port: number,
  path: string,
  headers: Record<string, string>,
  maxBytes = 64 * 1024 * 1024,
): Promise<WebSocketPeer> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const expected = acceptKey(key);
    const socket = connect(port, "127.0.0.1");
    let settled = false;
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(message));
    };

    const timer = setTimeout(() => fail("WebSocket connect timeout"), 5000);
    socket.on("error", () => {
      clearTimeout(timer);
      fail("WebSocket connect failed");
    });
    socket.on("close", () => {
      clearTimeout(timer);
      fail("WebSocket closed during handshake");
    });
    socket.on("connect", () => {
      socket.setNoDelay(true);
      const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${key}\r\n` +
        "Sec-WebSocket-Version: 13\r\n" +
        extra +
        "\r\n",
      );
    });
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length > 16384) {
        clearTimeout(timer);
        fail("Oversized WebSocket response");
        return;
      }
      const sep = buf.indexOf("\r\n\r\n");
      if (sep === -1) return;
      socket.off("data", onData);
      clearTimeout(timer);
      const headerText = buf.subarray(0, sep).toString("utf8");
      const rest = buf.subarray(sep + 4);
      const lines = headerText.split("\r\n");
      if (!lines[0]?.startsWith("HTTP/1.1 101")) {
        fail("WebSocket upgrade rejected");
        return;
      }
      const respHeaders: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      if (respHeaders["sec-websocket-accept"] !== expected) {
        fail("Invalid WebSocket accept key");
        return;
      }
      settled = true;
      resolve(attachPeer(socket, false, rest, maxBytes, true));
    };
    socket.on("data", onData);
  });
}
