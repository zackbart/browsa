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

type Row = {
  description: string;
  ref: string | undefined;
  control: boolean;
  group: number | undefined;
};

export type ViewMode = "full" | "controls" | "changes";

export type PageMeta = {
  url: string;
  title: string;
};

const controls = new Set([
  "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch",
  "tab", "textbox", "treeitem",
]);

const items = new Set(["row", "listitem", "article", "combobox"]);

function describe(node: Node) {
  const text = ["textbox", "searchbox", "combobox"].includes(node.role) ? "" : node.text;
  const label = [node.name, text].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return [
    node.role, label.length > 300 ? label.slice(0, 299) + "…" : label,
    node.disabled && "disabled", node.checked !== undefined && `checked=${node.checked}`,
    node.expanded !== undefined && `expanded=${node.expanded}`, node.selected && "selected",
  ].filter(Boolean).join(" ");
}

function collect(nodes: (Node | string)[], out: Row[], nextGroup: { id: number }, inItem: boolean) {
  for (const node of nodes) {
    if (typeof node === "string") {
      const description = describe({ role: "text", text: node });
      if (description !== "text") out.push({ description, ref: undefined, control: false, group: undefined });
      continue;
    }
    const start = out.length;
    const control = controls.has(node.role) || node.cursor === "pointer";
    const hasState = node.disabled !== undefined || node.checked !== undefined ||
      node.expanded !== undefined || node.selected !== undefined;
    if (control || hasState || node.name?.trim() || node.text?.trim()) {
      out.push({ description: describe(node), ref: node.ref, control, group: undefined });
    }
    const isItem = items.has(node.role);
    if (node.children) collect(node.children, out, nextGroup, inItem || isItem);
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
  #lastMeta: PageMeta | undefined;
  readonly refs = new Map<string, string>();

  reset() {
    this.refs.clear();
    this.#last = undefined;
    this.#lastMeta = undefined;
  }

  render(tree: unknown, generation: number, mode: ViewMode, offset: number, find: string | undefined, meta: PageMeta) {
    const all: Row[] = [];
    collect(tree as (Node | string)[], all, { id: 0 }, false);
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
    const previous = mode === "changes" && !partial ? this.#last : undefined;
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
    const store = mode !== "controls" && !partial;
    this.#last = store ? current : undefined;
    this.#lastMeta = store ? meta : undefined;
    const removed = previous && [...previous.keys()].filter(key => !current.has(key)).length;
    return {
      url: previousMeta?.url === meta.url ? undefined : meta.url,
      title: meta.title && previousMeta?.title !== meta.title ? meta.title : undefined,
      view: lines.join("\n"),
      mode: previous ? "changes" : mode === "controls" ? "controls" : "full",
      removed: removed || undefined,
      nextOffset,
      total: partial ? filtered.length : undefined,
    };
  }
}
