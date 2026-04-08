/**
 * UniWire — Configuration Loader
 * 
 * Loads and validates YAML configuration with environment variable expansion.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

export interface ServerConfig {
  host: string;
  port: number;
  max_connections: number;
}

export interface LoggingConfig {
  level: 'debug' | 'info' | 'warn' | 'error';
  pretty: boolean;
}

export interface BackendConfig {
  type: 'mongodb' | 'redis' | 'mysql' | 'postgresql' | 'sqlite';
  // MongoDB
  uri?: string;
  // Common
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  // SQLite
  path?: string;
}

export interface UniWireConfig {
  server: ServerConfig;
  logging: LoggingConfig;
  default_backend: string;
  backends: Record<string, BackendConfig>;
}

const DEFAULT_CONFIG: UniWireConfig = {
  server: {
    host: '0.0.0.0',
    port: 5433,
    max_connections: 100,
  },
  logging: {
    level: 'info',
    pretty: true,
  },
  default_backend: 'demo_sqlite',
  backends: {
    demo_sqlite: {
      type: 'sqlite',
      path: './data/demo.db',
    },
  },
};

/**
 * Load configuration from a YAML file.
 * Falls back to defaults if file not found.
 */
export function loadConfig(configPath?: string): UniWireConfig {
  const searchPaths = configPath
    ? [configPath]
    : [
        './uniwire.config.yaml',
        './uniwire.config.yml',
        './config.yaml',
        './config.yml',
      ];

  let rawConfig: any = null;

  for (const p of searchPaths) {
    const resolved = path.resolve(p);
    if (fs.existsSync(resolved)) {
      const content = fs.readFileSync(resolved, 'utf-8');
      // Expand environment variables ${VAR_NAME}
      const expanded = content.replace(/\$\{(\w+)\}/g, (_, varName) => {
        return process.env[varName] || '';
      });
      rawConfig = yaml.load(expanded);
      break;
    }
  }

  if (!rawConfig) {
    return DEFAULT_CONFIG;
  }

  // Merge with defaults
  const config: UniWireConfig = {
    server: {
      ...DEFAULT_CONFIG.server,
      ...(rawConfig.server || {}),
    },
    logging: {
      ...DEFAULT_CONFIG.logging,
      ...(rawConfig.logging || {}),
    },
    default_backend: rawConfig.default_backend || DEFAULT_CONFIG.default_backend,
    backends: rawConfig.backends || DEFAULT_CONFIG.backends,
  };

  return config;
}

/**
 * Validate the configuration.
 * Returns an array of errors (empty = valid).
 */
export function validateConfig(config: UniWireConfig): string[] {
  const errors: string[] = [];

  if (!config.server.port || config.server.port < 1 || config.server.port > 65535) {
    errors.push(`Invalid server port: ${config.server.port}`);
  }

  if (!config.backends || Object.keys(config.backends).length === 0) {
    errors.push('No backends configured');
  }

  if (config.default_backend && !config.backends[config.default_backend]) {
    errors.push(`Default backend '${config.default_backend}' not found in backends`);
  }

  const validTypes = ['mongodb', 'redis', 'mysql', 'postgresql', 'sqlite'];
  for (const [name, backend] of Object.entries(config.backends)) {
    if (!validTypes.includes(backend.type)) {
      errors.push(`Backend '${name}': invalid type '${backend.type}'. Valid: ${validTypes.join(', ')}`);
    }

    switch (backend.type) {
      case 'mongodb':
        if (!backend.uri) errors.push(`Backend '${name}': MongoDB requires 'uri'`);
        break;
      case 'sqlite':
        if (!backend.path) errors.push(`Backend '${name}': SQLite requires 'path'`);
        break;
      case 'mysql':
      case 'postgresql':
        if (!backend.host) errors.push(`Backend '${name}': requires 'host'`);
        break;
    }
  }

  return errors;
}
