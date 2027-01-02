// S6-b-1b (docs/modules/S6.md, b-1 design (10)): F2-1 reads a server code file with the TypeScript compiler's parser,
// never with patterns. Regex, template and string literals, comments, line ends and escapes are the parser's, so no
// text of the app can make a scan misread where code begins or ends. Nothing is type-checked and nothing is run.
import { builtinModules } from "node:module";
import ts from "typescript";

/** What the parser found in one file: each finding's rule, and the module names it loads (string literals only). */
export interface JsRead { findings: string[]; modules: string[] }

/** The runtime's own objects (b-1 design (6) v2). */
const RUNTIME = new Set(["process", "module", "require", "exports", "globalThis", "global", "self"]);
/** Clients that reach the network past `safeFetch`. */
const RAW = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]);
/**
 * b-1b design (13), Codex PR593-r3: the one list of raw-client packages. It is `floorCheck`'s own (the "HTTP client package"
 * rule of `scripts/template/floor-check.mjs`), and a test pins that the two are equal, so no reader keeps a shorter one.
 */
export const CLIENT_PACKAGES: readonly string[] = ["axios", "undici", "got", "node-fetch", "superagent", "needle", "ky", "cross-fetch", "isomorphic-fetch", "ws"];
const CLIENTS = new Set(CLIENT_PACKAGES);
/** Whether a module name, as the parser or `JSON.parse` decoded it, names a client package or one of its files. */
export const namesClientPackage = (name: string): boolean => CLIENTS.has(name.split("/")[0]!);
const NET_BUILTIN = /^(?:node:)?(?:http2|net|tls|dgram)(?:\/|$)|^(?:node:)?https?\//;
const NET = { test: (name: string): boolean => NET_BUILTIN.test(name) || namesClientPackage(name) };
/**
 * Pre-review of design (10): a list of forbidden built-ins misses some (`_http_client`, `node:dns`, `node:sqlite`'s
 * extensions, `node:module`, `wasi`), so server code may load only these built-ins; any other is `unreadable_code`.
 */
const SAFE_BUILTINS = new Set(["assert", "assert/strict", "buffer", "crypto", "events", "fs", "fs/promises", "os", "path", "path/posix", "querystring", "stream", "stream/promises", "string_decoder", "timers", "timers/promises", "url", "util", "zlib"]);
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
const isBuiltin = (name: string): boolean => name.startsWith("node:") || BUILTINS.has(name) || BUILTINS.has(name.split("/")[0]!);
/**
 * Codex PR598-r2/r3, b-1b design (15): S3's one serving exception, an allow-list of node shapes on the decoded module name.
 * Only `src/server.mjs` may load `node:http` (or `http`), exactly once, and only as `import <ident> from "node:http"` or
 * `import { createServer } from "node:http"` (one binding, optionally `as <ident>`). Every other shape, and any `https`, is
 * `raw_http_client`. The default binding is then judged by each use.
 */
const SERVING = /^(?:node:)?http$/;
const SERVER_FILE = "src/server.mjs";
// Pre-review of design (15): exactly S3 floorCheck's serving members, so an escaped module name (which floorCheck cannot see) gains nothing.
const SERVE = new Set(["createServer", "STATUS_CODES", "METHODS"]);
function servingShape(at: ts.Node): boolean {
  if (!ts.isImportDeclaration(at) || at.attributes !== undefined) return false;
  const c = at.importClause;
  if (c === undefined || c.isTypeOnly) return false;
  if (c.name) return c.namedBindings === undefined;
  const b = c.namedBindings;
  if (!(b && ts.isNamedImports(b) && b.elements.length === 1)) return false;
  const e = b.elements[0]!;
  return !e.isTypeOnly && e.propertyName === undefined && e.name.text === "createServer";
}
/**
 * b-1b design (15), Codex PR598-r3: the one list of member names that run code, load a module or reach the runtime's own
 * objects (designs (3) and (6) to (14), and the V8 CallSite, Module, loader and `vm` families they imply). A member, key
 * or name of this list is `unreadable_code` on ANY object. docs/modules/S6.md design (15) holds the same list between
 * marker lines, and a test pins that the two are equal. `caller` and `callee` are not listed (pre-review 2 of design (10)):
 * all server code is strict, where both throw.
 */
export const RUNTIME_MEMBERS: readonly string[] = ["setupPrimary", "setupMaster", "execve", "dlopen", "constructor", "_load", "_compile", "_extensions", "Reflect", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "__lookupGetter__", "__lookupSetter__", "getBuiltinModule", "binding", "_linkedBinding", "eval", "Function", "WebAssembly", "mainModule", "require", "arguments", "prepareStackTrace", "getFunction", "getThis", "getEvalOrigin", "_resolveFilename", "_findPath", "_nodeModulePaths", "_initPaths", "_preloadModules", "_cache", "_pathCache", "createRequire", "runMain", "runInThisContext", "runInNewContext", "runInContext", "compileFunction", "Script", "SourceTextModule", "SyntheticModule", "_getActiveHandles", "_getActiveRequests", "_debugProcess"];
const RUNS_CODE = new Set(RUNTIME_MEMBERS);
/** After `module` only its data members (b-1 design (7)); after `require` none. */
// Pre-review 2 of design (10): `paths` and `filename` are writable and steer `require`'s resolution, so they are not data.
const MODULE_DATA = new Set(["exports", "id", "loaded", "path"]);
const COMPARE = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

