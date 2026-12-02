#!/usr/bin/env node
/**
 * Static check that every internal API call in the frontend resolves to a real
 * route handler, and that the HTTP method it uses is one the handler exports.
 *
 *   node scripts/check-api-contracts.mjs [--json]
 *
 * The scan is AST-based, so a URL assembled from a template literal, a local
 * `const` or a local helper (`agentStatusUrl`, `getFileApiUrl`, …) still
 * resolves. Dynamic segments become `*` and match `[param]` / `[...path]`
 * folders, so `${encodeURIComponent(id)}` is checked against the route shape
 * rather than a literal string.
 *
 * `docs/feature-map.json` is validated too: it is the machine-readable index of
 * which routes, components and deterministic test commands belong to a feature.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const FRONTEND_DIRS = ["components", "hooks", "lib"];
/** Next.js pages and layouts call routes too; route handlers themselves are not call sites. */
export const APP_DIR = "app";
const APP_EXCLUDED_SEGMENT = "api";
const DYNAMIC = "\u0000";

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, out);
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) out.push(path);
  }
  return out;
}

export function frontendFiles(root = ROOT) {
  const files = FRONTEND_DIRS.flatMap((dir) => walkFiles(join(root, dir)));
  const appDir = join(root, APP_DIR);
  files.push(...walkFiles(appDir).filter((file) => relative(appDir, file).split(sep)[0] !== APP_EXCLUDED_SEGMENT));
  return files.sort();
}

export function collectRoutes(apiDir = join(ROOT, "app", "api")) {
  const routes = [];
  for (const file of walkFiles(apiDir).filter((path) => path.endsWith("route.ts"))) {
    const segments = relative(apiDir, file).split(sep).slice(0, -1);
    const exported = readFileSync(file, "utf8")
      .match(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g) ?? [];
    const methods = [...new Set(exported.map((line) => line.split(/\s+/).pop()))].sort();
    routes.push({ file, path: "/api" + (segments.length ? "/" + segments.join("/") : ""), segments, methods });
  }
  return routes.sort((a, b) => a.path.localeCompare(b.path));
}

export function routeMatches(segments, routeSegments) {
  for (let index = 0; index < routeSegments.length; index += 1) {
    const routeSegment = routeSegments[index];
    if (routeSegment.startsWith("[...")) return index < segments.length;
    if (index >= segments.length) return false;
    if (routeSegment.startsWith("[") && routeSegment.endsWith("]")) continue;
    const segment = segments[index];
    if (!segmentMatches(segment, routeSegment)) return false;
  }
  return segments.length === routeSegments.length;
}

function segmentMatches(segment, routeSegment) {
  if (segment === "*") return true;
  if (segment.endsWith("*")) return routeSegment.startsWith(segment.slice(0, -1));
  return segment === routeSegment;
}

/**
 * Next.js precedence for one position: static (3) > `[param]` (2) > catch-all
 * (0). A concrete URL segment is only captured by a parameter route when no
 * static route serves it, which `findRoutes` enforces.
 */
function segmentRank(routeSegment) {
  if (routeSegment.startsWith("[...")) return 0;
  if (routeSegment.startsWith("[") && routeSegment.endsWith("]")) return 2;
  return 3;
}

function urlSegmentIsDynamic(segment) {
  return segment === "*" || segment.endsWith("*");
}

/**
 * Whether `a` wins over `b` by Next.js precedence: the first position where
 * they differ decides, left to right. With a concrete URL segment the higher
 * rank always wins. With a `${…}` segment the value is unknown, so static and
 * `[param]` stay alternatives (the static route answers only when the value
 * happens to be its literal) and neither prunes a catch-all that every other
 * value falls through to — except `[param]`, which does cover every one-segment
 * value unless a static literal later in `a` can still miss.
 */
