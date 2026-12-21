// TSL/TS 未解析引用检查（babel parser；禁 tsc/build/type-check）
// 抓"用了但没 import 的 TSL 自由函数"（Break / floor / length …）、"漏 this. 的成员引用"
// 这类语法检查抓不到、只在材质构建期抛 ReferenceError 的错。
// 用法：node .agents/skills/flywave-dev/scripts/tsl-imports.mjs <file.ts> [more.ts ...]
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire("/Users/wh/worker/flywave-web-toolkit/node_modules/.pnpm/@babel+parser@7.29.7/node_modules/@babel/parser/package.json");
const parser = require("@babel/parser");

const GLOBALS = new Set((
    "globalThis window self document navigator console performance requestAnimationFrame cancelAnimationFrame " +
    "setTimeout clearTimeout setInterval clearInterval queueMicrotask requestIdleCallback cancelIdleCallback " +
    "fetch URL URLSearchParams Blob File FileReader Image ImageData ImageBitmap OffscreenCanvas createImageBitmap " +
    "HTMLElement HTMLCanvasElement HTMLImageElement CustomEvent Event MutationObserver ResizeObserver " +
    "IntersectionObserver PerformanceObserver AbortController crypto TextDecoder TextEncoder WebSocket Worker " +
    "structuredClone reportError getComputedStyle matchMedia devicePixelRatio innerWidth innerHeight " +
    "Math JSON Object Array String Number Boolean Symbol BigInt Map Set WeakMap WeakSet WeakRef Promise " +
    "Error TypeError RangeError EvalError SyntaxError AggregateError Date RegExp Function Proxy Reflect Intl " +
    "ArrayBuffer SharedArrayBuffer DataView Atomics WebAssembly parseInt parseFloat isNaN isFinite " +
    "encodeURIComponent decodeURIComponent encodeURI decodeURI undefined NaN Infinity " +
    "Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array " +
    "BigInt64Array BigUint64Array GPU GPUDevice GPUAdapter GPUCanvasContext Path2D CanvasRenderingContext2D " +
    "WebGL2RenderingContext AudioContext location history localStorage sessionStorage screen alert " +
    "process module require define exports __dirname __filename Iterator Audio DOMMatrix"
).split(/\s+/));

const SCOPE_NODES = new Set([
    "Program", "BlockStatement", "StaticBlock", "FunctionDeclaration", "FunctionExpression",
    "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod", "CatchClause",
    "ForStatement", "ForInStatement", "ForOfStatement", "SwitchStatement", "ClassBody"
]);

function collectPattern(pattern, declare) {
    if (pattern == null) return;
    switch (pattern.type) {
        case "Identifier": declare(pattern.name); return;
        case "ObjectPattern":
            for (const p of pattern.properties) {
                if (p.type === "RestElement") collectPattern(p.argument, declare);
                else collectPattern(p.value, declare);
            }
            return;
        case "ArrayPattern":
            for (const el of pattern.elements) collectPattern(el, declare);
            return;
        case "AssignmentPattern": collectPattern(pattern.left, declare); return;
        case "RestElement": collectPattern(pattern.argument, declare); return;
        default:
    }
}

// 登记一个作用域的直接声明（不进嵌套块）
function hoist(scope, declare) {
    let body = null;
    if (scope.type === "Program" || scope.type === "BlockStatement" || scope.type === "StaticBlock") body = scope.body;
    else if (scope.type === "SwitchStatement") body = scope.cases.flatMap((c) => c.consequent);
    else if (/Function/.test(scope.type) || /Method$/.test(scope.type)) body = scope.body && scope.body.type === "BlockStatement" ? scope.body.body : [];
    if (body == null) return;
    for (const stmt of body) {
        const d = stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration" ? stmt.declaration : stmt;
        if (d == null) continue;
        if (d.type === "VariableDeclaration") for (const dec of d.declarations) collectPattern(dec.id, declare);
        else if (d.type === "FunctionDeclaration" && d.id) declare(d.id.name);
        else if (d.type === "ClassDeclaration" && d.id) declare(d.id.name);
    }
}

// 类型空间的标识符（TS* 节点）不是运行时引用；TSAsExpression / TSNonNullExpression / TSSatisfiesExpression
// 的子节点是真表达式，除外
const TYPE_SPACE = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSInstantiationExpression"]);

