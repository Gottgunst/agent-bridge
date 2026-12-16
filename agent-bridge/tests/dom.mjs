// The part of the DOM that the panel page uses, written for Node: enough to run the page and to look at what it
// built. It parses the plain, well-formed markup the page writes itself; it is no browser and draws nothing.
const VOID = new Set(["meta", "br", "hr", "img", "input", "link"]);
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": "\u00a0" };
const decode = (text) => text.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (whole) => ENTITIES[whole]);
const kebab = (name) => String(name).replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());

export class Events {
  addEventListener(type, handler) {
    this.listeners ??= new Map();
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  // A listener sees the node it was registered on as `this`, and events travel up to the ancestors.
  dispatchEvent(event) {
    event.target ??= this;
    event.preventDefault ??= () => {};
    for (let node = this; node; node = node.parentNode ?? null) {
      for (const handler of node.listeners?.get(event.type) ?? []) handler.call(node, event);
    }
    return true;
  }
}

class Node extends Events {
  constructor() {
    super();
    this.parentNode = null;
    this.childNodes = [];
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get nextSibling() {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  append(node) {
    node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
  }

  insertBefore(node, reference) {
    node.remove();
    let index = reference ? this.childNodes.indexOf(reference) : this.childNodes.length;
    if (index < 0) index = this.childNodes.length;
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
  }

  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    for (const node of nodes) this.append(node);
  }

  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }

