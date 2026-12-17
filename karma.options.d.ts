import webpack = require("webpack");
export function options(coverage: any, watch: any): {
    plugins: string[];
    basePath: string;
    frameworks: string[];
    files: {
        pattern: string;
        watched: boolean;
        included: boolean;
    }[];
    exclude: string[];
    preprocessors: {};
    webpack: {
        mode: string;
        devtool: string;
        resolve: {
            extensions: string[];
            fallback: {
                path: boolean;
                fs: boolean;
                querystring: boolean;
            };
            alias: {
                "@flywave/flywave-test-utils$": string;
                "@flywave/flywave-test-utils/WebGLStub": string;
            };
        };
        resolveLoader: {
            modules: string[];
        };
        module: {
            rules: {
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
        };
        optimization: {
            splitChunks: boolean;
            runtimeChunk: boolean;
            minimize: boolean;
        };
        plugins: webpack.DefinePlugin[];
        performance: {
            hints: boolean;
        };
        stats: string;
    };
    webpackMiddleware: {
        noInfo: boolean;
    };
    reporters: string[];
    coverageIstanbulReporter: {
        reports: string[];
        dir: string;
    };
    browsers: string[];
    customLaunchers: {
        ChromeHeadlessNoSandbox: {
            base: string;
            flags: string[];
        };
    };
    client: {
        mocha: {
            timeout: number;
        };
    };
    browserNoActivityTimeout: number;
    browserDisconnectTolerance: number;
    captureTimeout: number;
    concurrency: number;
    singleRun: boolean;
    autoWatch: boolean;
};
