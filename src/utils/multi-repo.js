'use strict';

/**
 * 多仓扫描支撑：路径解析 / 仓库标识校验 / URL 清洗 / git 元数据推断。
 *
 * 外部输入（repository / path / ref）先经此处校验再进入 git 命令；
 * git 调用一律走 execFileSync 参数数组，不拼 shell。
 * 所有 git 推断失败均返回空串，由调用方决定是否告警（fail-open，不阻断扫描）。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 完整 git URL：scheme://host/owner/repo(.git)，不含空格与额外路径段，允许尾部斜杠
const FULL_GIT_URL_RE = /^https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/?$/i;
// 短写仓库标识：owner/name
const REPO_SHORT_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// 短写补全 host 的兜底值（平台默认 GitCode）
const DEFAULT_HOST = 'gitcode.com';

/** 执行 git 并返回 trim 后的 stdout；失败返回空串（如 detached HEAD 下 symbolic-ref 非零退出）。 */
function gitValue(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch (e) {
    return '';
  }
}

/** path 输入归一：去除首尾引号；空 / '.' / './' 视同未提供。 */
function normalizePathInput(value) {
  if (!value) return '';
  const trimmed = String(value).trim().replace(/^['"]|['"]$/g, '').trim();
  if (!trimmed || trimmed === '.' || trimmed === './') return '';
  return trimmed;
}

/** 解析扫描根：显式 path 必须存在、是目录，且 realpath 仍在 workspace 内（防 ../ 与符号链接逃逸）。
 * 未提供 path 时返回 workspace 的 realpath。
 * @param {string} workspace 工作区根目录
 * @param {string} input 已归一化的 path 输入（可为空）
 * @returns {string} 扫描根绝对路径
 */
function resolveSourceDir(workspace, input) {
  const ws = fs.realpathSync(workspace);
  if (!input) return ws;

  const abs = path.resolve(ws, input);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`path is not a directory: ${input}`);
  }

  const real = fs.realpathSync(abs);
  if (real !== ws && !real.startsWith(ws + path.sep)) {
    throw new Error(`path escapes workspace: ${input}`);
  }
  return real;
}

/** 是否为完整 git URL。 */
function isFullGitUrl(value) {
  return FULL_GIT_URL_RE.test(String(value || '').trim());
}

/** 是否为 owner/name 短写仓库标识。 */
function isValidRepoShortName(value) {
  return REPO_SHORT_NAME_RE.test(String(value || '').trim());
}

/** 剥掉 URL 内嵌凭证（scheme://user:pass@host/...）与尾部斜杠。
 * 未编码 @ 的密码按最后一个 @ 切分，避免密码里含 @ 时残留。
 * @param {string} raw 原始 URL / remote 地址
 * @returns {string} 可安全输出与记录的 URL
 */
function extractCleanGitUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const withoutCredential = value.replace(/^([a-z]+:\/\/).*@/i, '$1');
  return withoutCredential.replace(/\/+$/, '');
}

/** 从完整 git URL 提取 owner/name（去掉 host 与 .git 后缀）。 */
function extractRepoFullFromGitUrl(url) {
  const clean = extractCleanGitUrl(url);
  const match = clean.match(/^[a-z]+:\/\/[^/]+\/(.+)$/i);
  return match ? match[1].replace(/\.git$/i, '') : '';
}

/** 从完整 git URL 取 host（剥凭证后）。 */
function hostOf(url) {
  const match = extractCleanGitUrl(url).match(/^[a-z]+:\/\/([^/]+)/i);
  return match ? match[1] : '';
}

/** 计算要上报的仓库 URL。
 * repository 非空：完整 URL 直接剥凭证 / 尾斜杠；短写用扫描根 remote 的 host 拼完整 URL。
 * repository 为空：取扫描根 remote（剥凭证）。
 * @param {string} repository repository 输入
 * @param {string} remoteUrl 扫描根 origin remote
 * @returns {string} 完整 URL；都取不到时为空
 * @throws {Error} repository 非空但不是合法形态
 */
function resolveGitUrl(repository, remoteUrl) {
  const remote = extractCleanGitUrl(remoteUrl);
  const input = String(repository || '').trim();
  if (!input) return remote;

  if (isFullGitUrl(input)) return extractCleanGitUrl(input);
  if (isValidRepoShortName(input)) {
    return `https://${hostOf(remote) || DEFAULT_HOST}/${input}`;
  }
  throw new Error(`invalid repository: ${input}`);
}

/** 从扫描根 HEAD 推断 ref：分支名 → detached 精确 tag → 短 sha。
 * @param {string} cwd git 仓目录
 * @param {{allowShortSha?: boolean}} [options] allowShortSha 为 false 时不做短 sha 兜底（单仓保持 tag 行为）
 * @returns {string} ref；取不到为空
 */
function resolveRefFromGit(cwd, options = {}) {
  const allowShortSha = options.allowShortSha !== false;

  const branch = gitValue(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (branch) return branch;

  const tag = gitValue(cwd, ['describe', '--tags', '--exact-match', 'HEAD']);
  if (tag) return tag;

  return allowShortSha ? gitValue(cwd, ['rev-parse', '--short', 'HEAD']) : '';
}

/** 取扫描根 HEAD 提交 ID；git 取不到时回落平台 SHA。 */
function deriveCommitId(cwd, platformSha) {
  return gitValue(cwd, ['rev-parse', 'HEAD']) || String(platformSha || '').trim();
}

/** 多仓门控：显式 repository，或扫描根 remote 指向的仓与平台仓标识不一致。
 * 仅 path 显式不算多仓；remote 不可解析（本地路径 / file://）或平台仓标识异常时保守按单仓处理。
 * @param {string} repository repository 输入
 * @param {string} remoteUrl 扫描根 origin remote
 * @param {string} platformRepo 平台仓标识（owner/name）
 * @returns {boolean}
 */
function isMultiRepoMode(repository, remoteUrl, platformRepo) {
  if (String(repository || '').trim()) return true;

  const remote = extractCleanGitUrl(remoteUrl);
  const platform = String(platformRepo || '').trim();
  if (!isFullGitUrl(remote) || !isValidRepoShortName(platform)) return false;

  return extractRepoFullFromGitUrl(remote) !== platform;
}

module.exports = {
  normalizePathInput,
  resolveSourceDir,
  isFullGitUrl,
  isValidRepoShortName,
  extractCleanGitUrl,
  extractRepoFullFromGitUrl,
  resolveGitUrl,
  resolveRefFromGit,
  deriveCommitId,
  isMultiRepoMode
};