const kindOf = (path: string): ts.ScriptKind => /\.tsx$/i.test(path) ? ts.ScriptKind.TSX : /\.[cm]?ts$/i.test(path) ? ts.ScriptKind.TS : /\.jsx$/i.test(path) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;

/** A name written as a name: not a member after a dot, not an object key, not a label. */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name === id) return false;
  if ((ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) && p.label === id) return false;
  if (ts.isQualifiedName(p) || ts.isTypeReferenceNode(p)) return false;
  return true;
}

/** A name written as a member or key: after `.` or `?.`, a key of an object literal (also a method or accessor), or of a destructuring pattern. */
function isMemberName(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isPropertyAccessExpression(p)) return p.name === id;
  if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) return p.name === id;
  if ((ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && ts.isObjectLiteralExpression(p.parent)) return p.name === id;
  return ts.isBindingElement(p) && ts.isObjectBindingPattern(p.parent) && (p.propertyName ?? p.name) === id;
}

/**
 * Pre-review 2 of design (15): whether a name sits where it is erased or never a member: a label, or inside a type
 * (a type node, an interface or a type alias). Every other non-reference position of a listed name is refused.
 */
function erasedOrLabel(id: ts.Identifier): boolean {
  const p = id.parent;
  if ((ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) && p.label === id) return true;
  for (let n: ts.Node | undefined = p; n; n = n.parent) {
    if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return true;
    if (ts.isExpression(n) || ts.isStatement(n)) return false;
  }
  return false;
}

/** The name a declaration or import binds (not a use of it). */
const isBindingName = (id: ts.Identifier): boolean => {
  const p = id.parent;
  return ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) && p.name === id);
};

/** An expression without its parentheses, `as`, `satisfies`, `!` and type assertions. */
const unwrap = (e: ts.Expression): ts.Expression => {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
  return e;
};

/** Whether an expression sits in an optional chain, anywhere from its root up. */
const optional = (n: ts.Node): boolean => (n.flags & ts.NodeFlags.OptionalChain) !== 0;

/** The one use of a runtime name that is allowed, judged by the node around it. */
function runtimeUseAllowed(id: ts.Identifier): boolean {
  // b-1 design (8): a `?.` anywhere in the member chain after the name fails closed, before any exemption.
  for (let n: ts.Node = id; ; n = n.parent) {
    const up = n.parent;
    if (!(up && (ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up) || ts.isCallExpression(up) || ts.isNonNullExpression(up)) && up.expression === n)) break;
    if (optional(up) || ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up) || ts.isCallExpression(up)) && up.questionDotToken !== undefined)) return false;
  }
  const p = id.parent;
  if (isBindingName(id)) return true; // a declaration of the same name (design (6) v2): its uses are still judged
  if (ts.isTypeOfExpression(p)) return true;
  if (ts.isBinaryExpression(p) && COMPARE.has(p.operatorToken.kind)) return true;
  if (ts.isPropertyAccessExpression(p) && p.expression === id) {
    if (optional(p) || p.questionDotToken !== undefined) return false;
    const name = p.name.text;
    if (id.text === "module") return MODULE_DATA.has(name);
    if (id.text === "require") return false;
    // Codex PR593-r1: `valueOf` on a runtime object returns the object itself, so a chain after it is the runtime again.
    return !(RUNTIME.has(name) || RAW.has(name) || RUNS_CODE.has(name) || name === "valueOf");
  }
  if (id.text === "require" && ts.isCallExpression(p) && p.expression === id) {
    return p.questionDotToken === undefined && p.arguments.length === 1 && ts.isStringLiteralLike(p.arguments[0]!);
  }
  return false;
}

/**
 * Reads one server code file. A syntax error is `unreadable_code` as it stands (fail closed): what the parser cannot read,
 * Node may still run differently.
 */
