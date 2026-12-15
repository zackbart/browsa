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

const controls = new Set([
  "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch",
  "tab", "textbox", "treeitem",
]);

const items = new Set(["row", "listitem", "article", "combobox"]);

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

function collect(nodes: (Node | string)[], out: Row[], nextGroup: { id: number }, inItem: boolean, inAlert: boolean) {
  for (const node of nodes) {
    if (typeof node === "string") {
      const label = labelFor({ role: "text", text: node });
      const description = describe({ role: "text" }, label);
      if (description !== "text") out.push({ role: "text", label, description, ref: undefined, control: false, alert: inAlert, group: undefined });
      continue;
    }
    const start = out.length;
    const control = controls.has(node.role) || node.cursor === "pointer";
    const isAlert = inAlert || alertRoles.has(node.role);
    const hasState = node.disabled !== undefined || node.checked !== undefined ||
      node.expanded !== undefined || node.selected !== undefined;
    if (control || hasState || node.name?.trim() || node.text?.trim()) {
      const label = labelFor(node);
      out.push({ role: node.role, label, description: describe(node, label), ref: node.ref, control, alert: isAlert && !control, group: undefined });
    }
    const isItem = items.has(node.role);
    if (node.children) collect(node.children, out, nextGroup, inItem || isItem, isAlert);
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
  if (mode === "controls") {
    return all.filter(row => row.control && matches(row.description.toLowerCase()));
  }
  if (!terms?.length) return all;
  const matched: Row[] = [];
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
  return matched;
}

export class View {
  #last: Map<string, { id: string; description: string }> | undefined;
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

  render(tree: unknown, generation: number, mode: ViewMode, offset: number, find: string | undefined, meta: PageMeta, signals?: SignalContext) {
    const all: Row[] = [];
    collect(hoistOverlays(tree as (Node | string)[]), all, { id: 0 }, false, false);
    const outcome: Outcome = assessPage({ rows: all, url: meta.url, title: meta.title, ...signals });
    const filtered = filterRows(all, mode, find);
    const current = new Map<string, { id: string; description: string }>();
    const page: { key: string; description: string; line: string; id: string; ref: string | undefined }[] = [];
    let length = 0;
    let nextOffset: number | undefined;
    for (let index = offset; index < filtered.length; index++) {
      const row = filtered[index]!;
      const id = `${generation}.${index + 1}`;
      const line = row.ref ? `${id} ${row.description}` : row.description;
      length += line.length + 1;
      if (length > 3200) {
        nextOffset = index;
        break;
      }
      const key = row.ref ?? `text-${index + 1}`;
      page.push({ key, description: row.description, line, id, ref: row.ref });
    }
    const partial = Boolean(offset || nextOffset || find);
    const complete = !offset && !nextOffset;
    const previous = mode === "changes" && complete && find === this.#lastFind ? this.#last : undefined;
    const lines: string[] = [];
    for (const row of page) {
      const prior = previous?.get(row.key);
      const unchanged = prior?.description === row.description;
      const id = unchanged ? prior.id : row.id;
      current.set(row.key, { id, description: row.description });
      if (row.ref) this.refs.set(id, row.ref);
      if (!unchanged) lines.push(row.line);
    }
    const previousMeta = previous ? this.#lastMeta : undefined;
    const previousOutcome = previous ? this.#lastOutcome : undefined;
    const serializedOutcome = JSON.stringify(outcome);
    const store = mode !== "controls" && complete;
    this.#lastFind = find;
    this.#last = store ? current : undefined;
    this.#lastMeta = store ? meta : undefined;
    this.#lastOutcome = store ? serializedOutcome : undefined;
    const removed = previous && [...previous.keys()].filter(key => !current.has(key)).length;
    const omitOutcome = Boolean(previous && !signals?.expect && !signals?.actionError && previousOutcome === serializedOutcome);
    return {
      url: previousMeta?.url === meta.url ? undefined : meta.url,
      title: meta.title && previousMeta?.title !== meta.title ? meta.title : undefined,
      outcome: omitOutcome ? undefined : outcome,
      view: lines.join("\n"),
      mode: previous ? "changes" : mode === "controls" ? "controls" : "full",
      removed: removed || undefined,
      nextOffset,
      total: partial ? filtered.length : undefined,
    };
  }
}
