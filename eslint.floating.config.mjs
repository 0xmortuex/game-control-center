// Type-aware check for promises nobody waits for or catches (a failure there is silent).
// Run: pnpm lint:floating   (slower than `pnpm lint` because it needs the TypeScript program)
// The normal `pnpm lint` is not type-aware and stays as it is.
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

const rules = {
  '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }],
  '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: true, properties: true, attributes: false } }]
}

export default tseslint.config(
  { ignores: ['out/**', 'dist/**', 'node_modules/**', 'docs/**', 'tests/**', 'scripts/**', '*.mjs', '*.ts'] },
  // The rules of the normal lint are not loaded here, so its disable comments would look unused.
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  {
    files: ['src/main/**/*.ts', 'src/shared/**/*.ts', 'src/helper/**/*.ts', 'src/preload/**/*.ts'],
    languageOptions: { parser: tseslint.parser, parserOptions: { project: './tsconfig.node.json', tsconfigRootDir: import.meta.dirname } },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser, parserOptions: { project: './tsconfig.web.json', tsconfigRootDir: import.meta.dirname } },
    // react-hooks is loaded only so that the inline disable comments of the normal lint name a known rule.
    plugins: { '@typescript-eslint': tseslint.plugin, 'react-hooks': reactHooks },
    rules
  }
)
