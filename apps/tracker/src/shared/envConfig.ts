/**
 * Environment Configuration Utility
 *
 * Centralized management of environment variables that can be initialized
 * from Vite's import.meta.env (production builds) or custom values (tests).
 *
 * Usage:
 *   - Production: EnvConfig.initFromVite() (auto-initialized)
 *   - Tests: EnvConfig.initFromValues({ VITE_API: '...', ... })
 *   - Access: EnvConfig.getApi(), EnvConfig.getEnv(), etc.
 */

/**
 * `import.meta.env` as this SDK reads it: the same field names as {@link EnvConfig},
 * but every one optional, because it is replaced at build time and is absent
 * entirely under plain `tsc` or a direct import. Spelled out rather than left as
 * `any` so that adding a field to `EnvConfig` without wiring it here is a type
 * error instead of a silent `undefined` falling back to the default.
 */
type ViteEnv = Partial<EnvConfig>;

export interface EnvConfig {
  readonly VITE_API: string;
  readonly VITE_CDN_LINK: string;
  readonly VITE_ENV: string;
  readonly DEV: boolean;
}

class EnvConfigManager {
  private static instance: EnvConfig | null = null;
  private static readonly DEFAULT_CONFIG: EnvConfig = {
    VITE_API: '',
    VITE_CDN_LINK: '',
    VITE_ENV: 'production',
    DEV: false,
  };

  /**
   * Initialize from Vite's import.meta.env (used in production builds)
   */
  static initFromVite(): void {
    // The build replaces `import.meta.env` with an object literal; only an unbuilt import has none.
    // No `import.meta &&` guard: in the IIFE bundles it compiles to a script-URL shim.
    const viteEnv: ViteEnv = import.meta.env ?? {};
    this.instance = {
      VITE_API: viteEnv.VITE_API || this.DEFAULT_CONFIG.VITE_API,
      VITE_CDN_LINK: viteEnv.VITE_CDN_LINK || this.DEFAULT_CONFIG.VITE_CDN_LINK,
      VITE_ENV: viteEnv.VITE_ENV || this.DEFAULT_CONFIG.VITE_ENV,
      DEV: viteEnv.DEV !== undefined ? viteEnv.DEV : this.DEFAULT_CONFIG.DEV,
    };
  }

  /**
   * Initialize with custom values (used in tests)
   */
  static initFromValues(config: Partial<EnvConfig>): void {
    this.instance = {
      ...this.DEFAULT_CONFIG,
      ...config,
    };
  }

  /**
   * Get the full environment configuration
   * Auto-initializes with defaults if not initialized (allows safe evaluation during bundling)
   * Tests should call initFromValues() in support/index.ts to override with test values
   */
  static get(): EnvConfig {
    if (!this.instance) {
      // Auto-initialize with defaults to allow safe evaluation during webpack bundling
      // Tests will override this by calling initFromValues() in support/index.ts
      this.instance = { ...this.DEFAULT_CONFIG };
    }
    return this.instance;
  }

  /**
   * Check if EnvConfig has been initialized
   */
  static isInitialized(): boolean {
    return this.instance !== null;
  }

  /**
   * Reset the instance (useful for tests)
   */
  static reset(): void {
    this.instance = null;
  }

  // Individual getters for convenience
  static getApi(): string {
    return this.get().VITE_API;
  }

  static getCdnLink(): string {
    return this.get().VITE_CDN_LINK;
  }

  static getEnv(): string {
    return this.get().VITE_ENV;
  }

  static isDev(): boolean {
    return this.get().DEV;
  }

  /**
   * Check if current environment is production
   */
  static isProduction(): boolean {
    return this.getEnv() === 'production';
  }

  /**
   * Check if current environment is development
   */
  static isDevelopment(): boolean {
    return this.getEnv() === 'development';
  }

  /**
   * Check if current environment is staging
   */
  static isStaging(): boolean {
    return this.getEnv() === 'staging';
  }
}

// Auto-initialize when built by Vite; runs when the module is first imported.
if (import.meta.env) {
  EnvConfigManager.initFromVite();
}

export const EnvConfig = EnvConfigManager;
