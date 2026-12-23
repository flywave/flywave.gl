/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Small WGSL statement/expression interpreter for numerical parity tests of the
 * generated `traditional-billboards` shaders. It evaluates the *compiled* WGSL
 * (let/if/else/while/break/return) instead of a hand-written replica.
 */

export type TradbbValue = number | boolean | number[];

export interface TradbbWgslTextureLookup {
    /** Returns the sampled RGBA (or R for noise) at the given UE->texture UV. */
    readonly sample: (uniformName: string, uv: readonly number[], level: number) => number[];
}

export class TradbbWgslEvaluator {
    private m_pos = 0;
    private m_tokens: string[] = [];
    private readonly m_env: Map<string, TradbbValue>;
    private readonly m_textures: TradbbWgslTextureLookup;
    private m_returned: TradbbValue | undefined = undefined;
    private m_broke = false;
    private readonly m_onAssign?: (name: string, value: TradbbValue) => void;

    constructor(
        env: Map<string, TradbbValue>,
        textures: TradbbWgslTextureLookup,
        onAssign?: (name: string, value: TradbbValue) => void
    ) {
        this.m_env = env;
        this.m_textures = textures;
        this.m_onAssign = onAssign;
    }

    /** Evaluates a WGSL block (may contain nested control flow). */
    runBlock(lines: readonly string[]): TradbbValue | undefined {
        this.m_returned = undefined;
        this.m_broke = false;
        this.executeBlock(lines);
        return this.m_returned;
    }

    evaluate(expr: string): TradbbValue {
        this.m_tokens =
            expr.match(
                new RegExp(
                    [
                        "vec[234]<f32>|mat[234]x[234]<f32>|\\d*\\.?\\d+(?:e[-+]?\\d+)?[ufi]?",
                        "&&|\\|\\||<=|>=|==|!=",
                        "[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*|\\.[xyzwrgba]+",
                        "\\[|\\]|\\(|\\)|,|[+\\-*/%<>!]"
                    ].join("|"),
                    "g"
                )
            ) ?? [];
        this.m_pos = 0;
        const value = this.orExpr();
        if (this.m_pos !== this.m_tokens.length) {
            throw new Error(`unparsed WGSL tail in "${expr}": ${this.m_tokens.slice(this.m_pos)}`);
        }
        return value;
    }

    private peek(): string | undefined {
        return this.m_tokens[this.m_pos];
    }

    private take(): string {
        const token = this.m_tokens[this.m_pos++];
        if (token === undefined) throw new Error("unexpected end of WGSL expression");
        return token;
    }

    private orExpr(): TradbbValue {
        let left = this.andExpr();
        while (this.peek() === "||") {
            this.take();
            const right = this.andExpr();
            left = asScalar(left) || asScalar(right) ? 1 : 0;
        }
        return left;
    }

    private andExpr(): TradbbValue {
        let left = this.relational();
        while (this.peek() === "&&") {
            this.take();
            const right = this.relational();
            left = asScalar(left) && asScalar(right) ? 1 : 0;
        }
        return left;
    }

    private relational(): TradbbValue {
        let left = this.additive();
        const op = this.peek();
        if (op && ["<", "<=", ">", ">=", "==", "!="].includes(op)) {
            this.take();
            const right = this.additive();
            const a = asArray(left);
            const b = asArray(right);
            return a.map((x, i) => {
                const y = b[Math.min(i, b.length - 1)];
                let result: boolean;
                if (op === "<") result = x < y;
                else if (op === "<=") result = x <= y;
                else if (op === ">") result = x > y;
                else if (op === ">=") result = x >= y;
                else if (op === "==") result = x === y;
                else result = x !== y;
                return result ? 1 : 0;
            });
        }
        return left;
    }

    private additive(): TradbbValue {
        let left = this.multiplicative();
        while (this.peek() === "+" || this.peek() === "-") {
            const op = this.take();
            left = this.binary(left, this.multiplicative(), op);
        }
        return left;
    }

    private multiplicative(): TradbbValue {
        let left = this.unary();
        while (this.peek() === "*" || this.peek() === "/" || this.peek() === "%") {
            const op = this.take();
            left = this.binary(left, this.unary(), op);
        }
        return left;
    }

