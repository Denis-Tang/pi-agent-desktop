import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import postcss from "postcss";
import ts from "typescript";

const repo = new URL("../", import.meta.url);
const motionProperty = /^(?:(?:-webkit-)?(?:animation|transition)(?:-timing-function)?|scroll-behavior)$/i;
const time = /^[+-]?(?:\d*\.)?\d+(?:ms|s)$/i;
const isZero = (value) => time.test(value) && parseFloat(value) === 0;
const scrollFade = ".session-tree-scroll, .sidebar-files-scroll, .markdown-table-wrap";
const joins = (selectors) => postcss.list.comma(selectors).join(", ");

function nonlinear(value, variables, seen = new Set()) {
  const timing = value.trim().toLowerCase();
  if (/^ease(?:-in|-out|-in-out)?$/.test(timing)) return true;
  const bezier = /^cubic-bezier\(([^()]+)\)$/.exec(timing);
  if (bezier) {
    const parts = postcss.list.comma(bezier[1]);
    if (parts.length !== 4 || parts.some((part) => !part || !Number.isFinite(Number(part)))) return false;
    const [x1, y1, x2, y2] = parts.map(Number);
    return x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1 && (x1 !== y1 || x2 !== y2);
  }
  const variable = /^var\((--[\w-]+)(?:,\s*(.*))?\)$/.exec(timing);
  if (!variable || seen.has(variable[1])) return false;
  const [, name, fallback] = variable;
  const values = [...(variables.get(name) ?? []), ...(fallback ? [fallback] : [])];
  return values.length > 0 && values.every((entry) => nonlinear(entry, variables, new Set([...seen, name])));
}

