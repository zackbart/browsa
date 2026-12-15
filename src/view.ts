type Node = {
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

const controls = new Set([
  "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch",
  "tab", "textbox", "treeitem",
]);

function* rows(nodes: (Node | string)[]): Generator<Node> {
  for (const node of nodes) {
    if (typeof node === "string") yield { role: "text", text: node };
    else {
      if (node.role !== "generic" || node.name || node.text || !node.children || node.cursor) yield node;
      if (node.children) yield* rows(node.children);
    }
  }
}

function describe(node: Node) {
  const text = ["textbox", "searchbox", "combobox"].includes(node.role) ? "" : node.text;
  const label = [node.name, text].filter(Boolean).join(" ").replace(/\s+/g, " ");
  return [
    node.role, label.length > 300 ? label.slice(0, 299) + "…" : label,
    node.disabled && "disabled", node.checked !== undefined && `checked=${node.checked}`,
    node.expanded !== undefined && `expanded=${node.expanded}`, node.selected && "selected",
  ].filter(Boolean).join(" ");
}

export class View {
  #last: Map<string, { id: string; description: string }> | undefined;
  readonly refs = new Map<string, string>();

  reset() {
    this.refs.clear();
    this.#last = undefined;
  }

  render(tree: unknown, generation: number, mode: "full" | "controls" | "changes", offset: number) {
    const current = new Map<string, { id: string; description: string }>();
    const page = [];
    let length = 0;
    let index = 0;
    let nextOffset: number | undefined;
    for (const node of rows(tree as Node[])) {
      if (mode === "controls" && !controls.has(node.role) && node.cursor !== "pointer") continue;
      if (index++ < offset) continue;
      const id = `${generation}.${index}`;
      const description = describe(node);
      const line = node.ref ? `${id} ${description}` : description;
      length += line.length + 1;
      if (length > 3200) {
        nextOffset = index - 1;
        break;
      }
      const key = node.ref ?? `text-${index}`;
      page.push({ key, description, line, id, ref: node.ref });
    }
    const previous = mode === "changes" && !offset && !nextOffset ? this.#last : undefined;
    const lines: string[] = [];
    for (const row of page) {
      const prior = previous?.get(row.key);
      const unchanged = prior?.description === row.description;
      const id = unchanged ? prior.id : row.id;
      current.set(row.key, { id, description: row.description });
      if (row.ref) this.refs.set(id, row.ref);
      if (!unchanged) lines.push(row.line);
    }
    this.#last = mode !== "controls" && !offset && !nextOffset ? current : undefined;
    const removed = previous && [...previous.keys()].filter(key => !current.has(key)).length;
    return {
      view: lines.join("\n"),
      mode: previous ? "changes" : mode === "controls" ? "controls" : "full",
      removed: removed || undefined,
      nextOffset,
    };
  }
}