    private unary(): TradbbValue {
        if (this.peek() === "-") {
            this.take();
            const v = this.unary();
            return typeof v === "number" ? -v : asArray(v).map(x => -x);
        }
        if (this.peek() === "!") {
            this.take();
            return !asScalar(this.unary());
        }
        return this.primary();
    }

    private primary(): TradbbValue {
        const token = this.take();
        let value: TradbbValue;
        if (token === "(") {
            value = this.orExpr();
            if (this.take() !== ")") throw new Error("missing closing parenthesis");
        } else if (/^vec[234]<f32>$/.test(token)) {
            if (this.take() !== "(") throw new Error("missing vector constructor parenthesis");
            const parts: number[] = [];
            while (this.peek() !== ")") {
                parts.push(...asArray(this.orExpr()));
                if (this.peek() === ",") this.take();
            }
            this.take();
            const size = Number(token[3]);
            value = Array.from(
                { length: size },
                (_, i) => parts[Math.min(i, parts.length - 1)] ?? 0
            );
        } else if (/^mat[234]x[234]<f32>$/.test(token)) {
            if (this.take() !== "(") throw new Error("missing matrix constructor parenthesis");
            const parts: number[] = [];
            while (this.peek() !== ")") {
                parts.push(...asArray(this.orExpr()));
                if (this.peek() === ",") this.take();
            }
            this.take();
            value = parts;
        } else if (/^\d/.test(token)) {
            value = Number.parseFloat(token.replace(/[ufi]$/, ""));
        } else if (/^[A-Za-z_]/.test(token)) {
            const dot = token.indexOf(".");
            const base = dot < 0 ? token : token.slice(0, dot);
            const swizzle = dot < 0 ? "" : token.slice(dot + 1);
            if (this.peek() === "(") {
                this.take();
                const args: TradbbValue[] = [];
                const argNames: string[] = [];
                while (this.peek() !== ")") {
                    const start = this.m_pos;
                    const arg = this.orExpr();
                    argNames.push(this.m_tokens.slice(start, this.m_pos).join(""));
                    args.push(arg);
                    if (this.peek() === ",") this.take();
                }
                this.take();
                value = this.call(base, args, argNames);
            } else {
                // Dotted uniform paths (`render.cameraPosition`, `object.nodeUniformN`)
                // are single symbols, not base + swizzle.
                const direct = this.m_env.get(token);
                const bound = direct !== undefined ? direct : this.m_env.get(base);
                if (bound === undefined) throw new Error(`unbound WGSL symbol "${token}"`);
                value = direct !== undefined ? bound : swizzleValue(bound, swizzle);
            }
        } else {
            throw new Error(`unexpected WGSL token "${token}"`);
        }
        if (this.peek() === "[") {
            this.take();
            const idx = Number.parseInt(this.take().replace(/[ufi]$/, ""), 10);
            if (this.take() !== "]") throw new Error("missing closing bracket");
            const arr = asArray(value);
            // WGSL `mat4x4[col]` returns a vec4 column; `mat3x3[col]` a vec3.
            if (arr.length === 16) value = arr.slice(idx * 4, idx * 4 + 4);
            else if (arr.length === 9) value = arr.slice(idx * 3, idx * 3 + 3);
            else value = arr[idx];
        }
        while (this.peek() !== undefined && /^\.[xyzwrgba]+$/.test(this.peek()!)) {
            value = swizzleValue(value, this.take().slice(1));
        }
        return value;
    }

