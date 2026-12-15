function screen() {
  return document.querySelector<HTMLImageElement>("#screen");
}

let last: string | undefined;
async function refresh() {
  const img = screen();
  const live = img && !document.hidden;
  try {
    if (!live) return;
    const params = new URLSearchParams({ name: img.dataset.profile!, session: img.dataset.session! });
    const response = await fetch("/api/frame?" + params, { signal: AbortSignal.timeout(4000) });
    if (!response.ok || response.headers.get("Content-Type") !== "image/jpeg") throw new Error();
    const blob = await response.blob();
    if (screen() !== img) return;
    if (last) URL.revokeObjectURL(last);
    img.src = last = URL.createObjectURL(blob);
  } catch {
    img?.removeAttribute("src");
  } finally {
    if (!live && last) { URL.revokeObjectURL(last); last = undefined; }
    setTimeout(refresh, live ? img.dataset.control ? 125 : 850 : 450);
  }
}
void refresh();

let queue = Promise.resolve();
function send(img: HTMLImageElement, event: object) {
  const { profile: name, control } = img.dataset;
  queue = queue.then(async () => {
    if (!control || img !== screen() || control !== img.dataset.control) return;
    const response = await fetch("/api/input", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Browsa": "operator" },
      body: JSON.stringify({ name, control, event }), signal: AbortSignal.timeout(4000),
    });
    if (response.status !== 204) throw new Error();
  }).catch(() => { img.blur(); img.alt = "Input paused. Check control and click the tab again."; });
}

function point(img: HTMLImageElement, event: MouseEvent) {
  const box = img.getBoundingClientRect();
  return { x: Math.floor(1280 * (event.clientX - box.left) / box.width), y: Math.floor(720 * (event.clientY - box.top) / box.height) };
}

document.addEventListener("click", event => {
  const img = screen();
  if (img?.dataset.control && event.target === img) {
    img.focus();
    send(img, { type: "click", ...point(img, event) });
  }
});

document.addEventListener("wheel", event => {
  const img = screen();
  if (!img?.dataset.control || event.target !== img || event.ctrlKey) return;
  event.preventDefault();
  send(img, { type: "scroll", ...point(img, event), dy: Math.min(2000, Math.max(-2000, event.deltaY)) });
}, { passive: false });

document.addEventListener("keydown", event => {
  const img = screen();
  if (!img?.dataset.control || event.target !== img) return;
  if (event.key === "Escape") { img.blur(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key === "a") {
    event.preventDefault();
    send(img, { type: "key", value: "Control+a" });
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const value = event.shiftKey && event.key === "Tab" ? "Shift+Tab" : event.key;
  if (value.length !== 1 && !/^(Backspace|Delete|Tab|Shift\+Tab|Enter|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End)$/.test(value)) return;
  event.preventDefault();
  send(img, { type: value.length === 1 ? "text" : "key", value });
});
