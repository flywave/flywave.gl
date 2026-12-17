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
    namespace fallback {
        let path_1: boolean;
        export { path_1 as path };
    }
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
