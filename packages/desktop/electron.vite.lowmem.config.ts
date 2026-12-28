import base from "./electron.vite.config"

// Temporary local-launch config: unbundled renderer dev server uses far less memory
// than bundledDev on this memory-constrained machine. Safe to delete.
export default (env: any) => {
  const config: any = typeof base === "function" ? (base as any)(env) : base
  config.renderer = {
    ...config.renderer,
    experimental: { ...(config.renderer?.experimental ?? {}), bundledDev: false },
  }
  return config
}
