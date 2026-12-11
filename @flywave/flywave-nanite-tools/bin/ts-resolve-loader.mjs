export async function resolve(specifier, context, nextResolve) {
    try {
        return await nextResolve(specifier, context);
    } catch (error) {
        // Node's type stripping requires explicit extensions; the package's TS
        // sources use extensionless relative imports (bundler resolution).
        if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
            return nextResolve(`${specifier}.ts`, context);
        }
        throw error;
    }
}
