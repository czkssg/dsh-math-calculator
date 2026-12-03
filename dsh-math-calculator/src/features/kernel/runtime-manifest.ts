/**
 * 内置内核 runtime 的版本、完整性校验与下载源。
 *
 * 本文件由 scripts/pack-kernel-runtime.mjs 产出后手工回填，请勿随意改动
 * sha256 / size —— 它们必须与 GitHub Release 上的实际 asset 一致，否则下载器会拒绝安装。
 *
 * @module dsh-math-calculator/features/kernel/runtime-manifest
 */

/** runtime 包清单。 */
export interface KernelRuntimeManifest {
  /** runtime 版本（与 GitHub Release tag kernel-runtime-v<version> 对应） */
  version: string
  /** 目标平台标签（Windows x64） */
  platform: string
  /** 打包时的 Python 版本 */
  python: string
  /** 打包时四个库的版本 */
  packages: Record<string, string>
  /** 归档文件名 */
  archive: string
  /** 归档字节数（下载后必须完全相等） */
  size: number
  /** 归档 sha256（十六进制） */
  sha256: string
  /** 下载源（按顺序尝试，前面的失败自动换下一个） */
  urls: string[]
}

/** 当前内置 runtime 清单。 */
export const KERNEL_RUNTIME: KernelRuntimeManifest = {
  version: '1.0.1',
  platform: 'win-x64',
  python: '3.12.10',
  packages: { sympy: '1.14.0', numpy: '2.5.5', scipy: '1.18.1', networkx: '3.7' },
  archive: 'localmath-kernel-win-x64-1.0.1.tar.gz',
  size: 67552945,
  sha256: '19feab8dbc274da62c3b0fca66b40b9c752ba1ba83037bc36fa88931e551168e',
  urls: [
    'https://github.com/czkssg/dsh-math-calculator/releases/download/kernel-runtime-v1.0.1/localmath-kernel-win-x64-1.0.1.tar.gz',
    'https://ghproxy.net/https://github.com/czkssg/dsh-math-calculator/releases/download/kernel-runtime-v1.0.1/localmath-kernel-win-x64-1.0.1.tar.gz',
  ],
}
