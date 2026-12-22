// @ts-check
// Catraca do CI (job lint, passo bloqueante): só regras que apontam defeito real,
// e não formatação. Em 22/12/2026 o src/ estava zerado nelas; qualquer
// ocorrência nova reprova o CI. Para acrescentar uma regra, zere-a antes no src/.
import tseslint from 'typescript-eslint';

export default tseslint.config({
  files: ['src/**/*.ts'],
  ignores: ['src/**/*.spec.ts'],
  languageOptions: {
    parser: tseslint.parser,
    sourceType: 'commonjs',
    parserOptions: {
      projectService: true,
      tsconfigRootDir: import.meta.dirname,
    },
  },
  plugins: { '@typescript-eslint': tseslint.plugin },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  rules: {
    // Promessa sem await/catch: o erro some ou derruba o processo sem log útil
    '@typescript-eslint/no-floating-promises': 'error',
    // Função async passada onde se espera retorno síncrono (ex.: forEach, callback de evento)
    '@typescript-eslint/no-misused-promises': 'error',
  },
});
