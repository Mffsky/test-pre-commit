'use strict';

/**
 * 分支名归一：把为目标仓解析出的 ref（分支 / tag / 短 sha）归一成"应上报的分支名"。
 * git 调用失败一律降级返回原 ref，不抛异常（fail-open）。
 */

const { execFileSync } = require('child_process');

/** 执行 git 并返回 trim 后的 stdout；失败返回空串。 */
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

/** git 命令退出码是否为 0。 */
function gitSucceeds(cwd, args) {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

/** 从候选分支中挑选上报分支：精确命中优先，否则取第一个；无输入时返回 ref 原值。 */
function pickBranch(branches, ref) {
  if (!ref || !branches || branches.length === 0) return ref || '';
  return branches.includes(ref) ? ref : branches[0];
}

/** 把 ref 归一为分支名：
 * 1. ref 本身是本地分支 → 直接返回；
 * 2. 否则取包含该 ref 的远端分支（去掉 remote 前缀）；
 * 3. 都取不到 → 回落原 ref。
 * @param {string} cwd git 仓目录
 * @param {string} ref 分支 / tag / commitId
 * @returns {string} 上报分支名；ref 为空时为空
 */
function resolveReportedBranch(cwd, ref) {
  if (!ref) return '';

  if (gitSucceeds(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${ref}`])) {
    return ref;
  }

  const branches = gitValue(cwd, ['branch', '-r', '--contains', ref, '--format=%(refname:short)'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^[^/]+\//, ''));

  return pickBranch(branches, ref);
}

module.exports = { pickBranch, resolveReportedBranch };
