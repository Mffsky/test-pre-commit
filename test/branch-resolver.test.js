'use strict';

/**
 * branch-resolver 单测：候选分支挑选与 ref → 分支名归一。
 */

const assert = require('assert');
const { test, before, after } = require('node:test');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { pickBranch, resolveReportedBranch } = require('../src/utils/branch-resolver');

let tmpRoot;
let repo;
let plainDir;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pca-branch-'));
  repo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  plainDir = path.join(tmpRoot, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
});

after(() => {
  try {
    fs.rmSync(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100
    });
  } catch (e) {
    // Windows 下开启覆盖率采集时目录句柄释放存在延迟，清理失败不影响断言结果
    console.log(`[WARN] 临时目录清理失败: ${e.message}`);
  }
});

test('pickBranch：精确命中优先，否则取第一个，无候选回落 ref', () => {
  assert.strictEqual(pickBranch(['main', 'release-1.0'], 'release-1.0'), 'release-1.0');
  assert.strictEqual(pickBranch(['main', 'release-1.0'], 'feature/x'), 'main');
  assert.strictEqual(pickBranch([], 'feature/x'), 'feature/x');
  assert.strictEqual(pickBranch(['main'], ''), '');
  assert.strictEqual(pickBranch(undefined, 'main'), 'main');
});

test('resolveReportedBranch：本地分支直接返回，sha 归一为包含它的远端分支', () => {
  assert.strictEqual(resolveReportedBranch(repo, ''), '');
  assert.strictEqual(resolveReportedBranch(repo, 'main'), 'main');
  const shortSha = git(repo, ['rev-parse', '--short', 'HEAD']);
  assert.strictEqual(resolveReportedBranch(repo, shortSha), 'main');
});

test('resolveReportedBranch：git 不可用时回落原 ref', () => {
  assert.strictEqual(resolveReportedBranch(plainDir, 'feature/x'), 'feature/x');
});
