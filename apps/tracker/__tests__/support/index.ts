// Setup EnvConfig for all tests
// This must run before any modules that use EnvConfig are imported
import { EnvConfig } from '../../src/shared/envConfig.ts';

// Initialize EnvConfig with test values
EnvConfig.initFromValues({
  VITE_API: 'https://api.test.com',
  VITE_CDN_LINK: 'intempt.js',
  VITE_ENV: 'test',
  DEV: false,
});
