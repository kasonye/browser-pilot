declare const __BP_VERSION__: string | undefined;

/**
 * Single source of truth for Browser-Pilot version across CLI, MCP, Daemon,
 * Perception hot-reload checks, and the injected In-Page Micro-Kernel.
 * Injected automatically from package.json by scripts/build.mjs.
 */
export const BP_VERSION: string =
  typeof __BP_VERSION__ !== 'undefined' ? __BP_VERSION__ : '1.0.0';
