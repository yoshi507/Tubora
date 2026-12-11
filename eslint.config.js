// ESLint flat config (ESLint 9).
//
// NOTE: eslint-plugin-vue, vue-eslint-parser, typescript-eslint and globals
// are not in devDependencies yet (see README / report). This config loads
// them if present and otherwise falls back to linting plain JS/CJS/MJS with
// core rules only, ignoring .ts/.vue files it cannot parse — so `pnpm lint`
// passes today and automatically gets stricter once those packages land:
//   pnpm add -D eslint-plugin-vue vue-eslint-parser typescript-eslint globals @eslint/js
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function optional(name) {
  try {
    return require(name);
  } catch {
    return null;
  }
}

const js = optional('@eslint/js');
const globals = optional('globals');
const tseslint = optional('typescript-eslint');
const pluginVue = optional('eslint-plugin-vue');
const vueParser = optional('vue-eslint-parser');

const browserGlobals = globals?.browser ?? {
  window: 'readonly',
  document: 'readonly',
  navigator: 'readonly',
  localStorage: 'readonly',
  sessionStorage: 'readonly',
  console: 'readonly',
  fetch: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  URL: 'readonly',
  Blob: 'readonly',
  File: 'readonly',
  FormData: 'readonly',
  Headers: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  crypto: 'readonly',
  indexedDB: 'readonly',
  MediaSource: 'readonly',
  HTMLMediaElement: 'readonly',
  HTMLElement: 'readonly',
  Element: 'readonly',
  Event: 'readonly',
  CustomEvent: 'readonly',
  MutationObserver: 'readonly',
  ResizeObserver: 'readonly',
  IntersectionObserver: 'readonly',
  matchMedia: 'readonly',
  location: 'readonly',
  history: 'readonly',
  alert: 'readonly',
  confirm: 'readonly',
  prompt: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  queueMicrotask: 'readonly',
  structuredClone: 'readonly',
  AbortController: 'readonly',
  WebSocket: 'readonly',
  RTCPeerConnection: 'readonly',
  Notification: 'readonly',
};

const nodeGlobals = globals?.node ?? {
  process: 'readonly',
  console: 'readonly',
  Buffer: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  module: 'writable',
  require: 'readonly',
  exports: 'writable',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  URL: 'readonly',
  fetch: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  queueMicrotask: 'readonly',
  structuredClone: 'readonly',
  AbortController: 'readonly',
};

const sharedRules = {
  'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  'no-undef': 'error',
  'no-constant-condition': ['error', { checkLoops: false }],
  eqeqeq: ['warn', 'smart'],
  'no-var': 'error',
  'prefer-const': 'warn',
};

const config = [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'release/**',
      'android/**',
      'ios/**',
      'coverage/**',
      '.vite/**',
      '**/*.min.js',
    ],
  },
];

// Core recommended rules when @eslint/js is available (it currently arrives
// transitively via eslint itself; add it as a direct devDep to be safe).
if (js?.configs?.recommended) {
  config.push(js.configs.recommended);
}

// Plain JS / config files.
config.push({
  files: ['**/*.js', '**/*.mjs'],
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    globals: { ...browserGlobals, ...nodeGlobals },
  },
  rules: sharedRules,
});

// Electron main/preload and other CommonJS.
config.push({
  files: ['**/*.cjs', 'electron/**/*.js'],
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'commonjs',
    globals: nodeGlobals,
  },
  rules: sharedRules,
});

if (tseslint) {
  // typescript-eslint's flat helper returns an array of configs.
  const tsConfigs = tseslint.configs?.recommended ?? [];
  for (const entry of tsConfigs) config.push(entry);
  config.push({
    files: ['**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...browserGlobals, ...nodeGlobals },
    },
    rules: {
      ...sharedRules,
      'no-undef': 'off', // TypeScript already checks this.
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  });
} else {
  // Without a TS parser ESLint cannot even parse .ts files; skip them
  // rather than failing the whole lint run.
  config.push({ ignores: ['**/*.ts'] });
}

if (pluginVue && vueParser) {
  const vueConfigs = pluginVue.configs?.['flat/recommended'] ?? [];
  for (const entry of vueConfigs) config.push(entry);
  config.push({
    files: ['**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tseslint?.parser,
        ecmaVersion: 2022,
        sourceType: 'module',
        extraFileExtensions: ['.vue'],
      },
      globals: browserGlobals,
    },
    rules: {
      'vue/multi-word-component-names': 'off',
      'vue/no-v-html': 'warn',
    },
  });
} else {
  config.push({ ignores: ['**/*.vue'] });
}

config.push({
  files: ['**/*.ts', '**/*.vue', '**/*.cjs', '**/*.js'],
  rules: {
    '@typescript-eslint/no-require-imports': 'off',
    '@typescript-eslint/ban-ts-comment': 'off',
    '@typescript-eslint/no-unused-expressions': 'off',
    'no-useless-assignment': 'off',
    'vue/max-attributes-per-line': 'off',
    'vue/singleline-html-element-content-newline': 'off',
    'vue/html-self-closing': 'off',
    'vue/html-indent': 'off',
    'vue/html-closing-bracket-newline': 'off',
    'vue/first-attribute-linebreak': 'off',
  },
});

export default config;
