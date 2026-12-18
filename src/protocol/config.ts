import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ActionPace, SoftErrorRuleConfig } from './ipc.js';

export interface BpConfigFile {
  defaultRole?: string;
  defaultChannel?: 'chrome' | 'msedge' | 'chromium' | 'firefox';
  viewport?: { width: number; height: number };
  headless?: boolean;
  pace?: ActionPace;
  ignoreHTTPSErrors?: boolean;
  baselineDir?: string;
  readyTimeoutMs?: number;
  softErrorRules?: SoftErrorRuleConfig;
  telemetryIgnorePatterns?: string[];
}

const CONFIG_FILENAMES = ['.bprc.json', 'bp.config.json'];

function readJsonFileSafe(filePath: string): Partial<BpConfigFile> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Partial<BpConfigFile>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Loads merged Browser-Pilot configuration from global (~/.browser-pilot/config.json)
 * and nearest project config (.bprc.json or bp.config.json walking upward from startDir).
 */
export function loadBpConfig(startDir = process.cwd()): { config: BpConfigFile; loadedFrom: string[] } {
  const loadedFrom: string[] = [];
  let merged: BpConfigFile = {};

  const bpHome = process.env.BP_HOME ? path.resolve(process.env.BP_HOME) : path.join(os.homedir(), '.browser-pilot');
  const globalCfgPath = path.join(bpHome, 'config.json');
  const globalCfg = readJsonFileSafe(globalCfgPath);
  if (globalCfg) {
    merged = mergeConfigs(merged, globalCfg);
    loadedFrom.push(globalCfgPath);
  }

  // Walk upward from startDir to filesystem root for nearest project config
  let cur = path.resolve(startDir);
  let projectCfgPath: string | undefined;
  for (let depth = 0; depth < 20; depth++) {
    for (const fname of CONFIG_FILENAMES) {
      const cand = path.join(cur, fname);
      if (fs.existsSync(cand)) {
        projectCfgPath = cand;
        break;
      }
    }
    if (projectCfgPath) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (projectCfgPath) {
    const projCfg = readJsonFileSafe(projectCfgPath);
    if (projCfg) {
      merged = mergeConfigs(merged, projCfg);
      loadedFrom.push(projectCfgPath);
    }
  }

  return { config: merged, loadedFrom };
}

function mergeConfigs(base: BpConfigFile, over: Partial<BpConfigFile>): BpConfigFile {
  const out: BpConfigFile = { ...base, ...over };
  if (base.softErrorRules || over.softErrorRules) {
    out.softErrorRules = {
      ...(base.softErrorRules ?? {}),
      ...(over.softErrorRules ?? {}),
    };
  }
  if (base.telemetryIgnorePatterns || over.telemetryIgnorePatterns) {
    out.telemetryIgnorePatterns = Array.from(
      new Set([...(base.telemetryIgnorePatterns ?? []), ...(over.telemetryIgnorePatterns ?? [])])
    );
  }
  return out;
}
