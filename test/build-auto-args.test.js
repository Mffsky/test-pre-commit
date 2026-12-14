/**
 * buildAutoArgs 单测：PR 事件判定与增量/全量参数构造（GitHub 双平台适配）。
 *
 * 覆盖两条路径：
 *   1. GitHub `pull_request_target` 事件（注入 GITHUB_BASE_REF）→ PR 增量检查
 *   2. GitHub push 事件（无 baseRef）→ 全量检查
 *
 * 用本地 bare 仓充当 origin，保证用例可离线执行。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('node:test');
const { execFileSync } = require('child_process');

const { buildAutoArgs } = require('../src/index');

/** 在指定目录执行 git 并返回 stdout。 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

/** 构造 work 仓 + bare origin 仓，并把 main 推到 origin（生成 origin/main 远端跟踪 ref）。 */
function setupRepos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pca-autargs-'));
  const work = path.join(root, 'work');
  const bare = path.join(root, 'origin.git');
  fs.mkdirSync(work);
  git(root, ['init', '--bare', '-b', 'main', bare]);
  git(work, ['init', '-b', 'main']);
  git(work, ['config', 'user.email', 'test@example.com']);
  git(work, ['config', 'user.name', 'test']);
  git(work, ['commit', '--allow-empty', '-m', 'init']);
  git(work, ['remote', 'add', 'origin', bare]);
  git(work, ['push', '-u', 'origin', 'main']);
  return { root, work, bare };
}

/** 切换工作目录执行 fn，结束后恢复，避免污染其他用例。 */
function inDir(dir, fn) {
  const orig = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(orig);
  }
}

test('buildAutoArgs：GitHub pull_request_target 事件走 PR 增量检查', () => {
  const { root, work } = setupRepos();
  const origEvent = process.env.GITHUB_EVENT_NAME;
  const origBase = process.env.GITHUB_BASE_REF;
  try {
    process.env.GITHUB_EVENT_NAME = 'pull_request_target';
    process.env.GITHUB_BASE_REF = 'main';
    const result = inDir(work, () => buildAutoArgs(false));
    assert.strictEqual(result.type, 'args');
    assert.ok(result.args.includes('--from-ref origin/main'), `期望增量参数，实际: ${result.args}`);
    assert.ok(result.args.includes('--to-ref HEAD'), `期望 --to-ref HEAD，实际: ${result.args}`);
  } finally {
    if (origEvent === undefined) {
      delete process.env.GITHUB_EVENT_NAME;
    } else {
      process.env.GITHUB_EVENT_NAME = origEvent;
    }
    if (origBase === undefined) {
      delete process.env.GITHUB_BASE_REF;
    } else {
      process.env.GITHUB_BASE_REF = origBase;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildAutoArgs：GitHub push 事件（无 baseRef）走全量检查', () => {
  const { root, work } = setupRepos();
  const origEvent = process.env.GITHUB_EVENT_NAME;
  const origBase = process.env.GITHUB_BASE_REF;
  try {
    process.env.GITHUB_EVENT_NAME = 'push';
    delete process.env.GITHUB_BASE_REF;
    const result = inDir(work, () => buildAutoArgs(false));
    assert.strictEqual(result.type, 'args');
    assert.ok(result.args.includes('--all-files'), `期望全量参数，实际: ${result.args}`);
  } finally {
    if (origEvent === undefined) {
      delete process.env.GITHUB_EVENT_NAME;
    } else {
      process.env.GITHUB_EVENT_NAME = origEvent;
    }
    if (origBase === undefined) {
      delete process.env.GITHUB_BASE_REF;
    } else {
      process.env.GITHUB_BASE_REF = origBase;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
