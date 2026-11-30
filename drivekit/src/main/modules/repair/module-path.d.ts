// Type of electron-vite's `?modulePath` imports (same as electron-vite/node.d.ts, which the project's
// tsconfig does not load). The value is the absolute path of the bundled module.
declare module '*?modulePath' {
  const src: string
  export default src
}