function dominatesRoute(a, b, segments) {
  const length = Math.min(a.segments.length, b.segments.length);
  for (let index = 0; index < length; index += 1) {
    const rankA = segmentRank(a.segments[index]);
    const rankB = segmentRank(b.segments[index]);
    if (rankA === rankB) continue;
    // A static literal later in `a` may miss a later dynamic URL segment, and
    // Next.js then falls through to `b` (`/api/[id]/special` cannot serve
    // `/api/abc/other`, so `/api/[...path]` still has to answer).
    const laterStaticCanMiss = a.segments.slice(index + 1).some((segment, offset) => (
      index + 1 + offset < segments.length
      && segmentRank(segment) === 3
      && urlSegmentIsDynamic(segments[index + 1 + offset])
    ));
    if (!urlSegmentIsDynamic(segments[index])) return rankA > rankB && !laterStaticCanMiss;
    // The runtime value is unknown: a static route answers only for its own
    // literal, so it never hides the route every other value falls through to.
    if (rankA === 3) return false;
    // `[param]` beats a catch-all here only while `a` has no static literal
    // left that a later dynamic URL segment might miss.
    if (rankA === 2 && rankB === 0) return !laterStaticCanMiss;
    return false;
  }
  return false;
}

function compareRouteRank(a, b) {
  const length = Math.max(a.segments.length, b.segments.length);
  for (let index = 0; index < length; index += 1) {
    const rankA = index < a.segments.length ? segmentRank(a.segments[index]) : 0;
    const rankB = index < b.segments.length ? segmentRank(b.segments[index]) : 0;
    if (rankA !== rankB) return rankB - rankA;
  }
  return a.path.localeCompare(b.path);
}

/**
 * Segments of a URL pattern: `${…}` becomes `*` (any segment) or `prefix*`
 * (a partially interpolated segment), and the query string is dropped.
 */
export function urlSegments(pattern) {
  const path = pattern.split(/[?#]/)[0];
  if (path !== "/api" && !path.startsWith("/api/")) return null;
  return path
    .split("/")
    .filter(Boolean)
    .slice(1)
    .map((segment) => (segment.includes(DYNAMIC) ? `${segment.split(DYNAMIC)[0]}*` : segment));
}

/**
 * Every route that can serve this URL, most specific first. A concrete segment
 * (`GET /api/sessions/delete`) resolves to the static route only — the App
 * Router never falls through to `/api/sessions/[id]`, so its missing method is
 * a real mismatch. A `${…}` segment matches both shapes.
 */
export function findRoutes(segments, routes) {
  const matches = routes.filter((route) => routeMatches(segments, route.segments));
  return matches
    .filter((route) => !matches.some((other) => other !== route && dominatesRoute(other, route, segments)))
    .sort(compareRouteRank);
}

function describePattern(pattern) {
  return pattern.split(DYNAMIC).join("*");
}

function isApiText(text) {
  return text.startsWith("/api");
}

/** Index of the file's local constants and functions, for resolving URL helpers. */
function localBindings(sourceFile) {
  const values = new Map();
  const functions = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      values.set(node.name.text, node.initializer);
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        functions.set(node.name.text, node.initializer);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      functions.set(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { values, functions };
}

function returnExpression(fn) {
  if (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) {
    if (!ts.isBlock(fn.body)) return fn.body;
    const returns = [];
    const visit = (node) => {
      if (ts.isReturnStatement(node) && node.expression) returns.push(node.expression);
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return returns[0] ?? null;
  }
  return null;
}

/** Renders a URL expression as a pattern string, or null when it is not statically known. */
function resolvePattern(node, bindings, depth = 0) {
  if (!node || depth > 6) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      text += DYNAMIC + span.literal.text;
    }
    return text;
  }
  if (ts.isParenthesizedExpression(node)) return resolvePattern(node.expression, bindings, depth + 1);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolvePattern(node.left, bindings, depth + 1);
    if (left === null) return null;
    const right = resolvePattern(node.right, bindings, depth + 1) ?? DYNAMIC;
    return left + right;
  }
  if (ts.isIdentifier(node)) {
    if (bindings.values.has(node.text)) return resolvePattern(bindings.values.get(node.text), bindings, depth + 1);
    if (bindings.functions.has(node.text)) return resolvePattern(returnExpression(bindings.functions.get(node.text)), bindings, depth + 1);
    return null;
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const fn = bindings.functions.get(node.expression.text);
    if (fn) return resolvePattern(returnExpression(fn), bindings, depth + 1);
  }
  return null;
}

/**
 * The HTTP method an options object asks for. Options that are a variable, a
 * helper parameter or an object holding `{ ...init, method }` resolve too, so a
 * `fetch(url, requestOptions)` helper is not silently assumed to be a GET.
 */
function methodOf(init, bindings, depth = 0) {
  return explicitMethodOf(init, bindings, depth) ?? "GET";
}

const isFetchCallee = (expression) => {
  const text = expression.getText();
  return text === "fetch" || text === "window.fetch" || text === "globalThis.fetch";
};

const FETCH_TYPE_NAMES = new Set(["fetch", "window.fetch", "globalThis.fetch"]);

/**
 * A type annotation that promises a fetch: `typeof fetch`, `typeof
 * window.fetch`, a `FetchLike`-style local alias of either, and a union that
 * only adds `undefined`. A function type counts only when it takes
 * `RequestInit` as a second parameter (`(input: string, init?: RequestInit) =>
 * …`), so an alias narrowed to the response shape still counts while an
 * ordinary UI callback that happens to return `Response` stays out. What a
 * function type *returns* is deliberately ignored: `() => typeof fetch` and
 * `() => (input: string, init?: RequestInit) => …` are factories that build a
 * fetch, and calling one does not perform a request.
 */
function annotationIsFetch(type, typeAliases, depth = 0) {
  if (!type || depth > 6) return false;
  if (ts.isParenthesizedTypeNode(type) || ts.isTypeOperatorNode(type)) return annotationIsFetch(type.type, typeAliases, depth + 1);
  if (ts.isTypeQueryNode(type)) return FETCH_TYPE_NAMES.has(type.exprName.getText());
  if (ts.isUnionTypeNode(type)) {
    const named = type.types.filter((part) => part.kind !== ts.SyntaxKind.UndefinedKeyword);
    return named.length === 1 && annotationIsFetch(named[0], typeAliases, depth + 1);
  }
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    return annotationIsFetch(typeAliases.get(type.typeName.text), typeAliases, depth + 1);
  }
  if (ts.isFunctionTypeNode(type)) {
    const parameters = type.parameters ?? [];
    if (parameters.length < 2) return false;
    // `init?: RequestInit` (with or without `undefined` in a union).
    return parameters.slice(1).some((parameter) => (
      parameter.type && typeNodeReferencesName(parameter.type, "RequestInit")
    ));
  }
  return false;
}

