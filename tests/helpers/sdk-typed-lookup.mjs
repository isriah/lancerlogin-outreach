// As ./sdk.mjs, for a Core whose module SDK has the typed member ID lookup (SDK 1.19.0). Import it instead of ./sdk.mjs,
// before importing plugin sources.
import { registerHooks } from "node:module";

const stubs = {
  "@lancerlogin/module-sdk/api": new URL("./module-sdk-typed-lookup-stub.mjs", import.meta.url).href,
  "@lancerlogin/module-sdk": new URL("./module-sdk-civil-time-stub.mjs", import.meta.url).href,
};
registerHooks({ resolve: (specifier, context, next) => Object.hasOwn(stubs, specifier) ? { url: stubs[specifier], shortCircuit: true } : next(specifier, context) });
