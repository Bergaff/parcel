import { defineConfig } from 'vitest/config';

// В Workers тексты статей подключаются как Text modules.
export default defineConfig({
  plugins:[{name:'posts',transform(code,id) {
    if (id.endsWith('.md')) return 'export default '+JSON.stringify(code);
  }}],
});
