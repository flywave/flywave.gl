// 语法检查（babel parser；禁 tsc/build/type-check）
// 用法：node .agents/skills/flywave-dev/scripts/tsl-syntax.mjs <file.ts> [more.ts ...]
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire("/Users/wh/worker/flywave-web-toolkit/node_modules/.pnpm/@babel+parser@7.29.7/node_modules/@babel/parser/package.json");
const parser = require("@babel/parser");
let bad = 0;
for (const file of process.argv.slice(2)) {
    try {
        parser.parse(readFileSync(file, "utf8"), {
            sourceType: "module",
            plugins: ["typescript", "jsx", "classProperties", "decorators-legacy"]
        });
        console.log("OK  ", file);
    } catch (error) {
        bad++;
        console.log("FAIL", file);
        console.log("   ", error.message?.split("\n").slice(0, 4).join("\n    "));
    }
}
process.exit(bad > 0 ? 1 : 0);