    private call(name: string, args: TradbbValue[], argNames: readonly string[]): TradbbValue {
        const vecs = args.map(asArray);
        if (name === "cross") {
            const a = vecs[0],
                b = vecs[1];
            return [
                a[1] * b[2] - a[2] * b[1],
                a[2] * b[0] - a[0] * b[2],
                a[0] * b[1] - a[1] * b[0]
            ];
        }
        if (name === "dpdx" || name === "dpdy" || name === "fwidth") {
            return vecs[0].map(() => 0.001);
        }
        if (name === "dot") {
            return vecs[0].reduce((acc, v, i) => acc + v * (vecs[1][i] ?? 0), 0);
        }
        if (name === "length") return Math.hypot(...vecs[0]);
        if (name === "normalize") {
            const len = Math.hypot(...vecs[0]);
            return len > 1e-12 ? vecs[0].map(x => x / len) : vecs[0].map(() => 0);
        }
        if (name === "clamp") {
            return vecs[0].map((v, i) =>
                Math.min(Math.max(v, vecs[1][i] ?? vecs[1][0]), vecs[2][i] ?? vecs[2][0])
            );
        }
        if (name === "fract") return vecs[0].map(x => x - Math.floor(x));
        if (name === "abs") return vecs[0].map(Math.abs);
        if (name === "floor") return vecs[0].map(Math.floor);
        if (name === "ceil") return vecs[0].map(Math.ceil);
        if (name === "round") return vecs[0].map(x => Math.round(x));
        if (name === "sqrt") return vecs[0].map(Math.sqrt);
        if (name === "inverseSqrt") return vecs[0].map(x => 1 / Math.sqrt(x));
        if (name === "pow") {
            return vecs[0].map((x, i) => Math.pow(x, vecs[1][i] ?? vecs[1][0]));
        }
        if (name === "max") {
            return vecs[0].map((v, i) => Math.max(v, vecs[1][i] ?? vecs[1][0]));
        }
        if (name === "min") {
            return vecs[0].map((v, i) => Math.min(v, vecs[1][i] ?? vecs[1][0]));
        }
        if (name === "mix") {
            return vecs[0].map(
                (v, i) => v + ((vecs[1][i] ?? vecs[1][0]) - v) * (vecs[2][i] ?? vecs[2][0])
            );
        }
        if (name === "step") {
            return vecs[1].map((v, i) => (v < (vecs[0][i] ?? vecs[0][0]) ? 0 : 1));
        }
        if (name === "u32") return Math.trunc(asScalar(args[0]));
        if (name === "i32") return Math.trunc(asScalar(args[0]));
        if (name === "f32") return asScalar(args[0]);
        if (name === "transpose") {
            const m = vecs[0];
            return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
        }
        if (name === "tsl_inverse_mat3") {
            const m = vecs[0];
            const a = m[0],
                b = m[3],
                c = m[6];
            const d = m[1],
                e = m[4],
                f = m[7];
            const g = m[2],
                h = m[5],
                i = m[8];
            const A = e * i - f * h,
                B = -(d * i - f * g),
                C = d * h - e * g;
            const D = -(b * i - c * h),
                E = a * i - c * g,
                F = -(a * h - b * g);
            const G = b * f - c * e,
                H = -(a * f - c * d),
                I = a * e - b * d;
            const det = a * A + b * B + c * C;
            if (Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
            return [
                A / det,
                B / det,
                C / det,
                D / det,
                E / det,
                F / det,
                G / det,
                H / det,
                I / det
            ];
        }
        if (name === "select") {
            // WGSL select(falseValue, trueValue, condition)
            const cond = asArray(args[2]);
            return vecs[0].map((v, i) => (cond[i] ?? cond[0] ? vecs[1][i] ?? vecs[1][0] : v));
        }
        if (/^fn\d+$/.test(name)) return 0.5; // interleavedGradientNoise (HLOD fade)
        if (name === "textureSample" || name === "textureSampleLevel") {
            const uniform = argNames[0]?.split(".")[0] ?? "";
            const level = name === "textureSampleLevel" ? asScalar(args[3]) : 0;
            return this.m_textures.sample(uniform, vecs[2], level);
        }
        throw new Error(`unsupported WGSL function "${name}"`);
    }

    private binary(a: TradbbValue, b: TradbbValue, op: string): TradbbValue {
        if (op === "*" && typeof a !== "number" && typeof b !== "number") {
            const left = asArray(a);
            const right = asArray(b);
            // Column-major matrix * matrix (mat4x4: 16 floats, mat3x3: 9 floats).
            if (
                (left.length === 16 && right.length === 16) ||
                (left.length === 9 && right.length === 9)
            ) {
                const size = left.length === 16 ? 4 : 3;
                const out: number[] = Array(size * size).fill(0);
                for (let col = 0; col < size; col++) {
                    for (let row = 0; row < size; row++) {
                        for (let k = 0; k < size; k++) {
                            out[col * size + row] += left[k * size + row] * right[col * size + k];
                        }
                    }
                }
                return out;
            }
            // Column-major matrix * vector (mat4x4: 16 floats, mat3x3: 9 floats).
            if (left.length === 16 && right.length === 4) {
                return [0, 1, 2, 3].map(row =>
                    [0, 1, 2, 3].reduce((acc, col) => acc + left[col * 4 + row] * right[col], 0)
                );
            }
            if (left.length === 9 && right.length === 3) {
                return [0, 1, 2].map(row =>
                    [0, 1, 2].reduce((acc, col) => acc + left[col * 3 + row] * right[col], 0)
                );
            }
        }
        if (typeof a === "number" && typeof b === "number") {
            if (op === "+") return a + b;
            if (op === "-") return a - b;
            if (op === "*") return a * b;
            if (op === "/") return a / b;
            return a % b;
        }
        const left = asArray(a);
        const right = asArray(b);
        const len = Math.max(left.length, right.length);
        const out: number[] = [];
        for (let i = 0; i < len; i++) {
            const x = left[Math.min(i, left.length - 1)];
            const y = right[Math.min(i, right.length - 1)];
            if (op === "+") out.push(x + y);
            else if (op === "-") out.push(x - y);
            else if (op === "*") out.push(x * y);
            else if (op === "/") out.push(x / y);
            else out.push(x % y);
        }
        return out;
    }

    private executeBlock(lines: readonly string[], from = 0, to = lines.length): void {
        let i = from;
        while (i < to) {
            if (this.m_returned !== undefined || this.m_broke) return;
            const line = lines[i].trim();
            if (!line || line.startsWith("//") || line.startsWith("var<") || line.startsWith("@")) {
                i++;
                continue;
            }
            const letMatch = line.match(/^(?:let|var)\s+(\w+)(?:\s*:\s*[\w<>]+)?\s*=\s*(.+);$/);
            if (letMatch) {
                const value = this.evaluate(letMatch[2]);
                this.m_env.set(letMatch[1], value);
                this.m_onAssign?.(letMatch[1], value);
                i++;
                continue;
            }
            const assignMatch = line.match(/^(\w+)\s*=\s*(.+);$/);
            if (assignMatch) {
                const value = this.evaluate(assignMatch[2]);
                this.m_env.set(assignMatch[1], value);
                this.m_onAssign?.(assignMatch[1], value);
                i++;
                continue;
            }
            const varyingMatch = line.match(/^varyings\.(\w+)\s*=\s*(.+);$/);
            if (varyingMatch) {
                const value = this.evaluate(varyingMatch[2]);
                this.m_env.set(varyingMatch[1], value);
                this.m_onAssign?.(varyingMatch[1], value);
                i++;
                continue;
            }
            const compoundMatch = line.match(/^(\w+)\s*(\+=|-=|\*=|\/=|%=)\s*(.+);$/);
            if (compoundMatch) {
                const prev = this.m_env.get(compoundMatch[1]);
                if (prev === undefined) throw new Error(`unassigned symbol ${compoundMatch[1]}`);
                const op = compoundMatch[2][0];
                this.m_env.set(
                    compoundMatch[1],
                    this.binary(prev, this.evaluate(compoundMatch[3]), op)
                );
                i++;
                continue;
            }
            // Skip three.js fragment output / lighting assignments that follow
            // the material's OpacityMask clip (not part of UE material math).
            const outputNames = [
                "DiffuseColor",
                "EmissiveColor",
                "Metalness",
                "Roughness",
                "Normal",
                "Opacity",
                "AmbientOcclusion",
                "SpecularColor",
                "SpecularIntensity",
                "Clearcoat",
                "ClearcoatRoughness",
                "SheenColor",
                "SheenRoughness",
                "Iridescence",
                "Anisotropy",
                "Transmission",
                "Thickness",
                "AlphaTest"
            ];
            if (outputNames.some(name => line.startsWith(name))) {
                i++;
                continue;
            }
            if (/^output\.\w+\s*=/.test(line) || line === "return output;") {
                i++;
                continue;
            }
            if (line === "discard;") {
                i++;
                continue;
            }
            if (line === "break;") {
                this.m_broke = true;
                return;
            }
            const returnMatch = line.match(/^return(?:\s+(.+))?;$/);
            if (returnMatch) {
                this.m_returned = returnMatch[1] ? this.evaluate(returnMatch[1]) : 0;
                return;
            }
            const ifMatch = line.match(/^if\s*\((.+)\)\s*\{$/);
            if (ifMatch) {
                const ranges = blockRanges(lines, i, to);
                const cond = asScalar(this.evaluate(ifMatch[1]));
                if (cond) this.executeBlock(lines, ranges.bodyStart, ranges.bodyEnd);
                else if (ranges.elseStart >= 0) {
                    this.executeBlock(lines, ranges.elseStart, ranges.elseEnd);
                }
                if (this.m_returned !== undefined || this.m_broke) return;
                i = ranges.next;
                continue;
            }
            const whileMatch = line.match(/^while\s*\((.+)\)\s*\{$/);
            if (whileMatch) {
                const ranges = blockRanges(lines, i, to);
                let iterations = 0;
                while (asScalar(this.evaluate(whileMatch[1]))) {
                    if (++iterations > 600)
                        throw new Error("WGSL while loop exceeded 600 iterations");
                    this.executeBlock(lines, ranges.bodyStart, ranges.bodyEnd);
                    if (this.m_returned !== undefined || this.m_broke) {
                        this.m_broke = false;
                        break;
                    }
                }
                i = ranges.next;
                continue;
            }
            throw new Error(
                `unsupported WGSL statement: "${line}" near ${lines
                    .slice(Math.max(0, i - 12), i + 4)
                    .map((l, k) => `${Math.max(0, i - 12) + k}:${l}`)
                    .join(" | ")}`
            );
        }
    }
}

interface BlockRanges {
    readonly bodyStart: number;
    readonly bodyEnd: number;
    readonly elseStart: number;
    readonly elseEnd: number;
    readonly next: number;
}

/** Finds the body and optional `} else {` block for a `{`-terminated statement. */
function blockRanges(lines: readonly string[], start: number, to: number): BlockRanges {
    let depth = 1;
    let bodyEnd = start + 1;
    for (let i = start + 1; i < to; i++) {
        // A `} else {` line closes the current block before opening the next.
        if (lines[i].includes("}")) {
            depth -= (lines[i].match(/\}/g) ?? []).length;
            if (depth === 0) {
                bodyEnd = i;
                break;
            }
        }
        depth += (lines[i].match(/\{/g) ?? []).length;
    }
    let next = lines[bodyEnd].trim() === "} else {" ? bodyEnd : bodyEnd + 1;
    while (next < to && lines[next].trim() === "") next++;
    if (next < to && lines[next].trim() === "} else {") {
        let elseDepth = 1;
        let elseEnd = next + 1;
        for (let i = next + 1; i < to; i++) {
            if (lines[i].includes("}")) {
                elseDepth -= (lines[i].match(/\}/g) ?? []).length;
                if (elseDepth === 0) {
                    elseEnd = i;
                    break;
                }
            }
            elseDepth += (lines[i].match(/\{/g) ?? []).length;
        }
        return { bodyStart: start + 1, bodyEnd, elseStart: next + 1, elseEnd, next: elseEnd + 1 };
    }
    return { bodyStart: start + 1, bodyEnd, elseStart: -1, elseEnd: -1, next: bodyEnd + 1 };
}

function asArray(v: TradbbValue): number[] {
    if (typeof v === "number") return [v];
    if (typeof v === "boolean") return [v ? 1 : 0];
    return v;
}

function asScalar(v: TradbbValue): number {
    return asArray(v)[0];
}

function swizzleValue(v: TradbbValue, swizzle: string): TradbbValue {
    const arr = asArray(v);
    if (swizzle === "rgba") return arr;
    if (swizzle.length === 1 && "xyzw".includes(swizzle)) {
        return arr["xyzw".indexOf(swizzle)] ?? arr[arr.length - 1];
    }
    return [...swizzle].map(c => {
        const i = "xyzwrgba".indexOf(c);
        return arr[Math.min(i, arr.length - 1)] ?? arr[arr.length - 1];
    });
}