export function readJs(path: string, code: string, esm = /\.m[jt]s$/i.test(path)): JsRead {
  const sf = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, kindOf(path));
  const found = new Set<string>();
  const modules: string[] = [];
  if (((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? [undefined]).length > 0) found.add("unreadable_code");
  /** The local names bound to a whole `http`/`https` module; each use of one is judged by its member. */
  const serving = new Set<string>();
  const serverFile = path === SERVER_FILE;
  let servingLoads = 0;
  const loads = (spec: ts.Expression | undefined, at: ts.Node): void => {
    if (spec === undefined || !ts.isStringLiteralLike(spec)) { found.add("unreadable_code"); return; } // a name built at run time
    modules.push(spec.text);
    if (NET.test(spec.text) || /^(?:node:)?https$/.test(spec.text)) found.add("raw_http_client");
    else if (SERVING.test(spec.text)) { if (!serverFile || ++servingLoads > 1 || !servingShape(at)) found.add("raw_http_client"); }
    else if (isBuiltin(spec.text) && !SAFE_BUILTINS.has(spec.text.replace(/^node:/, ""))) found.add("unreadable_code");
  };
  const visit = (n: ts.Node): void => {
    // b-1b design (15): a member or key named in RUNTIME_MEMBERS, or a raw client's name as a key, is refused on any object,
    // by its name alone (dot, `?.`, object literal or destructuring key; a literal element key is the string rule below).
    if (ts.isIdentifier(n) && isMemberName(n) && (RUNS_CODE.has(n.text) || (RAW.has(n.text) && !ts.isPropertyAccessExpression(n.parent)))) found.add("unreadable_code");
    // Pre-review 2 of design (15): the positions where a listed name counts are not listed either. Outside a reference (judged
    // below), a label and a type, a listed name is refused wherever it is written: a class member key (also `static`, an
    // accessor or `accessor` field), an enum member, a JSX attribute, and any form a later parser adds.
    if (ts.isIdentifier(n) && RUNS_CODE.has(n.text) && !isReference(n) && !erasedOrLabel(n)) found.add("unreadable_code");
    if (ts.isPrivateIdentifier(n) && RUNS_CODE.has(n.text.slice(1))) found.add("unreadable_code");
    // b-1b design (12), Codex PR593-r2: a refused name is never written whole as a string, wherever the string is. A list of
    // the places where a string becomes a key (binding patterns, object literals, classes, computed names, each past its
    // parentheses, `as`, `satisfies`, `!`, `<T>` and `x<T>`) missed one each round; only a type (erased) is left alone.
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && (RUNS_CODE.has(n.text) || RAW.has(n.text)) && !ts.isLiteralTypeNode(n.parent)) found.add("unreadable_code");
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) { if (n.moduleSpecifier) loads(n.moduleSpecifier, n); }
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) loads(n.moduleReference.expression, n);
    // Pre-review of design (11): `import f = globalThis.fetch` (TypeScript's alias, emitted as `var f = globalThis.fetch`)
    // names a value through a qualified name, which no reference rule reads; server code never needs it, so it fails closed.
    else if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly) found.add("unreadable_code");
    else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) { if (n.arguments.length !== 1) found.add("unreadable_code"); loads(n.arguments[0], n); }
    else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") loads(n.arguments.length === 1 ? n.arguments[0] : undefined, n);
    else if (ts.isImportTypeNode(n)) { /* a type only: nothing is loaded */ }
    else if (ts.isElementAccessExpression(n) && !(ts.isNumericLiteral(n.argumentExpression))) {
      // A key built from strings reaches any member; on the runtime's objects, and for the names that run code, it fails closed.
      const root = n.expression;
      if ((ts.isIdentifier(root) && RUNTIME.has(root.text)) || root.kind === ts.SyntaxKind.ThisKeyword) found.add("unreadable_code");
      // Pre-review of design (10): the key is read past parentheses and `as`/`satisfies` (`f[("constructor")]`).
      const key = unwrap(n.argumentExpression);
      if (ts.isStringLiteralLike(key) && (RUNS_CODE.has(key.text) || RAW.has(key.text))) found.add("unreadable_code");
    }
    // Codex PR593-r1 (b-1b design (11)): a raw client named as a member is judged by its name, whatever object holds it
    // (`globalThis.valueOf().fetch`, `self.window.fetch`), as a bare `fetch` is: no chain is trusted to end elsewhere.
    else if (ts.isPropertyAccessExpression(n) && RAW.has(n.name.text)) found.add("raw_http_client");
    else if (ts.isIdentifier(n) && isReference(n)) {
      if (RAW.has(n.text)) found.add("raw_http_client");
      else if (serving.has(n.text) && !isBindingName(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n && n.parent.questionDotToken === undefined && SERVE.has(n.parent.name.text))) found.add("raw_http_client");
      else if (n.text === "arguments" && !esm) found.add("unreadable_code");
      else if (RUNS_CODE.has(n.text) && n.text !== "arguments" && n.text !== "require") found.add("unreadable_code");
      else if (RUNTIME.has(n.text) && !runtimeUseAllowed(n)) found.add("unreadable_code");
    }
    ts.forEachChild(n, visit);
  };
  // First the serving import, so its binding is known before any use of it is judged.
  const loadsOnly = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier) && SERVING.test(n.moduleSpecifier.text) && servingShape(n)) {
      const c = n.importClause!;
      if (c.name) serving.add(c.name.text);
    }
    ts.forEachChild(n, loadsOnly);
  };
  loadsOnly(sf);
  visit(sf);
  // CommonJS (b-1 design (6) v2): a file that is not an ES module must start with "use strict", so no sloppy function
  // reaches the module wrapper, and it never names `arguments` (the wrapper's holds `require` and `module`).
  if (!esm) {
    const first = sf.statements[0];
    if (!(first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use strict" && code.slice(first.expression.getStart(sf) + 1, first.expression.end - 1) === "use strict")) found.add("unreadable_code");
  }
  return { findings: [...found].sort(), modules };
}
