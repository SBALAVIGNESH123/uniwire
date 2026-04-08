#!/usr/bin/env node

/**
 * UniWire CLI — Beautiful command-line interface
 * 
 * Usage:
 *   uniwire start [--config path] [--port N]
 *   uniwire check [--config path]
 */

import { Command } from 'commander';
import { loadConfig, validateConfig } from './config';
import { UniWireProxy } from './index';

// ─── ASCII Art Banner ────────────────────────────────────

const BANNER = `
\x1b[38;5;39m  ██╗   ██╗███╗   ██╗██╗██╗    ██╗██╗██████╗ ███████╗\x1b[0m
\x1b[38;5;38m  ██║   ██║████╗  ██║██║██║    ██║██║██╔══██╗██╔════╝\x1b[0m
\x1b[38;5;37m  ██║   ██║██╔██╗ ██║██║██║ █╗ ██║██║██████╔╝█████╗  \x1b[0m
\x1b[38;5;36m  ██║   ██║██║╚██╗██║██║██║███╗██║██║██╔══██╗██╔══╝  \x1b[0m
\x1b[38;5;35m  ╚██████╔╝██║ ╚████║██║╚███╔███╔╝██║██║  ██║███████╗\x1b[0m
\x1b[38;5;34m   ╚═════╝ ╚═╝  ╚═══╝╚═╝ ╚══╝╚══╝ ╚═╝╚═╝  ╚═╝╚══════╝\x1b[0m
\x1b[38;5;245m  ───────────────────────────────────────────────────\x1b[0m
\x1b[38;5;250m  Universal Wire Protocol Proxy v1.0.0\x1b[0m
\x1b[38;5;245m  One protocol to connect them all.\x1b[0m
`;

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  green: '\x1b[38;5;34m',
  red: '\x1b[38;5;196m',
  yellow: '\x1b[38;5;220m',
  blue: '\x1b[38;5;39m',
  cyan: '\x1b[38;5;37m',
  magenta: '\x1b[38;5;165m',
  gray: '\x1b[38;5;245m',
  white: '\x1b[38;5;255m',
};

const BACKEND_ICONS: Record<string, string> = {
  sqlite: '📦',
  mongodb: '🍃',
  redis: '🔴',
  mysql: '🐬',
  postgresql: '🐘',
};

// ─── CLI Setup ───────────────────────────────────────────

const program = new Command();

program
  .name('uniwire')
  .description('Universal Wire Protocol Proxy — Use psql to query any database')
  .version('1.0.0');

// ─── Start Command ───────────────────────────────────────

