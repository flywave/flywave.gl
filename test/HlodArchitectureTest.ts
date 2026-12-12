/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import * as fs from "fs";
import * as path from "path";

/**
 * Architecture guard for the HLOD runtime (docs/hlod-pipeline-design.md §2-4).
 *
 * HLOD tiles are placed in the world-Cartesian relative-to-eye frame and
 * mounted into the per-frame scene root. The runtime must not fall back to map
 * anchors (which are positioned from geo coordinates) or interpret any tile
 * coordinate as lon/lat/ECEF/ENU, otherwise a regression silently reintroduces
 * a second placement path.
 *
 * Comments are stripped before scanning so the runtime can still document the
 * prohibition in prose. Run from the repository root (`pnpm code-pre-tests`).
 */

const REPO_ROOT = process.cwd();
const HLOD_SOURCE_DIR = path.join(REPO_ROOT, "@flywave/flywave-mapview/src/hlod");

const FORBIDDEN_TOKENS: Array<{ pattern: RegExp; reason: string }> = [
    {
        pattern: /\bmapAnchors\b/,
        reason: "HLOD tiles are mounted into MapView.m_sceneRoot, never into mapAnchors"
    },
    {
        pattern: /\bMapAnchor\b/,
        reason: "HLOD content is not positioned through a MapAnchor"
    },
    {
        pattern: /\b(addAnchor|removeAnchor)\b/,
        reason: "HLOD tile roots are mounted per frame, not registered as anchors"
    },
    {
        pattern: /\bProjection\b|\bprojection\b/,
        reason: "the manifest frame is world-Cartesian; anchors are never projected"
    },
    {
        pattern: /\bgeodetic\b|\bECEF\b|\bENU\b|\bmercator\b/i,
        reason: "the manifest frame is world-Cartesian; no geo coordinate frame is supported"
    },
    {
        pattern: /\blongitude\b|\blatitude\b/,
        reason: "tile anchors are world coordinates, not lon/lat"
    }
];

function stripComments(source: string): string {
    let output = "";
    let index = 0;
    while (index < source.length) {
        const char = source[index];
        const next = source[index + 1];
        if (char === "/" && next === "/") {
            while (index < source.length && source[index] !== "\n") {
                index++;
            }
            continue;
        }
        if (char === "/" && next === "*") {
            index += 2;
            while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
                if (source[index] === "\n") {
                    output += "\n";
                }
                index++;
            }
            index += 2;
            continue;
        }
        if (char === '"' || char === "'" || char === "`") {
            const quote = char;
            output += char;
            index++;
            while (index < source.length) {
                const current = source[index];
                output += current;
                index++;
                if (current === "\\") {
                    if (index < source.length) {
                        output += source[index];
                        index++;
                    }
                    continue;
                }
                if (current === quote) {
                    break;
                }
            }
            continue;
        }
        output += char;
        index++;
    }
    return output;
}

function hlodSourceFiles(): string[] {
    return fs
        .readdirSync(HLOD_SOURCE_DIR)
        .filter(entry => entry.endsWith(".ts"))
        .sort()
        .map(entry => path.join(HLOD_SOURCE_DIR, entry));
}

describe("HlodArchitecture", () => {
    it("finds the HLOD runtime sources", () => {
        assert.isAtLeast(hlodSourceFiles().length, 4, `no HLOD sources under ${HLOD_SOURCE_DIR}`);
    });

    it("keeps map anchors and geo coordinate frames out of the HLOD runtime", () => {
        const violations: string[] = [];
        for (const sourceFile of hlodSourceFiles()) {
            const code = stripComments(fs.readFileSync(sourceFile, "utf-8"));
            code.split("\n").forEach((line, lineIndex) => {
                for (const { pattern, reason } of FORBIDDEN_TOKENS) {
                    const match = line.match(pattern);
                    if (match) {
                        violations.push(
                            `${path.relative(REPO_ROOT, sourceFile)}:${lineIndex + 1}: ` +
                                `"${match[0]}" — ${reason}`
                        );
                    }
                }
            });
        }
        assert.deepEqual(violations, []);
    });
});
