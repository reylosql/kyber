// A module by its absolute URL, left to the runtime: a bundler reads the comments only directly inside
// `import(`, and tsc would wrap a non-literal specifier in its extension-rewriting helper, past them.
export const load = (url) => import(/* webpackIgnore: true */ /* @vite-ignore */ /* turbopackIgnore: true */ url);
