import { assessPage, type Outcome, type Row, type SignalInput } from "./state.ts";

export type Node = {
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  children?: (Node | string)[];
  disabled?: boolean;
  checked?: boolean | "mixed";
  expanded?: boolean;
  selected?: boolean;
  cursor?: string;
};

export type ViewMode = "full" | "controls" | "changes";

export type PageMeta = {
  url: string;
  title: string;
};

export type SignalContext = Omit<SignalInput, "rows" | "url" | "title">;

const overlayRoles = new Set(["alert", "dialog", "alertdialog"]);
const alertRoles = new Set(["alert", "alertdialog"]);
const containerRoles = new Set([
  "navigation", "row", "cell", "listitem", "article", "list", "table", "feed", "grid", "menu", "menubar", "tablist",
]);

const controls = new Set([
  "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch",
  "tab", "textbox", "treeitem",
]);

const items = new Set(["row", "listitem", "article", "combobox"]);

const maskedInputRoles = new Set(["textbox", "searchbox", "spinbutton"]);

function labelFor(node: Node) {
  const text = ["textbox", "searchbox", "combobox", "spinbutton"].includes(node.role) ? "" : node.text;
  return [node.name, text].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function describe(node: Node, label: string) {
  return [
    node.role, label.length > 300 ? label.slice(0, 299) + "…" : label,
    node.disabled && "disabled", node.checked !== undefined && `checked=${node.checked}`,
    node.expanded !== undefined && `expanded=${node.expanded}`, node.selected && "selected",
  ].filter(Boolean).join(" ");
}

function hoistOverlays(nodes: (Node | string)[]) {
  const overlays: Node[] = [];
  function strip(items: (Node | string)[]): (Node | string)[] {
    const rest: (Node | string)[] = [];
    for (const node of items) {
      if (typeof node === "string") {
        rest.push(node);
        continue;
      }
      if (overlayRoles.has(node.role)) {
        overlays.push(node);
        continue;
      }
      rest.push(node.children?.length ? { ...node, children: strip(node.children) } : node);
    }
    return rest;
  }
  const rest = strip(nodes);
  return overlays.length ? [...overlays, ...rest] : rest;
}

function collect(
  nodes: (Node | string)[],
  out: Row[],
  nextGroup: { id: number },
  inItem: boolean,
  inAlert: boolean,
  inDialog: boolean,
  inContainer: boolean,
) {
  for (const node of nodes) {
    if (typeof node === "string") {
      const label = labelFor({ role: "text", text: node });
      const description = describe({ role: "text" }, label);
      if (description !== "text") {
        out.push({
          role: "text", label, description, ref: undefined, control: false,
          alert: inAlert, content: inContainer && !inAlert && !inDialog, group: undefined,
        });
      }
      continue;
    }
    const start = out.length;
    const control = controls.has(node.role) || node.cursor === "pointer";
    const isAlert = inAlert || alertRoles.has(node.role);
    const isDialog = inDialog || overlayRoles.has(node.role);
    const isContainer = (inContainer || containerRoles.has(node.role)) && !isAlert && !isDialog;
    const hasState = node.disabled !== undefined || node.checked !== undefined ||
      node.expanded !== undefined || node.selected !== undefined;
    if (control || hasState || node.name?.trim() || node.text?.trim()) {
      const label = labelFor(node);
      out.push({
        role: node.role, label, description: describe(node, label), ref: node.ref,
        control, alert: isAlert && !control, content: isContainer, group: undefined,
      });
    }
    const isItem = items.has(node.role);
    if (node.children && !maskedInputRoles.has(node.role)) {
      collect(node.children, out, nextGroup, inItem || isItem, isAlert, isDialog, isContainer);
    }
    const slice = out.slice(start);
    if (!slice.length || slice.some(row => row.group !== undefined)) continue;
    const card = !inItem && node.role === "generic" && slice.length >= 2 && slice.length <= 8 &&
      slice.some(row => row.control) && slice.some(row => !row.control);
    if ((isItem && slice.length <= 16) || card) {
      const group = ++nextGroup.id;
      for (let i = start; i < out.length; i++) out[i]!.group = group;
    }
  }
}

function filterRows(all: Row[], mode: ViewMode, find: string | undefined) {
  const terms = find?.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (value: string) => !terms?.length || terms.every(term => value.includes(term));
  let matched: Row[];
  if (!terms?.length) {
    matched = all;
  } else {
    matched = [];
    for (let i = 0; i < all.length; ) {
      const row = all[i]!;
      if (row.group === undefined) {
        if (matches(row.description.toLowerCase())) matched.push(row);
        i++;
        continue;
      }
      let end = i + 1;
      while (end < all.length && all[end]!.group === row.group) end++;
      const combined = all.slice(i, end).map(item => item.description.toLowerCase()).join("\n");
      if (matches(combined)) matched.push(...all.slice(i, end));
      i = end;
    }
  }
  return mode === "controls" ? matched.filter(row => row.control) : matched;
}

const DEFAULT_VIEW_CHARS = 3200;
const MIN_VIEW_CHARS = 1000;
const MAX_VIEW_CHARS = 24_000;

function viewLimit(maxChars: number) {
  return Number.isFinite(maxChars)
    ? Math.min(MAX_VIEW_CHARS, Math.max(MIN_VIEW_CHARS, Math.floor(maxChars)))
    : DEFAULT_VIEW_CHARS;
}

type StoredRow = { id: string | undefined; description: string };

export class View {
  #last: Map<string, StoredRow> | undefined;
  #lastFind: string | undefined;
  #lastMeta: PageMeta | undefined;
  #lastOutcome: string | undefined;
  readonly refs = new Map<string, string>();

  reset() {
    this.refs.clear();
    this.#last = undefined;
    this.#lastMeta = undefined;
    this.#lastOutcome = undefined;
  }

  render(
    tree: unknown,
    generation: number,
    mode: ViewMode,
    offset: number,
    find: string | undefined,
    meta: PageMeta,
    signals?: SignalContext,
    maxChars = DEFAULT_VIEW_CHARS,
  ) {
    const limit = viewLimit(maxChars);
    const all: Row[] = [];
    collect(hoistOverlays(tree as (Node | string)[]), all, { id: 0 }, false, false, false, false);
    const outcome: Outcome = assessPage({ rows: all, url: meta.url, title: meta.title, ...signals });
    const filtered = filterRows(all, mode, find);
    const serializedOutcome = JSON.stringify(outcome);

    const previous = mode === "changes" && offset === 0 && find === this.#lastFind ? this.#last : undefined;
    if (previous) {
      const nextLast = new Map<string, StoredRow>();
      const nextRefs = new Map<string, string>();
      const changedLines: string[] = [];
      let changedLength = 0;
      let overflow = false;
      for (let index = 0; index < filtered.length; index++) {
        const row = filtered[index]!;
        const key = row.ref ?? `text-${index + 1}`;
        const prior = previous.get(key);
        const unchanged = prior?.description === row.description;
        if (unchanged) {
          nextLast.set(key, { id: prior.id, description: row.description });
          if (prior.id && row.ref) nextRefs.set(prior.id, row.ref);
          continue;
        }
        const id = `${generation}.${index + 1}`;
        const line = row.ref ? `${id} ${row.description}` : row.description;
        changedLength += line.length + 1;
        if (changedLength > limit) {
          overflow = true;
          break;
        }
        changedLines.push(line);
        nextLast.set(key, { id, description: row.description });
        if (row.ref) nextRefs.set(id, row.ref);
      }
      if (!overflow) {
        this.refs.clear();
        for (const [id, rawRef] of nextRefs) this.refs.set(id, rawRef);
        const previousMeta = this.#lastMeta;
        const previousOutcome = this.#lastOutcome;
        const removed = [...previous.keys()].filter(key => !nextLast.has(key)).length;
        const omitOutcome = Boolean(!signals?.expect && !signals?.actionError && !signals?.truncated && previousOutcome === serializedOutcome);
        this.#lastFind = find;
        this.#last = nextLast;
        this.#lastMeta = meta;
        this.#lastOutcome = serializedOutcome;
        return {
          url: previousMeta?.url === meta.url ? undefined : meta.url,
          title: meta.title && previousMeta?.title !== meta.title ? meta.title : undefined,
          outcome: omitOutcome ? undefined : outcome,
          view: changedLines.join("\n"),
          mode: "changes" as const,
          removed: removed || undefined,
          nextOffset: undefined,
          total: find ? filtered.length : undefined,
        };
      }
    }

    const lines: string[] = [];
    const shownIds = new Map<number, string>();
    let length = 0;
    let nextOffset: number | undefined;
    for (let index = offset; index < filtered.length; index++) {
      const row = filtered[index]!;
      const id = `${generation}.${index + 1}`;
      const line = row.ref ? `${id} ${row.description}` : row.description;
      length += line.length + 1;
      if (length > limit) {
        nextOffset = index;
        break;
      }
      lines.push(line);
      shownIds.set(index, id);
      if (row.ref) this.refs.set(id, row.ref);
    }
    const partial = Boolean(offset || nextOffset || find);
    const store = mode !== "controls" && offset === 0;
    this.#lastFind = find;
    if (store) {
      const current = new Map<string, StoredRow>();
      for (let index = 0; index < filtered.length; index++) {
        const row = filtered[index]!;
        const key = row.ref ?? `text-${index + 1}`;
        current.set(key, { id: shownIds.get(index), description: row.description });
      }
      this.#last = current;
      this.#lastMeta = meta;
      this.#lastOutcome = serializedOutcome;
    } else {
      this.#last = undefined;
      this.#lastMeta = undefined;
      this.#lastOutcome = undefined;
    }
    return {
      url: meta.url,
      title: meta.title || undefined,
      outcome,
      view: lines.join("\n"),
      mode: mode === "controls" ? "controls" : "full",
      removed: undefined,
      nextOffset,
      total: partial ? filtered.length : undefined,
    };
  }
}
