export interface VitestPresetOptions {
  defineSdkVersion?: boolean;
  environment?: 'jsdom' | 'node';
  include?: string[];
  setupFiles?: string[];
  test?: Record<string, unknown>;
  coverage?: Record<string, unknown>;
  packageJson?: string;
}

export interface VitestPresetConfig {
  define?: Record<string, string>;
  test: Record<string, unknown>;
}

export function createVitestConfig(
  options?: VitestPresetOptions,
): VitestPresetConfig;
