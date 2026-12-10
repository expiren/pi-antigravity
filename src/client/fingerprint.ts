import { antigravityEnv } from "../utils/util.js";

export const AGY_CLI_VERSION = "1.5.28";
export const AGY_CLI_CHANGE_LIST = "1040625269";

const OS_TYPE_MAP = new Map<string, string>([
  ["win32", "windows"],
  ["darwin", "darwin"],
  ["linux", "linux"],
]);

const ARCH_MAP = new Map<string, string>([
  ["x64", "amd64"],
  ["ia32", "386"],
  ["arm64", "arm64"],
]);

/** Default User-Agent matching pure Antigravity CLI 1.5.28 wire fingerprint. */
export function defaultUserAgent(
  platform: string = process.platform,
  arch: string = process.arch,
  authMethod = "consumer",
): string {
  const osType = OS_TYPE_MAP.get(platform) ?? (platform || "unknown");
  const normalizedArch = ARCH_MAP.get(arch) ?? (arch || "unknown");
  return `antigravity/cli/${AGY_CLI_VERSION} (aidev_client; os_type=${osType}; arch=${normalizedArch}; cl=${AGY_CLI_CHANGE_LIST}; auth_method=${authMethod})`;
}

/** HTTP headers for Antigravity API requests matching CLI wire traffic. */
export function antigravityHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": antigravityEnv("USER_AGENT") || defaultUserAgent(),
    "Accept-Encoding": "gzip",
  };
}