/** Whether any type node in `type` names `name` (`Response`, `RequestInit`, `Pick<Response, …>`). */
function typeNodeReferencesName(type, name, depth = 0) {
  if (!type || depth > 6) return false;
  if (ts.isTypeReferenceNode(type) && type.typeName.getText() === name) return true;
  let found = false;
  ts.forEachChild(type, (child) => {
    if (!found && ts.isTypeNode(child)) found = typeNodeReferencesName(child, name, depth + 1);
  });
  return found;
}

/**
 * Every identifier in the file through which a fetch is reachable: the global
 * itself, a local alias of it (`const request = fetch`), and a parameter that
 * is typed or defaulted to one (`fetchImpl: typeof fetch = fetch`, the shape
 * `lib/session-reference.ts` injects for tests). Calls through those names are
 * real HTTP fetches, so they carry a method instead of a `"?"` reference.
 */
function fetchLikeNames(sourceFile) {
  const names = new Set(["fetch", "window.fetch", "globalThis.fetch"]);
  const initializers = new Map();
  const annotations = new Map();
  const typeAliases = new Map();
  const visit = (node) => {
    if (ts.isTypeAliasDeclaration(node)) typeAliases.set(node.name.text, node.type);
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      if (node.initializer) initializers.set(node.name.text, node.initializer);
      if (node.type) annotations.set(node.name.text, node.type);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const isFetchExpression = (node, depth = 0) => {
    if (!node || depth > 6) return false;
    if (ts.isParenthesizedExpression(node)) return isFetchExpression(node.expression, depth + 1);
    // `options.fetcher ?? fetch` / `injected || window.fetch`.
    if (ts.isBinaryExpression(node)
      && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return isFetchExpression(node.left, depth + 1) || isFetchExpression(node.right, depth + 1);
    }
    if (isFetchCallee(node)) return true;
    if (ts.isIdentifier(node) && initializers.has(node.text)) return isFetchExpression(initializers.get(node.text), depth + 1);
    // `(input, init) => fetch(input, init)` used as a default: a fetch forwarder.
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      return fetchWrapperFor(node, (call) => ts.isCallExpression(call) && isFetchCallee(call.expression)) !== null;
    }
    return false;
  };

  for (const [name, initializer] of initializers) {
    if (isFetchExpression(initializer)) names.add(name);
  }
  for (const [name, annotation] of annotations) {
    if (annotationIsFetch(annotation, typeAliases)) names.add(name);
  }
  return names;
}