  replaceWith(node) {
    this.parentNode.insertBefore(node, this);
    this.remove();
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(text) {
    this.replaceChildren();
    if (text !== "") this.append(new Text(String(text)));
  }

  *descendants() {
    for (const child of this.childNodes) {
      yield child;
      yield* child.descendants();
    }
  }

  // Element children only, as an array.
  get children() {
    return this.childNodes.filter((node) => node instanceof Element);
  }

  // A search covers every descendant, as it does in a browser.
  querySelectorAll(selector) {
    return [...this.descendants()].filter((node) => node instanceof Element && node.matches(selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class Text extends Node {
  constructor(data) {
    super();
    this.data = data;
  }

  get textContent() {
    return this.data;
  }

  set textContent(text) {
    this.data = text;
  }
}

// Compound selectors only: a tag, an id, classes and [attribute] or [attribute="value"] parts.
function matches(element, selector) {
  const parts = selector.match(/^[a-z]+|#[\w-]+|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]/gi) ?? [];
  return (
    parts.length > 0 &&
    parts.every((part) => {
      if (part[0] === "#") return element.id === part.slice(1);
      if (part[0] === ".") return element.classList.contains(part.slice(1));
      if (part[0] === "[") {
        const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
        return element.attributes.has(name) && (value === undefined || element.attributes.get(name) === value);
      }
      return element.tagName === part.toUpperCase();
    })
  );
}

class ClassList {
  constructor(element) {
    this.element = element;
  }

  get names() {
    return (this.element.className || "").split(/\s+/).filter(Boolean);
  }

  add(...names) {
    this.element.className = [...new Set([...this.names, ...names])].join(" ");
  }

  remove(...names) {
    this.element.className = this.names.filter((name) => !names.includes(name)).join(" ");
  }

  contains(name) {
    return this.names.includes(name);
  }

  toggle(name, force) {
    const wanted = force === undefined ? !this.contains(name) : force;
    wanted ? this.add(name) : this.remove(name);
    return wanted;
  }
}

class Element extends Node {
  constructor(tagName) {
    super();
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.style = { values: new Map(), setProperty: (name, value) => this.style.values.set(name, value) };
  }

  get(name) {
    return this.attributes.get(name) ?? null;
  }

  set(name, value) {
    this.attributes.set(name, String(value));
  }

  setAttribute(name, value) {
    this.set(name, value);
  }

  getAttribute(name) {
    return this.get(name);
  }

  // Properties that mirror an attribute, the way the DOM has them.
  get className() {
    return this.get("class") ?? "";
  }

  set className(value) {
    this.set("class", value);
  }

  get id() {
    return this.get("id") ?? "";
  }

  set id(value) {
    this.set("id", value);
  }

  get title() {
    return this.get("title") ?? "";
  }

  set title(value) {
    this.set("title", value);
  }

  get lang() {
    return this.get("lang") ?? "";
  }

  set lang(value) {
    this.set("lang", value);
  }

  get hidden() {
    return this.attributes.has("hidden");
  }

  set hidden(value) {
    value ? this.set("hidden", "") : this.attributes.delete("hidden");
  }

  get disabled() {
    return this.attributes.has("disabled");
  }

  set disabled(value) {
    value ? this.set("disabled", "") : this.attributes.delete("disabled");
  }

  get classList() {
    return (this.classListObject ??= new ClassList(this));
  }

  // The <option> children of a <select>, in order.
  get options() {
    return this.childNodes.filter((node) => node instanceof Element && node.tagName === "OPTION");
  }

  // A select's value is its chosen option's; an option's own value falls back to its text.
  get value() {
    if (this.tagName === "SELECT") return this.options.find((option) => option.selected)?.value ?? "";
    return this.get("value") ?? this.textContent;
  }

  set value(next) {
    if (this.tagName !== "SELECT") {
      this.set("value", next);
      return;
    }
    for (const option of this.options) option.selected = option.value === next;
  }

  get selectedIndex() {
    return this.options.findIndex((option) => option.selected);
  }

  set selectedIndex(index) {
    this.options.forEach((option, at) => {
      option.selected = at === index;
    });
  }

  // The chosen mark of an <option>, as an attribute like any other.
  get selected() {
    return this.attributes.has("selected");
  }

  set selected(value) {
    value ? this.set("selected", "") : this.attributes.delete("selected");
  }

  get dataset() {
    const element = this;
    return (this.datasetObject ??= new Proxy(
      {},
      {
        get: (_, key) => element.get("data-" + kebab(key)) ?? undefined,
        set: (_, key, value) => {
          element.set("data-" + kebab(key), value);
          return true;
        },
      },
    ));
  }

  matches(selector) {
    return matches(this, selector);
  }

  closest(selector) {
    for (let node = this; node instanceof Element; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }

  set innerHTML(html) {
    this.replaceChildren();
    parse(html, this);
  }

  get innerHTML() {
    return this.textContent;
  }

  // The parsed children of a <template>.
  get content() {
    return { firstElementChild: this.children[0] ?? null };
  }
}

const TAG = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
// What these elements hold is text up to their closing tag, whatever looks like markup inside it.
const RAW_TEXT = new Set(["script", "style", "textarea", "title"]);

function parse(html, into) {
  const stack = [into];
  const lower = html.toLowerCase();
  TAG.lastIndex = 0;
  for (let match = TAG.exec(html); match; match = TAG.exec(html)) {
    const [, closing, opening, attributes, selfClosing, text] = match;
    if (text !== undefined) {
      // Whitespace between elements carries nothing here.
      if (text.trim()) stack.at(-1).append(new Text(decode(text)));
    } else if (opening) {
      const element = new Element(opening);
      for (const [, name, value] of attributes.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) element.set(name, decode(value ?? ""));
      stack.at(-1).append(element);
      const tag = opening.toLowerCase();
      if (RAW_TEXT.has(tag)) {
        const end = lower.indexOf("</" + tag, TAG.lastIndex);
        const stop = end < 0 ? html.length : end;
        element.append(new Text(html.slice(TAG.lastIndex, stop)));
        TAG.lastIndex = stop;
        stack.push(element);
      } else if (!selfClosing && !VOID.has(tag)) {
        stack.push(element);
      }
    } else if (closing) {
      while (stack.length > 1 && stack.pop().tagName !== closing.toUpperCase());
    }
  }
}

export class Document extends Events {
  constructor(html) {
    super();
    const root = new Element("#document");
    parse(html, root);
    this.documentElement = root.children.find((element) => element.tagName === "HTML") ?? new Element("html");
    this.body = this.documentElement.querySelector("body") ?? new Element("body");
    this.hidden = false;
  }

  get children() {
    return this.documentElement.children;
  }

  createElement(tagName) {
    return new Element(tagName);
  }

  getElementById(id) {
    return this.documentElement.querySelectorAll("#" + id)[0] ?? null;
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }
}

/** The script of the page, cut out of the file. */
export function inlineScript(html) {
  const opening = html.indexOf("<script>");
  const end = opening < 0 ? -1 : html.indexOf("</script>", opening);
  if (end < 0) throw new Error("the page has no inline script");
  return html.slice(opening + "<script>".length, end);
}