let bad = 0;
for (const file of process.argv.slice(2)) {
    const ast = parser.parse(readFileSync(file, "utf8"), {
        sourceType: "module",
        plugins: ["typescript", "jsx", "classProperties", "decorators-legacy"]
    });
    const scopes = [];
    const unresolved = new Map();
    const declare = (name) => { scopes[scopes.length - 1].add(name); };
    const isDeclared = (name) => scopes.some((s) => s.has(name)) || GLOBALS.has(name);

    const visit = (node, parent) => {
        if (node == null || typeof node.type !== "string") return;
        const isScope = SCOPE_NODES.has(node.type);
        if (isScope) {
            scopes.push(new Set());
            hoist(node, declare);
        }

        // 声明登记要在下推子节点之前，保证"先引用后声明"的同作用域也算已解析
        if (node.type === "ImportDeclaration") {
            for (const s of node.specifiers) declare(s.local.name);
        }
        if (node.type === "VariableDeclarator") {
            collectPattern(node.id, declare);
        }
        if (/Function/.test(node.type) || /Method$/.test(node.type)) {
            // 形参属于函数自身作用域
            const functionScope = scopes[scopes.length - 1];
            if (node.type === "FunctionExpression" && node.id) functionScope.add(node.id.name);
            // Babel uses "parameters" for TSFunctionType and "params" for other function nodes.
            const params = node.params ?? node.parameters ?? [];
            for (const p of params) collectPattern(p, (name) => functionScope.add(name));
        }
        if (node.type === "ClassDeclaration" && node.id) declare(node.id.name);
        if (node.type === "ClassExpression" && node.id) declare(node.id.name);
        if (node.type === "CatchClause" && node.param) collectPattern(node.param, declare);

        // 引用
        if (node.type === "Identifier" && parent.type.startsWith("TS") && !TYPE_SPACE.has(parent.type)) {
            return;
        }
        if (node.type === "Identifier") {
            const isRef = !(
                (parent.type === "MemberExpression" && parent.property === node && !parent.computed) ||
                (parent.type === "ObjectProperty" && parent.key === node && !parent.computed && !parent.shorthand) ||
                ((parent.type === "ObjectMethod" || parent.type === "ClassMethod" || parent.type === "ClassProperty") && parent.key === node && !parent.computed) ||
                (parent.type === "ImportSpecifier" && parent.imported === node) ||
                (parent.type === "ExportSpecifier" && parent.exported === node) ||
                (parent.type === "ExportDefaultSpecifier") ||
                (parent.type === "LabeledStatement" || parent.type === "BreakStatement" || parent.type === "ContinueStatement") ||
                (parent.type === "TSTypeReference") || (parent.type === "TSTypeQuery") || (parent.type === "TSInterfaceDeclaration") ||
                (parent.type === "TSClassImplements") || (parent.type === "TSExpressionWithTypeArguments") || (parent.type === "TSNamedTupleMember")
            );
            // 声明位置上的标识符不是引用
            const isDeclId =
                (parent.type === "VariableDeclarator" && parent.id === node) ||
                ((parent.type === "FunctionDeclaration" || parent.type === "FunctionExpression") && parent.id === node) ||
                ((parent.type === "ClassDeclaration" || parent.type === "ClassExpression") && parent.id === node) ||
                (parent.type === "CatchClause" && parent.param === node) ||
                (parent.type === "ImportSpecifier" && parent.local === node) ||
                (parent.type === "ImportDefaultSpecifier") || (parent.type === "ImportNamespaceSpecifier");
            if (isRef && !isDeclId && !isDeclared(node.name)) {
                const key = node.name;
                if (!unresolved.has(key)) unresolved.set(key, []);
                unresolved.get(key).push(node.loc.start.line);
            }
        }

        for (const key of Object.keys(node)) {
            if (key === "loc" || key === "start" || key === "end" || key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
            const child = node[key];
            if (Array.isArray(child)) {
                for (const c of child) {
                    if (c && typeof c.type === "string") visit(c, node);
                }
            } else if (child && typeof child.type === "string") {
                visit(child, node);
            }
        }

        if (isScope) scopes.pop();
    };
    visit(ast.program, ast.program);

    if (unresolved.size === 0) {
        console.log("OK  ", file);
    } else {
        bad++;
        console.log("FAIL", file, "— unresolved identifiers:");
        for (const [name, lines] of unresolved) {
            console.log(`     ${name}  @ line ${[...new Set(lines)].slice(0, 8).join(", ")}`);
        }
    }
}
process.exit(bad > 0 ? 1 : 0);
