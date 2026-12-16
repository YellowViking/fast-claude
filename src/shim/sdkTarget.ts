// Mirrors VS Code 1.150's agent SDK target computation (agentHostMain.js):
//
//   var HUt=new Set(["linux","darwin","win32"]),LUt=new Set(["x64","arm64"]);
//   function Yue(r,i={platform:process.platform,arch:process.arch,libc:j2()}){
//     if(!(!HUt.has(i.platform)||!LUt.has(i.arch)))
//       return i.platform==="linux"&&r.hasSeparateMuslLinuxPackage&&i.libc==="musl"
//         ?`linux-${i.arch}-musl`:`${i.platform}-${i.arch}`}
//   var vf={id:"claude",...,hasSeparateMuslLinuxPackage:!0}
//
// j2() is detect-libc's familySync() on Linux and undefined elsewhere.
import { readFileSync } from 'node:fs';

export type Libc = 'glibc' | 'musl' | undefined;

export interface HostInfo {
  platform: NodeJS.Platform;
  arch: string;
  libc: Libc;
}

const SUPPORTED_PLATFORMS = new Set<string>(['linux', 'darwin', 'win32']);
const SUPPORTED_ARCHES = new Set<string>(['x64', 'arm64']);

/** The Claude SDK package ships a separate musl build on Linux. */
export const CLAUDE_HAS_SEPARATE_MUSL_PACKAGE = true;

export function computeSdkTarget(
  host: HostInfo = currentHost(),
  hasSeparateMuslLinuxPackage = CLAUDE_HAS_SEPARATE_MUSL_PACKAGE,
): string | undefined {
  if (!SUPPORTED_PLATFORMS.has(host.platform) || !SUPPORTED_ARCHES.has(host.arch)) return undefined;
  return host.platform === 'linux' && hasSeparateMuslLinuxPackage && host.libc === 'musl'
    ? `linux-${host.arch}-musl`
    : `${host.platform}-${host.arch}`;
}

export function currentHost(): HostInfo {
  return { platform: process.platform, arch: process.arch, libc: process.platform === 'linux' ? detectLinuxLibc() : undefined };
}

/**
 * Approximates detect-libc's familySync(): the runtime report exposes glibcVersionRuntime
 * only on glibc; failing that, ldd's script names its libc.
 */
export function detectLinuxLibc(): Libc {
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header?.glibcVersionRuntime) return 'glibc';
  } catch {
    // fall through to ldd
  }
  try {
    const ldd = readFileSync('/usr/bin/ldd', 'utf8');
    if (ldd.includes('musl')) return 'musl';
    if (ldd.includes('GNU C Library') || ldd.includes('glibc')) return 'glibc';
  } catch {
    // unknown
  }
  // detect-libc returns null here, and VS Code maps anything but MUSL to glibc.
  return 'glibc';
}
