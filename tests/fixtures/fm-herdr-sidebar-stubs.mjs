// Stands in for Herdr's `gpui-kit`, `gpui-base` and `herdr` modules in tests/fm-herdr-sidebar.test.sh.
// Elements keep only their children, so `lines` gives the text a view shows, in order.

const element = () => {
  const kids = [];
  const self = new Proxy({}, {
    get(_o, key) {
      if (key === "kids") return kids;
      if (key === "child") return (c) => (kids.push(c), self);
      if (key === "children") return (cs) => (kids.push(...cs), self);
      if (key === "when") return (on, then) => (on ? then(self) : self);
      return () => self;
    },
  });
  return self;
};

export const lines = (node) => (typeof node === "object" ? node.kids.flatMap(lines) : [String(node)]).filter(Boolean);

export const div = element;
export const v_flex = element;
export const h_flex = element;

export const terminals = () => JSON.parse(process.env.TERMINALS || "[]");
export const panes = () => [];
export const props = () => null;
export const home = () => "/example/alice";
export const window = () => ({ active: true });
export const run = () => {};
export const notify = () => {};
export const playSound = () => {};
export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