function easingViolations(property, value, variables) {
  return postcss.list.comma(value).filter((item) => {
    if (property.endsWith("timing-function")) return !nonlinear(item, variables) && !/^(?:initial|unset)$/.test(item);
    // CSS shorthand defaults to `ease`, unlike Web Animations. Zero-duration
    // discrete changes (e.g. delayed visibility) have no interpolated motion.
    const parts = postcss.list.space(item);
    const duration = parts.find((part) => time.test(part) || isDurationToken(part, variables));
    if (duration && isZero(duration)) return false;
    return parts.some((part) => {
      if (/^(?:linear|step-start|step-end|inherit|revert(?:-layer)?|(?:linear|steps|cubic-bezier)\()/i.test(part)) {
        return !nonlinear(part, variables);
      }
      // The only opaque shorthand fragments in app code are duration and
      // easing tokens. Reject unknown fragments instead of assuming `ease`.
      if (part.startsWith("var(")) return !isDurationToken(part, variables) && !nonlinear(part, variables);
      return false;
    });
  });
}

function isDurationToken(part, variables) {
  const name = /^var\((--[\w-]+)\)$/.exec(part)?.[1];
  return name && variables.get(name)?.every((entry) => time.test(entry));
}

function scanCss(css, variables, skip = () => false) {
  const issues = [];
  css.walkDecls(motionProperty, (decl) => {
    if (skip(decl)) return;
    if (decl.prop.toLowerCase() === "scroll-behavior") {
      const media = decl.parent.parent;
      if (!/^(auto|initial|unset)$/i.test(decl.value) &&
          !(media?.name === "media" && media.params === "(prefers-reduced-motion: no-preference)")) {
        issues.push(`${decl.source.start.line}: put smooth scrolling inside prefers-reduced-motion: no-preference`);
      }
      return;
    }
    for (const value of easingViolations(decl.prop, decl.value, variables)) {
      issues.push(`${decl.source.start.line}: ${decl.prop}: ${value}`);
    }
  });
  return issues;
}

const camelProperty = (key) => key.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`);
const literal = (node) => node && (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) ? node.text : undefined;
const templateText = (node) => ts.isTemplateExpression(node)
  ? [node.head.text, ...node.templateSpans.map(({ literal: segment }) => segment.text)].join("1")
  : literal(node);
const propertyName = (node) => node && (ts.isIdentifier(node) ? node.text : literal(node));

function scanJs(source, variables, scanEmbedded = true) {
  const issues = [];
  const constants = new Map();
  function collect(node) {
    if (ts.isVariableDeclaration(node) && node.parent.flags & ts.NodeFlags.Const && ts.isIdentifier(node.name)) {
      constants.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  const report = (node, message) => issues.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${message}`);
  function resolve(node, seen = new Set()) {
    if (!node) return node;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return resolve(node.expression, seen);
    if (ts.isIdentifier(node) && constants.has(node.text) && !seen.has(node.text)) {
      return resolve(constants.get(node.text), new Set([...seen, node.text]));
    }
    return node;
  }
  function evaluate(node) {
    const value = resolve(node);
    if (value && ts.isConditionalExpression(value)) return [...evaluate(value.whenTrue), ...evaluate(value.whenFalse)];
    if (value && ts.isTemplateExpression(value)) {
      return value.templateSpans.reduce((prefixes, span) => prefixes.flatMap((prefix) => evaluate(span.expression).map((entry) => (
        prefix === undefined || entry === undefined ? undefined : prefix + entry + span.literal.text
      ))), [value.head.text]);
    }
    return [literal(value)];
  }
  function checkTiming(property, valueNode) {
    if (property === "behavior" || property === "scroll-behavior") {
      const value = resolve(valueNode);
      if (value && ts.isCallExpression(value) && value.expression.getText(source) === "motionScrollBehavior") return;
      if (evaluate(value).some((entry) => !["auto", "instant"].includes(entry))) {
        report(valueNode, "use motionScrollBehavior() for smooth scrolling");
      }
      return;
    }
    for (const value of evaluate(valueNode)) {
      if (value === undefined) {
        if (valueNode.getText(source) !== "undefined") report(valueNode, `${property}: use a statically checkable easing value`);
      } else {
        for (const result of easingViolations(property, value, variables)) report(valueNode, `${property}: ${result}`);
      }
    }
  }
  function checkWaapi(node, optionsNode) {
    const options = resolve(optionsNode);
    const fields = options && ts.isObjectLiteralExpression(options) ? options.properties : [];
    const field = (name) => [...fields].reverse().find((prop) => propertyName(prop.name) === name);
    const valueOf = (prop) => prop && (ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer);
    if (literal(options) === "0" || literal(resolve(valueOf(field("duration")))) === "0") return;
    const easing = evaluate(valueOf(field("easing")));
    if (fields.some(ts.isSpreadAssignment) || easing.some((value) => value === undefined || !nonlinear(value, variables))) {
      report(node, "Web Animations needs explicit nonlinear easing (default is linear)");
    }
  }
  function visit(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const { expression, arguments: args } = node;
      const name = ts.isPropertyAccessExpression(expression) ? expression.name.text
        : ts.isElementAccessExpression(expression) ? literal(expression.argumentExpression)
        : ts.isIdentifier(expression) ? expression.text : undefined;
      if (name === "animate" || name === "KeyframeEffect") checkWaapi(node, args?.[name === "animate" ? 1 : 2]);
      if (name === "updateTiming") checkWaapi(node, args?.[0]);
      if (name === "setProperty" && motionProperty.test(literal(args?.[0]) ?? "") && args?.[1]) checkTiming(literal(args[0]), args[1]);
    }
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const property = camelProperty(propertyName(node.name) ?? "");
      if (motionProperty.test(property) || property === "behavior") checkTiming(property, ts.isPropertyAssignment(node) ? node.initializer : node.name);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const key = ts.isPropertyAccessExpression(node.left) ? node.left.name.text
        : ts.isElementAccessExpression(node.left) ? literal(node.left.argumentExpression) : undefined;
      const property = camelProperty(key ?? "");
      if (motionProperty.test(property) || property === "behavior") checkTiming(property, node.right);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const value = templateText(node);
      if (/(?:^|[\s:])!?(?:ease-linear|animate-spin)!?(?=$|\s)/.test(value)) report(node, "linear Tailwind motion utility");
      for (const match of value.matchAll(/\b(animate|transition|ease)-\[((?:[^\[\]]|\[[^\]]*\])*)\]|\[((?:animation|transition)(?:-timing-function)?):([^\[\]]+)\]/g)) {
        const prop = match[3] ?? { animate: "animation", transition: "transition", ease: "transition-timing-function" }[match[1]];
        for (const result of easingViolations(prop, (match[4] ?? match[2]).replaceAll("_", " "), variables)) report(node, `${prop}: ${result}`);
      }
      for (const match of value.matchAll(/(?:^|\s)((?:[\w-]+:)*)!?(?:scroll-smooth|\[scroll-behavior:smooth\])!?(?=$|\s)/g)) {
        if (!match[1].split(":").includes("motion-safe")) report(node, "unguarded smooth scrolling utility");
      }
      if (scanEmbedded && /\b(?:(?:animation|transition)(?:-timing-function)?|scroll-behavior)\s*:/.test(value) && /^\s*(?:[.#:@]|<style\b)/.test(value)) {
        const css = value.replace(/^\s*<style[^>]*>|<\/style>\s*$/g, "");
        for (const issue of scanCss(postcss.parse(css), variables)) report(node, `embedded CSS ${issue}`);
      }
      if (scanEmbedded && /\.\s*(?:animate|updateTiming|scrollTo|scrollBy|scrollIntoView|scroll)\s*\(|\bnew KeyframeEffect\(/.test(value)) {
        const embedded = ts.createSourceFile("embedded.js", value, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        for (const issue of scanJs(embedded, variables, false)) report(node, `embedded script ${issue}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return issues;
}

async function sourcePaths(dir) {
  const entries = await readdir(new URL(`${dir}/`, repo), { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory() && !["node_modules", "preview-runtime", "vendor", "icons"].includes(entry.name)) return sourcePaths(path);
    return entry.isFile() && /\.(?:[cm]?js|jsx|[cm]?ts|tsx|css|html|svg|rs)$/.test(entry.name) && !/\.(?:test\.|d\.ts$)/.test(entry.name) ? [path] : [];
  }))).flat();
}

test("desktop source uses nonlinear motion (including CSS, inline styles, WAAPI and standalone entries)", async () => {
  const dirs = ["app", "components", "hooks", "lib", "desktop", "public", "relay-shell", "src-tauri/src"];
  const paths = (await Promise.all(dirs.map(sourcePaths))).flat().sort();
  const files = new Map(await Promise.all(paths.map(async (path) => [path, await readFile(new URL(path, repo), "utf8")])));
  const sheets = new Map([...files].filter(([path]) => path.endsWith(".css")).map(([path, css]) => [path, postcss.parse(css)]));
  const variables = new Map();
  for (const sheet of sheets.values()) sheet.walkDecls(/^--/, (decl) => {
    if (!variables.has(decl.prop)) variables.set(decl.prop, []);
    variables.get(decl.prop).push(decl.value.trim());
  });
  const isScrollFade = (decl) => decl.prop === "animation-timing-function"
    && joins(decl.parent.selector ?? "") === scrollFade
    && decl.parent.parent.type === "atrule" && decl.parent.parent.name === "supports"
    && decl.parent.parent.params === "(animation-timeline: scroll())";
  let overridesScrollFade = false;
  sheets.get("app/native-theme.css").walkDecls("animation-timing-function", (decl) => {
    if (isScrollFade(decl) && !easingViolations(decl.prop, decl.value, variables).length) overridesScrollFade = true;
  });
  for (const path of ["app/layout.tsx", "app/global-error.tsx"]) {
    const imports = [...files.get(path).matchAll(/^import "\.\/(globals|settings|native-theme)\.css";/gm)].map((match) => match[1]);
    assert.deepEqual(imports, path === "app/layout.tsx" ? ["globals", "settings", "native-theme"] : ["globals", "native-theme"]);
  }
  const issues = [];
  for (const [path, source] of files) {
    const add = (found) => issues.push(...found.map((issue) => `${path}:${issue}`));
    if (sheets.has(path)) {
      add(scanCss(sheets.get(path), variables, (decl) => path === "app/globals.css" && overridesScrollFade && isScrollFade(decl) && decl.value === "linear"));
    } else if (/\.(?:html|svg)$/.test(path)) {
      for (const [, style] of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) add(scanCss(postcss.parse(style), variables));
      for (const [, doubleQuoted, singleQuoted] of source.matchAll(/\bstyle=(?:"([^"]*)"|'([^']*)')/gi)) {
        add(scanCss(postcss.parse(doubleQuoted ?? singleQuoted), variables));
      }
      for (const [, script] of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        add(scanJs(ts.createSourceFile(`${path}.js`, script, ts.ScriptTarget.Latest, true), variables));
      }
      if (/<animate(?:Motion|Transform)?\b/i.test(source)) add(["use a nonlinear CSS animation instead of SMIL"]);
    } else if (path.endsWith(".rs")) {
      // Tauri initialization scripts are Rust raw strings, separate from the
      // React bundle. Check authored JS animation calls in those strings too.
      for (const [, , script] of source.matchAll(/\br(#+)"([\s\S]*?)"\1/g)) {
        if (/\.\s*(?:animate|updateTiming)\s*\(|\bnew KeyframeEffect\(/.test(script)) {
          add(scanJs(ts.createSourceFile(`${path}.js`, script, ts.ScriptTarget.Latest, true), variables));
        }
      }
    } else {
      add(scanJs(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true), variables));
    }
  }
  assert.equal(issues.length, 0, issues.join("\n"));
});

test("smooth scrolling needs a motion preference check even through scroll options and CSS", () => {
  const css = postcss.parse(`
.bad { scroll-behavior: smooth; }
@media (prefers-reduced-motion: no-preference) { .ok { scroll-behavior: smooth; } }`);
  assert.equal(scanCss(css, new Map()).length, 1);
  const js = ts.createSourceFile("scroll.tsx", `
const behavior = "smooth";
el.scrollBy({ behavior });
el.scrollIntoView({ behavior: "smooth" });
el.scrollTo({ behavior: flag ? "smooth" : "auto" });
el.style.scrollBehavior = "smooth";
options.behavior = "smooth";
const classes = "motion-safe:scroll-smooth scroll-smooth";
el.scrollTo({ behavior: "instant" });
el.scrollIntoView({ behavior: motionScrollBehavior() });`, ts.ScriptTarget.Latest, true);
  assert.equal(scanJs(js, new Map()).length, 6);
});

test("scroll decisions follow preference changes without changing instant or streaming scrolls", async (t) => {
  const { motionScrollBehavior } = await createJiti(import.meta.url).import("../hooks/motion.ts");
  const media = { matches: false };
  globalThis.window = { matchMedia: (query) => {
    assert.equal(query, "(prefers-reduced-motion: reduce)");
    return media;
  } };
  t.after(() => { delete globalThis.window; });
  for (const reduced of [false, true, false]) {
    media.matches = reduced;
    assert.equal(motionScrollBehavior(), reduced ? "instant" : "smooth");
    assert.equal(motionScrollBehavior("smooth"), reduced ? "instant" : "smooth");
    assert.equal(motionScrollBehavior("auto"), "auto");
    assert.equal(motionScrollBehavior("instant"), "instant");
  }
});

test("motion gate rejects linear CSS, aliases, utility classes and default WAAPI without blocking eased motion", () => {
  const variables = new Map([["--ease-native", ["cubic-bezier(.2, .75, .25, 1)"]], ["--bad", ["linear"]], ["--dur-fast", ["120ms"]]]);
  const css = postcss.parse(`
.bad { animation: spin .8s linear infinite; transition: transform .2s cubic-bezier(.3, .3, .7, .7); }
.alias { animation-timing-function: var(--bad); }
.delayed { transition: opacity var(--dur-fast) linear 0s; }
@keyframes bad { from { animation-timing-function: linear; } }
.good { animation: spin .8s var(--ease-native) infinite; transition: opacity .12s, visibility 0s linear .12s; }`);
  assert.equal(scanCss(css, variables).length, 5);
  const js = ts.createSourceFile("motion.tsx", `
const bad = { transition: "opacity 0.2s linear" };
el.style.animationTimingFunction = "linear";
el.style["transition"] = "opacity .2s linear";
el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 2500 });
new KeyframeEffect(el, [], { duration: 220, easing: "linear" });
const utilities = <div className="hover:ease-linear animate-[pulse_1.5s_linear_infinite] [transition-timing-function:linear]" />;
const badCurve = "linear";
const interpolated = { transition: \`opacity 120ms \${badCurve}\` };
const injected = \`el.animate([], 250);\`;
const good = { transition: "opacity 0.2s ease-out" };
const easing = "ease-out";
el.animate([], { duration: 200, easing });
const allowed = <div className="animate-[pulse_1.5s_infinite]" />;`, ts.ScriptTarget.Latest, true);
  assert.equal(scanJs(js, variables).length, 10);
});
