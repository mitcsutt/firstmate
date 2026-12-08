// Where firstmate lives and how its key=value records read. Reads nothing by itself.

import { home, props } from "herdr";

// The firstmate checkout: the block's `root` prop (wiring.json), else ~/firstmate.
export const FM_ROOT = () => {
  const root = props()?.root;
  return typeof root === "string" && root ? root.replace(/^~(?=\/|$)/, home()).replace(/\/+$/, "") : `${home()}/firstmate`;
};

export function parseKv(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}
