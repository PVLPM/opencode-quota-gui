import { createRenderer } from "solid-js/universal";

/**
 * The in-memory renderer the render tests run the real components on
 * (design spec §10 "States").
 *
 * The SSR harness can only ever see one snapshot, so it cannot catch a section
 * that renders once and then stops following its payload. `solid-js/universal`
 * lets the real components run on the real reactive runtime while the output
 * stays plain objects, so a test can change a payload and assert what the
 * section renders *next* — no browser and no DOM package needed.
 */

export interface TestNode {
  kind: "element" | "text";
  tag: string;
  props: Record<string, unknown>;
  text: string;
  parent: TestNode | undefined;
  children: TestNode[];
  /** The DOM's `tagName`; shipped controls read it to tell a button from a box. */
  readonly tagName: string;
  /** Zero-size layout stubs: a control that measures itself gets a headless answer. */
  offsetLeft: number;
  offsetWidth: number;
  offsetParent: TestNode | null;
  getBoundingClientRect: () => {
    left: number;
    top: number;
    bottom: number;
    width: number;
    height: number;
  };
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): void };
  setPointerCapture(id: number): void;
  hasPointerCapture(id: number): boolean;
  releasePointerCapture(id: number): void;
  focus(): void;
  closest(selector: string): TestNode | null;
  scrollTop: number;
}

function elementNode(tag: string): TestNode {
  const node: TestNode = {
    kind: "element",
    tag,
    props: {},
    text: "",
    parent: undefined,
    children: [],
    get tagName() {
      return tag;
    },
    offsetLeft: 0,
    offsetWidth: 0,
    offsetParent: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 90, width: 400, height: 90 }),
    ...domMechanics(),
  };
  // Attribute-presence selectors only; the home composition handoff marker
  // uses `[data-composition-target]` on rows and the chart hit surface.
  node.closest = (selector: string): TestNode | null => {
    if (!selector.startsWith("[") || !selector.endsWith("]")) return null;
    const attribute = selector.slice(1, -1);
    let current: TestNode | undefined = node;
    while (current !== undefined) {
      if (current.props[attribute] !== undefined) return current;
      current = current.parent;
    }
    return null;
  };
  return node;
}

function textNode(value: string): TestNode {
  return {
    kind: "text",
    tag: "",
    props: {},
    text: value,
    parent: undefined,
    children: [],
    get tagName() {
      return "";
    },
    offsetLeft: 0,
    offsetWidth: 0,
    offsetParent: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 90, width: 400, height: 90 }),
    ...domMechanics(),
  };
}

/** Only the narrow DOM surface used by Settings' pointer sorter. */
function domMechanics() {
  const pointers = new Set<number>();
  const styles = new Map<string, string>();
  return {
    style: {
      setProperty: (name: string, value: string) => {
        styles.set(name, value);
      },
      removeProperty: (name: string) => {
        styles.delete(name);
      },
    },
    setPointerCapture: (id: number) => {
      pointers.add(id);
    },
    hasPointerCapture: (id: number) => pointers.has(id),
    releasePointerCapture: (id: number) => {
      pointers.delete(id);
    },
    focus: () => {},
    closest: (_selector: string): TestNode | null => null,
    scrollTop: 0,
  };
}

const renderer = createRenderer<TestNode>({
  createElement: (tag) => elementNode(tag),
  createTextNode: (value) => textNode(value),
  isTextNode: (node) => node.kind === "text",
  replaceText: (node, value) => {
    node.text = value;
  },
  insertNode: (parent, node, anchor) => {
    if (node.parent) {
      const previous = node.parent.children.indexOf(node);
      if (previous >= 0) node.parent.children.splice(previous, 1);
    }
    node.parent = parent;
    const index = anchor === undefined ? -1 : parent.children.indexOf(anchor);
    if (index < 0) parent.children.push(node);
    else parent.children.splice(index, 0, node);
  },
  removeNode: (parent, node) => {
    const index = parent.children.indexOf(node);
    if (index >= 0) parent.children.splice(index, 1);
    if (node.parent === parent) node.parent = undefined;
  },
  setProperty: (node, name, value) => {
    node.props[name] = value;
  },
  getParentNode: (node) => node.parent,
  getFirstChild: (node) => node.children[0],
  getNextSibling: (node) => {
    const parent = node.parent;
    if (parent === undefined) return undefined;
    const index = parent.children.indexOf(node);
    return index < 0 ? undefined : parent.children[index + 1];
  },
});

/** A fresh root node; the rendered tree hangs off its `children`. */
export function createTestRoot(): TestNode {
  return elementNode("root");
}

/**
 * The surface the universally-compiled components import from this module
 * (`generate: "universal"` + this file as `moduleName`).
 */
export const {
  effect,
  memo,
  createComponent,
  createElement,
  createTextNode,
  insert,
  insertNode,
  setProp,
  spread,
  mergeProps,
  use,
} = renderer;

/**
 * Mounts `code` under `root`; the returned disposer tears the reactive tree
 * down. Compiled JSX hands over a single node or a list of them, and the
 * renderer inserts either.
 */
export const mountTestTree = renderer.render as (code: () => unknown, root: TestNode) => () => void;

/** Everything a reader would see, in document order. */
export function textOf(node: TestNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map((child) => textOf(child)).join("");
}

/** Every rendered node with the given tag, in document order. */
export function elementsNamed(node: TestNode, tag: string): TestNode[] {
  const found = node.kind === "element" && node.tag === tag ? [node] : [];
  for (const child of node.children) found.push(...elementsNamed(child, tag));
  return found;
}

/**
 * The event object a test passes to a listener: only the fields the rig's
 * components actually read, so a click can arrive as `{}` and a typing event
 * carries the field's next value.
 */
export interface TestEvent {
  readonly currentTarget?: {
    readonly value?: string;
    readonly checked?: boolean;
    /** DOM traversal a row's drag-select guard reads from its click event. */
    closest?: (selector: string) => { contains(node: unknown): boolean } | null;
  };
  /** Focus or pointer event targets inside these controls hand off composition. */
  readonly relatedTarget?: unknown;
  readonly target?: { checked: boolean };
  readonly stopPropagation?: () => void;
  readonly defaultPrevented?: boolean;
  /** Mouse clicks carry a count; 0 means a keyboard-activated click. */
  readonly detail?: number;
  /** Keyboard events: the grip's Alt+Arrow reorder reads `key` and `altKey`. */
  readonly key?: string;
  readonly altKey?: boolean;
  readonly pointerId?: number;
  readonly button?: number;
  readonly isPrimary?: boolean;
  readonly clientX?: number;
  readonly clientY?: number;
  /** Drag events: `dataTransfer` may be a stub; `preventDefault` is a no-op. */
  readonly preventDefault?: () => void;
  readonly dataTransfer?: {
    setData(type: string, value: string): void;
    getData(type: string): string;
    dropEffect: string;
    effectAllowed: string;
  };
}

/** A listener a compiled component attached to a node. */
export type TestListener = (event: TestEvent) => void;

/**
 * The event listener compiled code attached under `name`, if the node has one.
 *
 * `props` mirrors a DOM property bag, so a value only counts as a listener once
 * it has been checked callable; this is the rig's one place that reads
 * callbacks out of that bag for the tests that interact with a field.
 */
export function listenerOf(node: TestNode, name: string): TestListener | undefined {
  const value = node.props[name];
  // SAFETY: the `instanceof` check establishes the value is callable, and the
  // Solid compiler stores exactly the listener a component wrote under `on…`;
  // the parameter type only describes the event object the caller passes.
  return value instanceof Function ? (value as TestListener) : undefined;
}