program
  .command('start')
  .description('Start the UniWire proxy server')
  .option('-c, --config <path>', 'Path to config file')
  .option('-p, --port <number>', 'Override server port', parseInt)
  .option('-v, --verbose', 'Enable debug logging')
  .action(async (opts) => {
    console.log(BANNER);

    // Load config
    const config = loadConfig(opts.config);
    if (opts.port) config.server.port = opts.port;
    if (opts.verbose) config.logging.level = 'debug';

    // Validate
    const errors = validateConfig(config);
    if (errors.length > 0) {
      console.log(`  ${COLORS.red}✗ Configuration errors:${COLORS.reset}`);
      for (const err of errors) {
        console.log(`    ${COLORS.red}• ${err}${COLORS.reset}`);
      }
      process.exit(1);
    }

    // Start proxy
    const proxy = new UniWireProxy(config);

    try {
      const { backendResults } = await proxy.start();

      // Print backend status
      console.log(`\n  ${COLORS.cyan}⬡ Backends${COLORS.reset}`);
      console.log(`  ${COLORS.gray}${'─'.repeat(50)}${COLORS.reset}`);

      for (const [name, success, error] of backendResults) {
        const backendConfig = config.backends[name];
        const icon = BACKEND_ICONS[backendConfig.type] || '📡';
        if (success) {
          const isDefault = name === config.default_backend ? ` ${COLORS.yellow}(default)${COLORS.reset}` : '';
          console.log(`  ${COLORS.green}✓${COLORS.reset} ${icon} ${COLORS.white}${name}${COLORS.reset} ${COLORS.gray}(${backendConfig.type})${COLORS.reset}${isDefault}`);
        } else {
          console.log(`  ${COLORS.red}✗${COLORS.reset} ${icon} ${COLORS.white}${name}${COLORS.reset} ${COLORS.gray}(${backendConfig.type})${COLORS.reset} — ${COLORS.red}${error}${COLORS.reset}`);
        }
      }

      const connectedCount = backendResults.filter(([, s]) => s).length;

      // Print server info
      console.log(`\n  ${COLORS.cyan}⬡ Server${COLORS.reset}`);
      console.log(`  ${COLORS.gray}${'─'.repeat(50)}${COLORS.reset}`);
      console.log(`  ${COLORS.green}●${COLORS.reset} Listening on ${COLORS.bold}${config.server.host}:${config.server.port}${COLORS.reset}`);
      console.log(`  ${COLORS.gray}  ${connectedCount}/${backendResults.length} backends connected${COLORS.reset}`);

      // Print connection examples
      console.log(`\n  ${COLORS.cyan}⬡ Connect${COLORS.reset}`);
      console.log(`  ${COLORS.gray}${'─'.repeat(50)}${COLORS.reset}`);

      for (const [name, success] of backendResults) {
        if (success) {
          console.log(`  ${COLORS.dim}$${COLORS.reset} ${COLORS.white}psql -h localhost -p ${config.server.port} -U uniwire -d ${name}${COLORS.reset}`);
        }
      }

      console.log(`\n  ${COLORS.gray}Press Ctrl+C to stop${COLORS.reset}\n`);

      // Graceful shutdown
      const shutdown = async () => {
        console.log(`\n  ${COLORS.yellow}⏤ Shutting down...${COLORS.reset}`);
        await proxy.stop();
        console.log(`  ${COLORS.green}✓ Goodbye!${COLORS.reset}\n`);
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

    } catch (err: any) {
      console.log(`  ${COLORS.red}✗ Failed to start: ${err.message}${COLORS.reset}`);
      process.exit(1);
    }
  });

// ─── Check Command ───────────────────────────────────────

program
  .command('check')
  .description('Validate configuration and test backend connections')
  .option('-c, --config <path>', 'Path to config file')
  .action(async (opts) => {
    console.log(BANNER);

    const config = loadConfig(opts.config);
    const errors = validateConfig(config);

    console.log(`  ${COLORS.cyan}⬡ Configuration Check${COLORS.reset}`);
    console.log(`  ${COLORS.gray}${'─'.repeat(50)}${COLORS.reset}`);

    if (errors.length > 0) {
      for (const err of errors) {
        console.log(`  ${COLORS.red}✗ ${err}${COLORS.reset}`);
      }
    } else {
      console.log(`  ${COLORS.green}✓ Configuration valid${COLORS.reset}`);
    }

    console.log(`\n  ${COLORS.cyan}⬡ Backend Connectivity${COLORS.reset}`);
    console.log(`  ${COLORS.gray}${'─'.repeat(50)}${COLORS.reset}`);

    const proxy = new UniWireProxy(config);
    const { backendResults } = await proxy.start().catch(() => ({ backendResults: [] as [string, boolean, string?][] }));

    for (const [name, success, error] of backendResults) {
      const backendConfig = config.backends[name];
      const icon = BACKEND_ICONS[backendConfig.type] || '📡';
      if (success) {
        console.log(`  ${COLORS.green}✓${COLORS.reset} ${icon} ${name} — connected`);
      } else {
        console.log(`  ${COLORS.red}✗${COLORS.reset} ${icon} ${name} — ${error}`);
      }
    }

    await proxy.stop();
    console.log();
    process.exit(errors.length > 0 ? 1 : 0);
  });

// ─── Parse ───────────────────────────────────────────────

program.parse(process.argv);

// Show help if no command
if (!process.argv.slice(2).length) {
  console.log(BANNER);
  program.outputHelp();
}
