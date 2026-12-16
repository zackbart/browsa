function screen() {
  return document.querySelector<HTMLCanvasElement>("#screen");
}

function statusOverlay() {
  return document.querySelector<HTMLDivElement>("#screen-status");
}

function setOverlay(message: string) {
  const el = statusOverlay();
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = message;
  el.hidden = false;
}

function clearCanvas(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  ctx?.clearRect(0, 0, canvas.width, canvas.height);
}

let socket: WebSocket | undefined;
let socketKey = "";
let reconnectTimer: number | undefined;
let reconnectDelay = 400;
let pendingBlob: Blob | undefined;
let decoding = false;
let lastControl = "";

function sendAck(ws: WebSocket | undefined) {
  if (ws && ws === socket && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "ack" }));
  }
}

function closeSocket() {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  const current = socket;
  socket = undefined;
  socketKey = "";
  pendingBlob = undefined;
  if (current && current.readyState <= WebSocket.OPEN) current.close();
}

async function pumpFrames(ws: WebSocket) {
  if (decoding) return;
  decoding = true;
  try {
    while (pendingBlob) {
      const blob = pendingBlob;
      pendingBlob = undefined;
      const bitmap = await createImageBitmap(blob).catch(() => undefined);
      if (bitmap) {
        const canvas = screen();
        const ctx = canvas?.getContext("2d");
        if (canvas && ctx) {
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          setOverlay("");
        }
        bitmap.close();
      }
      sendAck(ws);
    }
  } finally {
    decoding = false;
    if (pendingBlob && socket === ws) void pumpFrames(ws);
  }
}

type ServerMessage =
  | { type: "status"; state: "hidden" | "dialog" | "blocked" | "ended"; reason?: string }
  | { type: "clipboard"; text: string }
  | { type: "inputError" };

function handleMessage(canvas: HTMLCanvasElement, ws: WebSocket, data: unknown) {
  if (data instanceof Blob) {
    if (pendingBlob) sendAck(ws);
    pendingBlob = data;
    void pumpFrames(ws);
    return;
  }
  if (typeof data !== "string") return;
  let message: ServerMessage;
  try {
    message = JSON.parse(data) as ServerMessage;
  } catch {
    return;
  }
  if (message.type === "status") {
    if (message.state === "hidden") {
      clearCanvas(canvas);
      setOverlay("Preview hidden while a password or code is visible. Click Take control to view or interact.");
    } else if (message.state === "dialog") {
      clearCanvas(canvas);
      setOverlay("Browser is paused on a native dialog.");
    } else if (message.state === "blocked") {
      clearCanvas(canvas);
      setOverlay("Page unavailable outside trusted sites.");
    } else if (message.state === "ended") {
      clearCanvas(canvas);
      setOverlay("");
    }
    return;
  }
  if (message.type === "clipboard" && message.text) {
    void navigator.clipboard?.writeText(message.text).catch(() => {});
    return;
  }
  if (message.type === "inputError") {
    canvas.blur();
  }
}