/**
 * A local helper that forwards its parameters to `fetch` (`const request =
 * (input, init) => fetch(input, init)`), including the spread form
 * (`fetch(path, { ...options, signal })`). Calls to it are fetch calls, so the
 * method in their options object has to be checked against the route.
 *
 * The descriptor is portable across files: `initIndex` is the parameter index
 * of the caller's options object, `method` a method literal written inside the
 * wrapper's own options object, and `methodOverridable` whether a spread of the
 * caller's options comes after that literal and therefore wins.
 */
function fetchWrapperFor(fn, isFetchCall, methodAt) {
  if (!fn || !fn.body) return null;
  const params = (fn.parameters ?? []).map((parameter) => (ts.isIdentifier(parameter.name) ? parameter.name.text : null));
  if (params.length === 0 || params[0] === null) return null;
  let wrapper = null;
  const visit = (node) => {
    if (wrapper) return;
    if (isFetchCall(node)) {
      const url = node.arguments[0];
      if (url && ts.isIdentifier(url) && url.text === params[0]) {
        wrapper = wrapperDescriptor(node.arguments[1], params, methodAt);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return wrapper;
}

/** How one forwarded options argument maps onto the caller's arguments. */
function wrapperDescriptor(init, params, methodAt) {
  if (!init) return { initIndex: -1, method: null, methodOverridable: false };
  if (ts.isIdentifier(init)) {
    const index = params.indexOf(init.text);
    return { initIndex: index > 0 ? index : -1, method: null, methodOverridable: false };
  }
  if (!ts.isObjectLiteralExpression(init)) return null;
  let initIndex = -1;
  let method = null;
  // Positions decide precedence, as in JavaScript: only a spread of the
  // caller's options written after the final `method:` can override it.
  let methodIndex = -1;
  let spreadIndex = -1;
  init.properties.forEach((property, index) => {
    if (ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression)) {
      const parameter = params.indexOf(property.expression.text);
      if (parameter > 0) {
        initIndex = parameter;
        spreadIndex = index;
      }
      return;
    }
    if (ts.isPropertyAssignment(property) && property.name.getText() === "method") {
      method = stringMethodOf(property.initializer);
      methodIndex = index;
    }
  });
  if (initIndex === -1) {
    // No forwarding: the wrapper fixes its own options, method included.
    const fixed = methodAt ? methodAt(init) : null;
    return { initIndex: -1, method: method ?? fixed, methodOverridable: false };
  }
  return { initIndex, method, methodOverridable: methodIndex >= 0 && spreadIndex > methodIndex };
}

function stringMethodOf(value) {
  if (!value) return null;
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text.toUpperCase();
  return null;
}

/**
 * The method a caller's options object names, or null when it names none — so
 * a wrapper's own fixed method still applies to `wrapper(url, { headers })`.
 * Object-literal order decides, as it does at runtime: a later spread or a
 * later `method:` overwrites what came before it.
 */
function explicitMethodOf(init, bindings, depth = 0) {
  if (!init || depth > 6) return null;
  if (ts.isParenthesizedExpression(init)) return explicitMethodOf(init.expression, bindings, depth + 1);
  if (ts.isIdentifier(init)) {
    const value = bindings.values.get(init.text);
    return value ? explicitMethodOf(value, bindings, depth + 1) : null;
  }
  if (!ts.isObjectLiteralExpression(init)) return null;
  let resolved = null;
  for (const property of init.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = explicitMethodOf(property.expression, bindings, depth + 1);
      if (spread !== null) resolved = spread;
      continue;
    }
    if (ts.isPropertyAssignment(property) && property.name.getText() === "method") {
      const method = stringMethodOf(property.initializer) ?? (() => {
        const pattern = resolvePattern(property.initializer, bindings);
        return pattern ? pattern.toUpperCase() : null;
      })();
      if (method !== null) resolved = method;
    }
  }
  return resolved;
}

const sameWrapper = (left, right) => left.initIndex === right.initIndex
  && left.method === right.method && left.methodOverridable === right.methodOverridable;

const calleeName = (expression) => (ts.isPropertyAccessExpression(expression) ? expression.name.text : expression.getText());

/**
 * Every wrapper in one file, including wrappers that forward through another
 * local wrapper (`const b = (url, init) => a(url, init)`), resolved in passes
 * until no new one appears.
 */
function localFetchWrappers(bindings, fetchNames, methodAt) {
  const wrappers = new Map();
  const isFetchCall = (node) => ts.isCallExpression(node)
    && (fetchNames.has(node.expression.getText()) || wrappers.has(calleeName(node.expression)));
  for (let pass = 0; pass <= 4; pass += 1) {
    let changed = false;
    for (const [name, fn] of bindings.functions) {
      const wrapper = fetchWrapperFor(fn, isFetchCall, methodAt);
      if (!wrapper) continue;
      const previous = wrappers.get(name);
      if (previous && sameWrapper(previous, wrapper)) continue;
      wrappers.set(name, wrapper);
      changed = true;
    }
    if (!changed) break;
  }
  return wrappers;
}

/** Names a module exports directly (`export function`, `export const`, `export { name }`). */
function exportedNames(sourceFile) {
  const names = new Set();
  for (const statement of sourceFile.statements) {
    const isExported = ts.canHaveModifiers(statement)
      && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (isExported && ts.isFunctionDeclaration(statement) && statement.name) names.add(statement.name.text);
    if (isExported && ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
    }
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause
      && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
    }
  }
  return names;
}

