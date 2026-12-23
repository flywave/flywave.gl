/* Copyright (C) 2025 flywave.gl contributors */

// Minimal WGSL scalar/vector expression evaluator shared by the impostor and
// billboard numerical shader parity tests. Evaluates the *compiled* WGSL
// statements rather than a hand-written replica of the formula.
export type WgslValue = number | number[];

export class WgslEvaluator {
    private m_pos = 0;
    private m_tokens: string[] = [];
    private readonly m_env: Map<string, WgslValue>;

    constructor(env: Map<string, WgslValue>) {
        this.m_env = env;
    }

    evaluate(expr: string): WgslValue {
        this.m_tokens =
            expr.match(
                /vec[234]<f32>|\d*\.?\d+(?:e[-+]?\d+)?u?|[A-Za-z_]\w*(?:\.[xyzw]+)?|\.[xyzw]+|\[|\]|\(|\)|,|[+\-*/]/g
            ) ?? [];
        this.m_pos = 0;
        const value = this.additive();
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

    private additive(): WgslValue {
        let left = this.multiplicative();
        while (this.peek() === "+" || this.peek() === "-") {
            const op = this.take();
            const right = this.multiplicative();
            left = this.binary(left, right, op);
        }
        return left;
    }

    private multiplicative(): WgslValue {
        let left = this.unary();
        while (this.peek() === "*" || this.peek() === "/") {
            const op = this.take();
            const right = this.unary();
            left = this.binary(left, right, op);
        }
        return left;
    }

    private unary(): WgslValue {
        if (this.peek() === "-") {
            this.take();
            return this.negate(this.unary());
        }
        return this.primary();
    }

    private primary(): WgslValue {
        const token = this.take();
        let value: WgslValue;
        if (token === "(") {
            value = this.additive();
            if (this.take() !== ")") throw new Error("missing closing parenthesis");
        } else if (/^vec[234]<f32>$/.test(token)) {
            if (this.take() !== "(") throw new Error("missing vector constructor parenthesis");
            const parts: WgslValue[] = [];
            while (this.peek() !== ")") {
                parts.push(this.additive());
                if (this.peek() === ",") this.take();
            }
            this.take();
            const floatParts = parts.map(p => (typeof p === "number" ? [p] : p));
            const size = Number(token[3]);
            const out: number[] = [];
            for (let i = 0; i < size; i++) {
                out.push(
                    floatParts[Math.min(i, floatParts.length - 1)][
                        Math.min(i, floatParts[Math.min(i, floatParts.length - 1)].length - 1)
                    ]
                );
            }
            value = out;
        } else if (/^\d/.test(token)) {
            value = Number.parseFloat(token.replace(/u$/, ""));
        } else if (/^[A-Za-z_]/.test(token)) {
            const dot = token.indexOf(".");
            const base = dot < 0 ? token : token.slice(0, dot);
            const swizzle = dot < 0 ? "" : token.slice(dot + 1);
            if (this.peek() === "(") {
                this.take();
                const args: WgslValue[] = [];
                while (this.peek() !== ")") {
                    args.push(this.additive());
                    if (this.peek() === ",") this.take();
                }
                this.take();
                value = this.call(base, args);
            } else {
                const bound = this.m_env.get(base);
                if (bound === undefined) throw new Error(`unbound WGSL symbol "${token}"`);
                value = swizzle
                    ? [...swizzle].map(c => {
                          const v = typeof bound === "number" ? [bound] : bound;
                          const idx = "xyzw".indexOf(c);
                          return v[idx] ?? v[v.length - 1];
                      })
                    : bound;
            }
        } else {
            throw new Error(`unexpected WGSL token "${token}"`);
        }
        if (this.peek() === "[") {
            this.take();
            const idx = Number.parseInt(this.take().replace(/u$/, ""), 10);
            if (this.take() !== "]") throw new Error("missing closing bracket");
            value = typeof value === "number" ? value : value[idx];
        }
        // Postfix swizzle after a vector constructor, e.g. `vec3<f32>(...).x`.
        while (this.peek() !== undefined && /^\.[xyzw]+$/.test(this.peek()!)) {
            const sw = this.take().slice(1);
            const v = typeof value === "number" ? [value] : value;
            value = [...sw].map(c => v["xyzw".indexOf(c)] ?? v[v.length - 1]);
        }
        return value;
    }

    private call(name: string, args: WgslValue[]): WgslValue {
        const vecs = args.map(a => (typeof a === "number" ? [a] : a));
        if (name === "dot") {
            return vecs[0].reduce((acc, v, i) => acc + v * vecs[1][i], 0);
        }
        if (name === "clamp") {
            return vecs[0].map((v, i) =>
                Math.min(Math.max(v, vecs[1][i] ?? vecs[1][0]), vecs[2][i] ?? vecs[2][0])
            );
        }
        if (name === "fract") {
            const v = vecs[0];
            return v.map(x => x - Math.floor(x));
        }
        if (name === "abs") return vecs[0].map(Math.abs);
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
        if (name === "inverseSqrt") {
            const v = vecs[0];
            return typeof args[0] === "number" ? 1 / Math.sqrt(v[0]) : v.map(x => 1 / Math.sqrt(x));
        }
        throw new Error(`unsupported WGSL function "${name}"`);
    }

    private negate(v: WgslValue): WgslValue {
        return typeof v === "number" ? -v : v.map(x => -x);
    }

    private binary(a: WgslValue, b: WgslValue, op: string): WgslValue {
        if (typeof a === "number" && typeof b === "number") {
            if (op === "+") return a + b;
            if (op === "-") return a - b;
            if (op === "*") return a * b;
            return a / b;
        }
        const left = typeof a === "number" ? [a] : a;
        const right = typeof b === "number" ? [b] : b;
        const len = Math.max(left.length, right.length);
        const out: number[] = [];
        for (let i = 0; i < len; i++) {
            const x = left[Math.min(i, left.length - 1)];
            const y = right[Math.min(i, right.length - 1)];
            out.push(this.binary(x, y, op) as number);
        }
        return out;
    }
}

export function asVec(value: WgslValue, size: number): number[] {
    if (typeof value === "number") return Array(size).fill(value);
    return value;
}
