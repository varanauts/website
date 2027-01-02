import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://varanaut.com',
  output: 'static',
  trailingSlash: 'never',
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'load',
  },
  build: {
    format: 'file',
  },
});