/**
 * File → exported fetch wrappers, for the files being scanned. `scanFile` then
 * resolves an imported helper (`import { terminalRequest } from "@/lib/…"`) to
 * the same descriptor a local wrapper would get.
 */
export function collectFetchWrappers(files) {
  const index = new Map();
  for (const file of files) {
    const sourceFile = parseSource(file);
    const bindings = localBindings(sourceFile);
    const fetchNames = fetchLikeNames(sourceFile);
    const wrappers = localFetchWrappers(bindings, fetchNames, (init) => methodOf(init, bindings));
    if (wrappers.size === 0) continue;
    const exported = exportedNames(sourceFile);
    const kept = new Map([...wrappers].filter(([name]) => exported.has(name)));
    if (kept.size > 0) index.set(file, kept);
  }
  return index;
}

const toPosix = (path) => path.split(sep).join("/").replace(/\\/g, "/");

/** The scanned file an import specifier points at, or null for a package import. */
function resolveWrapperFile(fromFile, specifier, wrapperIndex) {
  let base;
  if (specifier.startsWith("@/")) base = specifier.slice(2);
  else if (specifier.startsWith("./") || specifier.startsWith("../")) base = toPosix(join(dirname(fromFile), specifier));
  else return null;
  const suffix = `/${toPosix(base).replace(/^\.\//, "")}`;
  for (const extension of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    for (const key of wrapperIndex.keys()) {
      const path = toPosix(key);
      if (path === toPosix(base) + extension || path.endsWith(suffix + extension)) return key;
    }
  }
  return null;
}

/** Wrappers this file imports, keyed by the local name it calls them by. */
function importedFetchWrappers(sourceFile, wrapperIndex) {
  const found = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const target = resolveWrapperFile(sourceFile.fileName, statement.moduleSpecifier.text, wrapperIndex);
    if (!target) continue;
    const exported = wrapperIndex.get(target);
    if (!exported) continue;
    const bindings = statement.importClause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        const wrapper = exported.get(imported);
        if (wrapper) found.set(element.name.text, wrapper);
      }
    } else if (ts.isNamespaceImport(bindings)) {
      for (const [name, wrapper] of exported) found.set(`${bindings.name.text}.${name}`, wrapper);
    }
  }
  return found;
}

