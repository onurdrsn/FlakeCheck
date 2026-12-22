// Vite bundles global stylesheets imported for side effects (e.g. `import './styles.css'`).
// Required since TypeScript 6+/7 enables noUncheckedSideEffectImports by default.
declare module '*.css' {}

interface ImportMetaEnv {
  readonly VITE_GATEWAY_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
