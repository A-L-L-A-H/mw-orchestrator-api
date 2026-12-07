import baseConfig from './packages/eslint-config/index.js';

export default [
  ...baseConfig,
  {
    files: ['**/*.mjs'],
    languageOptions: {
      // .mjs files in this workspace are Bun scripts, CLI tools, and tests.
      globals: {
        Buffer: 'readonly',
        URL: 'readonly',
        console: 'readonly',
        process: 'readonly',
        performance: 'readonly',
        fetch: 'readonly',
        AbortSignal: 'readonly',
        TextDecoder: 'readonly',
        Bun: 'readonly',
      },
    },
  },
  {
    ignores: [
      '**/dist/**',
      '**/.next*/**',
      '**/node_modules/**',
      '.qoder-tmp/**',
      'services/**',
      'bun.lock',
      '.env*',
    ],
  },
];
