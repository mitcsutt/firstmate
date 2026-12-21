// Where firstmate lives. Reads nothing by itself.

import { home, props } from "herdr";

// The firstmate checkout: the block's `root` prop (wiring.json), else ~/firstmate.
export const FM_ROOT = () => {
  const root = props()?.root;
  return typeof root === "string" && root ? root.replace(/^~(?=\/|$)/, home()).replace(/\/+$/, "") : `${home()}/firstmate`;
};

