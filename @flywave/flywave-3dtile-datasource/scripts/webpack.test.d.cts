declare const PKG: string;
export { PKG as context };
export declare let mode: string;
export declare let target: string;
export declare let entry: string;
export declare namespace output {
    let path: string;
    let filename: string;
}
export declare namespace resolve {
    let extensions: string[];
    let alias: {
        "@flywave/flywave-geoutils/src": string;
        "@flywave/flywave-geoutils$": string;
        "@flywave/flywave-mapview/src": string;
        "@flywave/flywave-mapview$": string;
        "@flywave/flywave-utils/src": string;
        "@flywave/flywave-utils$": string;
        "@flywave/flywave-draco/src": string;
        "@flywave/flywave-draco$": string;
        "@flywave/flywave-gltf/src": string;
        "@flywave/flywave-gltf$": string;
        "@flywave/flywave-splats/src": string;
        "@flywave/flywave-splats$": string;
        "@flywave/flywave-datasource-protocol/src": string;
        "@flywave/flywave-datasource-protocol$": string;
        "@flywave/flywave-utils/LRUCache": string;
        "@flywave/flywave-utils/PriorityQueue": string;
        "@flywave/flywave-utils/ExtendedFrustum": string;
        "@flywave/flywave-utils/throttle": string;
        "@flywave/flywave-mapview/IntersectParams": string;
        "@flywave/flywave-mapview/ThemeLoader": string;
        "@flywave/flywave-mapview/ITilesRenderer": string;
        "@flywave/flywave-datasource-protocol/StyleSetEvaluator": string;
    };
}
export declare namespace resolveLoader {
    let modules: string[];
}
export declare namespace module {
    let rules: {
        test: RegExp;
        loader: string;
        exclude: RegExp;
        options: {
            transpileOnly: boolean;
            compilerOptions: {
                module: string;
                target: string;
                esModuleInterop: boolean;
            };
        };
    }[];
}
export declare let stats: string;
