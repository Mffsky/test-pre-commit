/**
 * buildAutoArgs 单测：PR 事件判定、增量/全量参数构造与空范围防护（GitHub 双平台适配）。
 *
 * 覆盖四条路径：
 *   1. GitHub `pull_request_target` 事件 + 显式检出 PR head（HEAD 领先 base）→ PR 增量检查
 *   2. GitHub push 事件（无 baseRef）→ 全量检查
 *   3. `pull_request_target` 默认检出 base 分支（HEAD 与 base 相同）→ 空范围告警并失败退出
 *   4. GitCode mr 事件 → PR 增量检查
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

/** 屏蔽被测函数打到控制台的过程日志。 */
function muteConsole(fn) {
  const origLog = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = origLog;
  }
}

/** 保存并替换环境变量，返回恢复函数。 */
function withEnv(name, value) {
  const orig = process.env[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
  return () => {
    if (orig === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = orig;
    }
  };
}

test('buildAutoArgs：GitHub pull_request_target 事件 + 检出 PR head 走 PR 增量检查', () => {
  const { root, work } = setupRepos();
  // 模拟显式检出 PR head：work 新增一个未推送提交，HEAD 领先 origin/main
  git(work, ['commit', '--allow-empty', '-m', 'pr-change']);
  const restoreEvent = withEnv('GITHUB_EVENT_NAME', 'pull_request_target');
  const restoreBase = withEnv('GITHUB_BASE_REF', 'main');
  try {
    const result = inDir(work, () => muteConsole(() => buildAutoArgs(false)));
    assert.strictEqual(result.type, 'args');
    assert.ok(result.args.includes('--from-ref origin/main'), `期望增量参数，实际: ${result.args}`);
    assert.ok(result.args.includes('--to-ref HEAD'), `期望 --to-ref HEAD，实际: ${result.args}`);
  } finally {
    restoreEvent();
    restoreBase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildAutoArgs：GitHub push 事件（无 baseRef）走全量检查', () => {
  const { root, work } = setupRepos();
  const restoreEvent = withEnv('GITHUB_EVENT_NAME', 'push');
  const restoreBase = withEnv('GITHUB_BASE_REF', undefined);
  try {
    const result = inDir(work, () => muteConsole(() => buildAutoArgs(false)));
    assert.strictEqual(result.type, 'args');
    assert.ok(result.args.includes('--all-files'), `期望全量参数，实际: ${result.args}`);
  } finally {
    restoreEvent();
    restoreBase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildAutoArgs：pull_request_target 默认检出 base 分支时增量范围为空，告警并失败退出', () => {
  const { root, work } = setupRepos();
  const restoreEvent = withEnv('GITHUB_EVENT_NAME', 'pull_request_target');
  const restoreBase = withEnv('GITHUB_BASE_REF', 'main');
  const origExit = process.exit;
  const logs = [];
  const origLog = console.log;
  let exitCode = null;
  try {
    process.exit = (code) => {
      exitCode = code;
      throw new Error('__EXIT__');
    };
    console.log = (line) => logs.push(String(line));
    // 不新增提交：HEAD 与 origin/main 相同，模拟 pull_request_target 默认检出 base 分支上下文
    assert.throws(
      () => inDir(work, () => buildAutoArgs(false)),
      /__EXIT__/
    );
    assert.strictEqual(exitCode, 1);
    const output = logs.join('\n');
    assert.ok(output.includes('增量范围为空'), '缺少空范围告警');
    assert.ok(output.includes('pull_request.head.sha'), '缺少检出 PR head 的修复指引');
  } finally {
    process.exit = origExit;
    console.log = origLog;
    restoreEvent();
    restoreBase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildAutoArgs：GitCode mr 事件走 PR 增量检查', () => {
  const { root, work } = setupRepos();
  git(work, ['commit', '--allow-empty', '-m', 'mr-change']);
  const restoreEvent = withEnv('ATOMGIT_EVENT_NAME', 'mr');
  const restoreBase = withEnv('ATOMGIT_BASE_REF', 'main');
  try {
    const result = inDir(work, () => muteConsole(() => buildAutoArgs(false)));
    assert.strictEqual(result.type, 'args');
    assert.ok(result.args.includes('--from-ref origin/main'), `期望增量参数，实际: ${result.args}`);
    assert.ok(result.args.includes('--to-ref HEAD'), `期望 --to-ref HEAD，实际: ${result.args}`);
  } finally {
    restoreEvent();
    restoreBase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
