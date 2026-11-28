import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";

const desktopDir = fileURLToPath(new URL("../", import.meta.url));

// Bundle SettingRow with react-dom/server, then render rows to HTML.
async function loadRender(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "clipy-setting-row-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, "render.cjs");
  await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { SettingRow } from "./src/components/recorder/ui.tsx";
        export const render = (props) => renderToStaticMarkup(createElement(SettingRow, { title: "Title", ...props }));
      `,
      resolveDir: desktopDir,
      loader: "jsx",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    outfile,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return createRequire(import.meta.url)(outfile).render;
}

test("SettingRow is a named group only when it shows a control or a body", async (t) => {
  const render = await loadRender(t);
  const isGroup = (props) => render(props).includes('role="group"');

  assert.equal(isGroup({}), false, "no trailing, no children");
  assert.equal(isGroup({ trailing: "On" }), true, "a trailing control");
  assert.equal(isGroup({ children: "Body" }), true, "a body");
  // `{cond && <X />}` passes false (or null) when the condition is off: the
  // row renders nothing in that slot, so it is not a group either.
  assert.equal(isGroup({ children: false }), false, "children={false}");
  assert.equal(isGroup({ children: null }), false, "children={null}");
  assert.equal(isGroup({ trailing: false }), false, "trailing={false}");
  assert.equal(isGroup({ trailing: null, children: false }), false, "both off");
});
