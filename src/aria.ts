import type { Node } from "./view.ts";

const linePattern = /^( *)- ([\w-]+)(?: ("(?:[^"\\]|\\.)*"))?((?: \[[^\]]+\])*)(?::(?: (.*))?)?$/;
const inputs = new Set(["textbox", "combobox", "searchbox", "spinbutton"]);

export function ariaTree(value: string) {
  const root: Node[] = [];
  const overlays: Node[] = [];
  const stack: { depth: number; children: Node[] }[] = [{ depth: -1, children: root }];
  for (const line of value.split("\n")) {
    const match = linePattern.exec(line);
    if (!match) continue;
    const [, spaces, role, quoted, flags = "", text] = match;
    if (!role) continue;
    const depth = spaces!.length;
    while (stack.at(-1)!.depth >= depth) stack.pop();
    const node: Node = { role };
    if (quoted) {
      try {
        node.name = JSON.parse(quoted) as string;
      } catch {
        node.name = quoted.slice(1, -1);
      }
    }
    const ref = /\[ref=((?:f\d+)?a\d+)\]/.exec(flags)?.[1];
    if (ref) node.ref = ref;
    if (flags.includes("[cursor=pointer]")) node.cursor = "pointer";
    if (flags.includes("[disabled]")) node.disabled = true;
    if (flags.includes("[checked")) node.checked = flags.includes("[checked=mixed]") ? "mixed" : true;
    if (flags.includes("[expanded]")) node.expanded = true;
    if (flags.includes("[selected]")) node.selected = true;
    if (text && !inputs.has(role)) node.text = text;
    const children: Node[] = [];
    node.children = children;
    if (role === "alert" || role === "dialog" || role === "alertdialog") overlays.push(node);
    else stack.at(-1)!.children.push(node);
    stack.push({ depth, children });
  }
  return [...overlays, ...root];
}