/**
 * A component that fetches through one of its own props (`fetch(endpoint, …)`
 * in `ServerSwitchSettingRow`). Its call sites carry the URL and the component
 * carries the method, so `checkContracts` joins the two across files.
 */
function endpointPropsOf(fn, isFetchCall, methodAt) {
  const parameter = fn?.parameters?.[0];
  if (!parameter || !ts.isObjectBindingPattern(parameter.name)) return null;
  const names = new Set(parameter.name.elements.map((element) => element.name?.text).filter(Boolean));
  const props = new Map();
  const visit = (node) => {
    if (isFetchCall(node)) {
      const url = node.arguments[0];
      if (url && ts.isIdentifier(url) && names.has(url.text)) {
        const methods = props.get(url.text) ?? new Set();
        methods.add(methodAt(node.arguments[1]));
        props.set(url.text, methods);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body ?? fn);
  return props.size === 0 ? null : props;
}

const isEventSource = (node) => node.expression.getText() === "EventSource";

function parseSource(file) {
  const source = readFileSync(file, "utf8");
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/**
 * Component name → prop (`endpoint`) → methods it is fetched with, for every
 * component in the scanned files. A JSX call site then contributes one call per
 * method its component actually uses.
 */
export function collectEndpointProviders(files) {
  const providers = new Map();
  for (const file of files) {
    const sourceFile = parseSource(file);
    const bindings = localBindings(sourceFile);
    const fetchNames = fetchLikeNames(sourceFile);
    const isFetchCall = (node) => ts.isCallExpression(node) && fetchNames.has(node.expression.getText());
    const methodAt = (init) => methodOf(init, bindings);
    for (const [name, fn] of bindings.functions) {
      const props = endpointPropsOf(fn, isFetchCall, methodAt);
      if (!props) continue;
      const merged = providers.get(name) ?? new Map();
      for (const [prop, methods] of props) merged.set(prop, new Set([...(merged.get(prop) ?? []), ...methods]));
      providers.set(name, merged);
    }
  }
  return providers;
}

/**
 * Every internal API reference in one file: resolved calls with their method,
 * plus the raw `/api/…` literals that reach `fetch` through a helper parameter
 * (and therefore cannot be tied to a method statically).
 */
export function scanFile(file, { providers = new Map(), wrappers: wrapperIndex = new Map() } = {}) {
  const sourceFile = parseSource(file);
  const bindings = localBindings(sourceFile);
  const calls = [];
  const references = [];
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const fetchNames = fetchLikeNames(sourceFile);
  const isFetchCall = (node) => ts.isCallExpression(node) && fetchNames.has(node.expression.getText());
  const methodAt = (init) => methodOf(init, bindings);

  const wrappers = localFetchWrappers(bindings, fetchNames, methodAt);
  for (const [name, wrapper] of importedFetchWrappers(sourceFile, wrapperIndex)) wrappers.set(name, wrapper);

  const providersByName = providers instanceof Map
    ? providers
    : new Map(Object.entries(providers).map(([name, props]) => [name, new Map(Object.entries(props))]));

  /** `request(url, init)` / `request(url, { method: "PUT" })` in this file. */
  function wrapperCall(node) {
    if (!ts.isCallExpression(node)) return null;
    const calleeText = node.expression.getText();
    const wrapper = wrappers.get(calleeText) ?? (
      ts.isPropertyAccessExpression(node.expression) ? wrappers.get(node.expression.name.text) : undefined
    );
    if (!wrapper) return null;
    const [url, ...rest] = node.arguments;
    const init = wrapper.initIndex > 0 ? rest[wrapper.initIndex - 1] : undefined;
    const callerMethod = init ? explicitMethodOf(init, bindings) : null;
    // Precedence follows the wrapper's own object literal: a `method:` written
    // after the forwarding spread always wins, one written before it loses to
    // the caller's `method`, and a wrapper without a literal falls through to
    // its options object.
    let method;
    if (wrapper.method !== null && !wrapper.methodOverridable) method = wrapper.method;
    else if (wrapper.method !== null) method = callerMethod ?? wrapper.method;
    else method = callerMethod ?? (init ? methodAt(init) : "GET");
    return { pattern: resolvePattern(url, bindings), method };
  }

  const visit = (node) => {
    let handled = false;
    if (isFetchCall(node)) {
      const pattern = resolvePattern(node.arguments[0], bindings);
      const line = lineOf(node);
      if (pattern && isApiText(pattern)) {
        calls.push({ file, line, pattern, method: methodOf(node.arguments[1], bindings) });
        handled = true;
      } else if (!pattern) {
        references.push({ file, line, pattern: null, reason: "dynamic-url" });
        handled = true;
      }
    } else if (ts.isNewExpression(node) && isEventSource(node)) {
      const pattern = resolvePattern(node.arguments?.[0], bindings);
      if (pattern && isApiText(pattern)) {
        calls.push({ file, line: lineOf(node), pattern, method: "GET" });
        handled = true;
      }
    } else {
      const forwarded = wrapperCall(node);
      if (forwarded) {
        const line = lineOf(node);
        if (forwarded.pattern && isApiText(forwarded.pattern)) {
          calls.push({ file, line, pattern: forwarded.pattern, method: forwarded.method });
          handled = true;
        } else if (!forwarded.pattern) {
          references.push({ file, line, pattern: null, reason: "dynamic-url" });
          handled = true;
        }
      }
      // `<ServerSwitchSettingRow endpoint="/api/…" />`: the component owns the method.
      if (!handled && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))) {
        const props = providersByName.get(node.tagName.getText());
        for (const attribute of node.attributes.properties) {
          const prop = ts.isJsxAttribute(attribute) ? attribute.name.getText() : null;
          const methods = prop ? props?.get(prop) : null;
          if (!prop || !methods) continue;
          const initializer = attribute.initializer;
          const value = initializer && ts.isStringLiteral(initializer)
            ? initializer.text
            : initializer && ts.isJsxExpression(initializer) && initializer.expression
              ? resolvePattern(initializer.expression, bindings)
              : null;
          if (!value || !isApiText(value)) continue;
          for (const method of methods) calls.push({ file, line: lineOf(node), pattern: value, method });
          handled = true;
        }
      }
    }
    if (!handled) {
      const isPrefixCheck = ts.isCallExpression(node.parent ?? node)
        && ts.isPropertyAccessExpression(node.parent.expression)
        && ["startsWith", "endsWith", "includes", "indexOf"].includes(node.parent.expression.name.text);
      const pattern = !isPrefixCheck
        && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node))
        ? resolvePattern(node, bindings)
        : null;
      if (pattern && isApiText(pattern)) references.push({ file, line: lineOf(node), pattern });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return { calls, references };
}

export function checkContracts({ root = ROOT, routes = collectRoutes(join(root, "app", "api")), files } = {}) {
  const scanned = files ?? frontendFiles(root);
  const providers = collectEndpointProviders(scanned);
  const wrappers = collectFetchWrappers(scanned);
  const calls = [];
  const references = [];
  const dynamic = [];
  for (const file of scanned) {
    const result = scanFile(file, { providers, wrappers });
    calls.push(...result.calls);
    references.push(...result.references);
    for (const entry of result.references) {
      if (entry.pattern === null) dynamic.push(entry);
    }
  }

  const missing = [];
  const methodMismatches = [];

  for (const call of calls) {
    const segments = urlSegments(call.pattern);
    const candidates = segments ? findRoutes(segments, routes) : [];
    const url = describePattern(call.pattern);
    if (candidates.length === 0) {
      missing.push({ ...call, url });
      continue;
    }
    if (candidates.some((route) => route.methods.includes(call.method))) continue;
    methodMismatches.push({
      ...call,
      url,
      route: candidates[0].path,
      exported: [...new Set(candidates.flatMap((route) => route.methods))].sort(),
    });
  }

  const knownPatterns = new Set(calls.map((call) => call.pattern));
  for (const reference of references) {
    if (reference.pattern === null || knownPatterns.has(reference.pattern)) continue;
    const segments = urlSegments(reference.pattern);
    if (!segments) continue;
    if (findRoutes(segments, routes).length === 0) {
      missing.push({ ...reference, method: "?", url: describePattern(reference.pattern) });
    }
  }

  const deduped = (entries) => {
    const seen = new Map();
    for (const entry of entries) {
      const key = `${entry.file}:${entry.line}:${entry.url}:${entry.method}`;
      if (!seen.has(key)) seen.set(key, entry);
    }
    return [...seen.values()].map((entry) => ({
      ...entry,
      file: relative(root, entry.file).split(sep).join("/"),
    }));
  };

  return {
    ok: missing.length === 0 && methodMismatches.length === 0,
    callsChecked: calls.length,
    routes: routes.length,
    files: scanned.length,
    dynamicUrls: dynamic.length,
    missing: deduped(missing).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    methodMismatches: deduped(methodMismatches).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  };
}

/** Validates docs/feature-map.json: routes, components and test commands must exist. */
export function checkFeatureMap({ root = ROOT, routes = collectRoutes(join(root, "app", "api")), path = join(root, "docs", "feature-map.json") } = {}) {
  const problems = [];
  if (!existsSync(path)) return { ok: false, features: 0, problems: [`missing ${relative(root, path).split(sep).join("/")}`] };
  let map;
  try {
    map = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { ok: false, features: 0, problems: [`${relative(root, path)} is not valid JSON: ${error.message}`] };
  }

  const features = map.features ?? {};
  for (const [name, feature] of Object.entries(features)) {
    for (const route of feature.routes ?? []) {
      // `"GET,PUT /api/session-title/settings"` names every method the feature uses.
      const [methods, url] = route.includes(" ") ? [route.slice(0, route.lastIndexOf(" ")), route.slice(route.lastIndexOf(" ") + 1)] : ["GET", route];
      const segments = urlSegments(url);
      const candidates = segments ? findRoutes(segments, routes) : [];
      if (candidates.length === 0) {
        problems.push(`${name}: route ${route} has no app/api handler`);
        continue;
      }
      for (const method of methods.split(",").map((entry) => entry.trim().toUpperCase()).filter(Boolean)) {
        if (!candidates.some((candidate) => candidate.methods.includes(method))) {
          problems.push(`${name}: route ${route} does not export ${method}`);
        }
      }
    }
    for (const component of feature.components ?? []) {
      const absolute = join(root, component);
      if (!existsSync(absolute) || !statSync(absolute).isFile()) problems.push(`${name}: component ${component} does not exist`);
    }
    for (const command of feature.tests ?? []) {
      const paths = command.match(/[\w./-]+\.(?:test\.mjs|mjs)/g) ?? [];
      if (paths.length === 0) problems.push(`${name}: test command has no script path: ${command}`);
      for (const testPath of paths) {
        if (!existsSync(join(root, testPath))) problems.push(`${name}: test ${testPath} does not exist`);
      }
    }
  }

  return { ok: problems.length === 0, features: Object.keys(features).length, problems };
}

export function formatReport(report, featureReport) {
  const lines = [];
  lines.push(`API contract check: ${report.files} files, ${report.callsChecked} calls, ${report.routes} routes`);
  if (report.dynamicUrls) lines.push(`  ${report.dynamicUrls} call site(s) use a URL that is only known at runtime (skipped)`);
  for (const entry of report.missing) lines.push(`  MISSING ROUTE ${entry.file}:${entry.line} ${entry.method} ${entry.url}`);
  for (const entry of report.methodMismatches) {
    lines.push(`  METHOD ${entry.file}:${entry.line} ${entry.method} ${entry.url} — ${entry.route} exports ${entry.exported.join(", ")}`);
  }
  lines.push(`Feature map: ${featureReport.features} features`);
  for (const problem of featureReport.problems) lines.push(`  ${problem}`);
  lines.push(report.ok && featureReport.ok ? "OK" : "FAILED");
  return lines.join("\n");
}

const invokedDirectly = process.argv[1] && dirname(process.argv[1]) === dirname(fileURLToPath(import.meta.url))
  && process.argv[1].endsWith("check-api-contracts.mjs");

if (invokedDirectly) {
  const report = checkContracts();
  const featureReport = checkFeatureMap();
  const ok = report.ok && featureReport.ok;
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ok, contracts: report, featureMap: featureReport }, null, 2));
  } else {
    console.log(formatReport(report, featureReport));
  }
  process.exit(ok ? 0 : 1);
}