function connect() {
  const canvas = screen();
  if (!canvas || document.hidden) {
    closeSocket();
    lastControl = "";
    return;
  }
  const profile = canvas.dataset.profile ?? "";
  const session = canvas.dataset.session ?? "";
  const control = canvas.dataset.control ?? "";
  if (!profile || !session) {
    closeSocket();
    return;
  }
  if (control && !lastControl) setOverlay("");
  lastControl = control;
  const key = `${profile}:${session}`;
  if (socket && socketKey === key && socket.readyState <= WebSocket.OPEN) return;
  closeSocket();
  socketKey = key;
  const params = new URLSearchParams({ name: profile, session });
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/api/stream?${params}`);
  ws.binaryType = "blob";
  socket = ws;
  ws.addEventListener("open", () => {
    if (socket === ws) reconnectDelay = 400;
  });
  ws.addEventListener("message", event => {
    const active = screen();
    if (socket !== ws || !active || active.dataset.session !== session) return;
    handleMessage(active, ws, event.data);
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = undefined;
    socketKey = "";
    const active = screen();
    if (!active || document.hidden || active.dataset.session !== session) return;
    const wait = reconnectDelay;
    reconnectDelay = Math.min(2000, reconnectDelay * 2);
    reconnectTimer = window.setTimeout(connect, wait);
  });
  ws.addEventListener("error", () => {
    if (ws.readyState <= WebSocket.OPEN) ws.close();
  });
}

const observer = new MutationObserver(() => connect());
observer.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["data-profile", "data-session", "data-control"],
});
document.addEventListener("visibilitychange", () => connect());
connect();

let httpQueue = Promise.resolve();
function sendInput(canvas: HTMLCanvasElement, event: object) {
  const profile = canvas.dataset.profile;
  const session = canvas.dataset.session;
  const control = canvas.dataset.control;
  if (!profile || !session || !control) return;
  const key = `${profile}:${session}`;
  if (socket && socketKey === key && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ control, event }));
    return;
  }
  httpQueue = httpQueue.then(async () => {
    if (canvas !== screen() || control !== canvas.dataset.control) return;
    const response = await fetch("/api/input", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Browsa": "operator" },
      body: JSON.stringify({ name: profile, control, event }),
      signal: AbortSignal.timeout(4000),
    });
    if (response.status === 200) {
      const payload = await response.json() as { clipboard?: unknown };
      if (typeof payload.clipboard === "string" && payload.clipboard) {
        void navigator.clipboard?.writeText(payload.clipboard).catch(() => {});
      }
      return;
    }
    if (response.status !== 204) throw new Error();
  }).catch(() => { canvas.blur(); });
}

function sendTextChunks(canvas: HTMLCanvasElement, value: string) {
  const chunkSize = 65536;
  for (let offset = 0; offset < value.length; offset += chunkSize) {
    sendInput(canvas, { type: "text", value: value.slice(offset, offset + chunkSize) });
  }
}

function point(canvas: HTMLCanvasElement, event: MouseEvent) {
  const box = canvas.getBoundingClientRect();
  const x = Math.floor(1280 * (event.clientX - box.left) / box.width);
  const y = Math.floor(720 * (event.clientY - box.top) / box.height);
  return {
    x: Math.max(0, Math.min(1279, Number.isFinite(x) ? x : 0)),
    y: Math.max(0, Math.min(719, Number.isFinite(y) ? y : 0)),
  };
}

function mouseButton(button: number) {
  return button === 2 ? "right" : button === 1 ? "middle" : "left";
}

let pointerDown = false;
let activeButton: "left" | "middle" | "right" = "left";
let activeClickCount = 1;
let lastClickAt = 0;
let lastClickX = 0;
let lastClickY = 0;
let lastClickButton: "left" | "middle" | "right" = "left";
let lastMoveAt = 0;
let pendingMove: { canvas: HTMLCanvasElement; x: number; y: number } | undefined;
let moveTimer: number | undefined;

function cancelPendingMove() {
  if (moveTimer !== undefined) {
    clearTimeout(moveTimer);
    moveTimer = undefined;
  }
  pendingMove = undefined;
}

function flushMove() {
  moveTimer = undefined;
  const item = pendingMove;
  pendingMove = undefined;
  if (!item || item.canvas !== screen() || !item.canvas.dataset.control) return;
  lastMoveAt = performance.now();
  sendInput(item.canvas, { type: "move", x: item.x, y: item.y });
}

document.addEventListener("pointerdown", event => {
  const canvas = screen();
  if (!canvas?.dataset.control || event.target !== canvas) return;
  cancelPendingMove();
  canvas.focus({ preventScroll: true });
  const pos = point(canvas, event);
  const button = mouseButton(event.button);
  const now = performance.now();
  if (now - lastClickAt < 450 && button === lastClickButton && Math.hypot(pos.x - lastClickX, pos.y - lastClickY) <= 8) {
    activeClickCount = Math.min(3, activeClickCount + 1);
  } else {
    activeClickCount = 1;
  }
  lastClickAt = now;
  lastClickX = pos.x;
  lastClickY = pos.y;
  lastClickButton = button;
  activeButton = button;
  pointerDown = true;
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch {
    pointerDown = true;
  }
  sendInput(canvas, { type: "down", ...pos, button, clickCount: activeClickCount });
});

document.addEventListener("pointerup", event => {
  const canvas = screen();
  cancelPendingMove();
  if (!pointerDown || !canvas?.dataset.control) {
    pointerDown = false;
    return;
  }
  pointerDown = false;
  try {
    canvas.releasePointerCapture(event.pointerId);
  } catch {
    pointerDown = false;
  }
  const button = mouseButton(event.button);
  sendInput(canvas, { type: "up", ...point(canvas, event), button, clickCount: activeClickCount });
});

document.addEventListener("pointercancel", event => {
  const canvas = screen();
  cancelPendingMove();
  if (!pointerDown) return;
  pointerDown = false;
  if (canvas?.dataset.control) {
    sendInput(canvas, { type: "up", ...point(canvas, event), button: activeButton, clickCount: activeClickCount });
  }
});

document.addEventListener("pointermove", event => {
  const canvas = screen();
  if (!canvas?.dataset.control || (event.target !== canvas && !pointerDown)) return;
  const pos = point(canvas, event);
  const interval = pointerDown ? 32 : 60;
  const now = performance.now();
  if (now - lastMoveAt >= interval) {
    cancelPendingMove();
    lastMoveAt = now;
    sendInput(canvas, { type: "move", x: pos.x, y: pos.y });
    return;
  }
  pendingMove = { canvas, x: pos.x, y: pos.y };
  if (moveTimer === undefined) {
    moveTimer = window.setTimeout(flushMove, interval - (now - lastMoveAt));
  }
});

document.addEventListener("contextmenu", event => {
  const canvas = screen();
  if (canvas?.dataset.control && event.target === canvas) event.preventDefault();
});

let wheelDx = 0;
let wheelDy = 0;
let wheelPoint = { x: 640, y: 360 };
let wheelTimer: number | undefined;

document.addEventListener("wheel", event => {
  const canvas = screen();
  if (!canvas?.dataset.control || event.target !== canvas || event.ctrlKey) return;
  event.preventDefault();
  const scale = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 600 : 1;
  wheelDx += event.deltaX * scale;
  wheelDy += event.deltaY * scale;
  wheelPoint = point(canvas, event);
  if (wheelTimer !== undefined) return;
  wheelTimer = window.setTimeout(() => {
    wheelTimer = undefined;
    const active = screen();
    const dx = Math.max(-2000, Math.min(2000, Math.round(wheelDx)));
    const dy = Math.max(-2000, Math.min(2000, Math.round(wheelDy)));
    wheelDx = 0;
    wheelDy = 0;
    if (!active?.dataset.control || (!dx && !dy)) return;
    sendInput(active, { type: "scroll", ...wheelPoint, dx, dy });
  }, 40);
}, { passive: false });

let lastPasteAt = 0;

document.addEventListener("paste", event => {
  const canvas = screen();
  if (!canvas?.dataset.control || document.activeElement !== canvas) return;
  const text = event.clipboardData?.getData("text/plain");
  if (!text) return;
  event.preventDefault();
  lastPasteAt = Date.now();
  sendTextChunks(canvas, text);
});

document.addEventListener("keydown", event => {
  const canvas = screen();
  if (!canvas?.dataset.control || event.target !== canvas) return;
  if (event.key === "Escape") {
    canvas.blur();
    return;
  }
  if (event.isComposing) return;
  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey) {
    const lower = event.key.toLowerCase();
    if (lower === "v" && !event.shiftKey) {
      const triggeredAt = Date.now();
      window.setTimeout(() => {
        if (lastPasteAt >= triggeredAt) return;
        const active = screen();
        if (!active?.dataset.control || document.activeElement !== active) return;
        void navigator.clipboard?.readText().then(text => {
          if (text && screen() === active && active.dataset.control) sendTextChunks(active, text);
        }).catch(() => {});
      }, 40);
      return;
    }
    if (lower === "a" && !event.shiftKey) {
      event.preventDefault();
      sendInput(canvas, { type: "key", value: "Control+a" });
      return;
    }
    if (lower === "c" && !event.shiftKey) {
      event.preventDefault();
      sendInput(canvas, { type: "key", value: "Control+c" });
      return;
    }
    if (lower === "x" && !event.shiftKey) {
      event.preventDefault();
      sendInput(canvas, { type: "key", value: "Control+x" });
      return;
    }
    if (lower === "z") {
      event.preventDefault();
      sendInput(canvas, { type: "key", value: event.shiftKey ? "Control+Shift+z" : "Control+z" });
      return;
    }
    if (lower === "y" && !event.shiftKey) {
      event.preventDefault();
      sendInput(canvas, { type: "key", value: "Control+Shift+z" });
      return;
    }
    return;
  }
  if (event.altKey) return;
  const value = event.shiftKey && event.key === "Tab" ? "Shift+Tab" : event.key;
  if (value.length === 1) {
    event.preventDefault();
    sendInput(canvas, { type: "text", value });
    return;
  }
  if (!/^(Backspace|Delete|Tab|Shift\+Tab|Enter|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|PageUp|PageDown)$/.test(value)) return;
  event.preventDefault();
  sendInput(canvas, { type: "key", value });
});
