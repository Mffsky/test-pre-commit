'use strict';

/**
 * 多仓扫描单测：纯函数（路径 / URL / 仓标识 / ref / commit / 门控）+ 临时 git fixture。
 * 覆盖 design.md §8 的纯函数、集成与门控矩阵三层。
 */

const assert = require('assert');
const { test, before, after } = require('node:test');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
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
} = require('../src/utils/multi-repo');
const {
  buildAutoArgs,
  validateInputs,
  writeAttributionOutputs,
  readScanInputs,
  resolveRepoPath,
  detectMultiRepo
} = require('../src/index');

const PROJECT_ROOT = path.resolve(__dirname, '..');

const CREDENTIAL_REMOTE = 'https://user:pass@gitcode.com/openlibing/repo-a.git'; // gitleaks:allow -- 测试夹具：内嵌凭证 URL，非真实凭据

let tmpRoot;
let workspace;
let repoA;
let repoB;
let repoC;
let plainDir;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'init']);
}

/** 捕获 console.log 输出后执行 fn，返回 { logs, result }。 */
function capture(fn) {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const result = fn();
    return { logs, result };
  } finally {
    console.log = origLog;
  }
}

function withEnv(env, fn) {
  const backup = {};
  for (const key of Object.keys(env)) {
    backup[key] = process.env[key];
    process.env[key] = env[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key];
      else process.env[key] = backup[key];
    }
  }
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pca-multi-repo-'));
  workspace = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  repoA = path.join(workspace, 'repo-a');
  initRepo(repoA);
  git(repoA, ['remote', 'add', 'origin', CREDENTIAL_REMOTE]);
  git(repoA, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  repoB = path.join(workspace, 'repo-b');
  initRepo(repoB);
  git(repoB, ['tag', '-a', 'v1.0.0', '-m', 'v1.0.0']);
  git(repoB, ['checkout', '-q', '--detach', 'v1.0.0']);

  repoC = path.join(workspace, 'repo-c');
  initRepo(repoC);
  git(repoC, ['checkout', '-q', '--detach', 'HEAD']);

  plainDir = path.join(workspace, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'outside'), { recursive: true });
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

test('normalizePathInput：空值 / . / ./ 视同未提供，引号被剥除', () => {
  assert.strictEqual(normalizePathInput(''), '');
  assert.strictEqual(normalizePathInput('   '), '');
  assert.strictEqual(normalizePathInput('.'), '');
  assert.strictEqual(normalizePathInput('./'), '');
  assert.strictEqual(normalizePathInput("'./'"), '');
  assert.strictEqual(normalizePathInput("'repo-a'"), 'repo-a');
  assert.strictEqual(normalizePathInput('"repo-a"'), 'repo-a');
  assert.strictEqual(normalizePathInput('repo-a/'), 'repo-a/');
});

test('resolveSourceDir：合法子目录返回 realpath，缺失 / 越界抛错', () => {
  assert.strictEqual(resolveSourceDir(workspace, ''), fs.realpathSync(workspace));
  assert.strictEqual(resolveSourceDir(workspace, 'repo-a'), fs.realpathSync(repoA));
  assert.throws(() => resolveSourceDir(workspace, 'missing'), /path is not a directory: missing/);
  assert.throws(() => resolveSourceDir(workspace, '../outside'), /path escapes workspace: \.\.\/outside/);
});

test('isFullGitUrl：仅接受 scheme://host/owner/repo 形态', () => {
  assert.strictEqual(isFullGitUrl('https://gitcode.com/openlibing/repo-a.git'), true);
  assert.strictEqual(isFullGitUrl('https://gitcode.com/openlibing/repo-a.git/'), true);
  assert.strictEqual(isFullGitUrl('http://gitcode.com/openlibing/repo-a'), true);
  assert.strictEqual(isFullGitUrl('gitcode.com/openlibing/repo-a'), false);
  assert.strictEqual(isFullGitUrl('https://bad'), false);
  assert.strictEqual(isFullGitUrl('https://gitcode.com/a/b/c'), false);
  assert.strictEqual(isFullGitUrl(''), false);
});

test('isValidRepoShortName：仅接受 owner/name', () => {
  assert.strictEqual(isValidRepoShortName('openlibing/repo-a'), true);
  assert.strictEqual(isValidRepoShortName('repo-a'), false);
  assert.strictEqual(isValidRepoShortName('o/r/x'), false);
  assert.strictEqual(isValidRepoShortName('ow ner/repo'), false);
  assert.strictEqual(isValidRepoShortName(''), false);
});

test('extractCleanGitUrl：剥内嵌凭证与尾斜杠', () => {
  assert.strictEqual(extractCleanGitUrl(CREDENTIAL_REMOTE), 'https://gitcode.com/openlibing/repo-a.git');
  assert.strictEqual(
    extractCleanGitUrl('https://gitcode.com/openlibing/repo-a//'),
    'https://gitcode.com/openlibing/repo-a'
  );
  assert.strictEqual(extractCleanGitUrl('https://user:p@ss@gitcode.com/o/r.git'), 'https://gitcode.com/o/r.git'); // gitleaks:allow -- 测试夹具：密码含 @ 的剥凭证用例，非真实凭据
  assert.strictEqual(extractCleanGitUrl(''), '');
});

test('extractRepoFullFromGitUrl：去掉 host 与 .git 后缀', () => {
  assert.strictEqual(extractRepoFullFromGitUrl(CREDENTIAL_REMOTE), 'openlibing/repo-a');
  assert.strictEqual(extractRepoFullFromGitUrl('https://gitcode.com/openlibing/repo-a'), 'openlibing/repo-a');
  assert.strictEqual(extractRepoFullFromGitUrl('not-a-url'), '');
});

test('resolveGitUrl：短写补全 host、完整 URL 剥凭证、非法抛错', () => {
  assert.strictEqual(resolveGitUrl('openlibing/repo-b', CREDENTIAL_REMOTE), 'https://gitcode.com/openlibing/repo-b');
  assert.strictEqual(resolveGitUrl('openlibing/repo-b', ''), 'https://gitcode.com/openlibing/repo-b');
  assert.strictEqual(resolveGitUrl('', CREDENTIAL_REMOTE), 'https://gitcode.com/openlibing/repo-a.git');
  assert.strictEqual(resolveGitUrl('https://user:pass@gitcode.com/o/r.git', ''), 'https://gitcode.com/o/r.git'); // gitleaks:allow -- 测试夹具：完整 URL 剥凭证用例，非真实凭据
  assert.strictEqual(resolveGitUrl('', ''), '');
  assert.throws(() => resolveGitUrl('https://bad', CREDENTIAL_REMOTE), /invalid repository: https:\/\/bad/);
});

test('resolveRefFromGit：分支名 → 精确 tag → 短 sha，单仓不做短 sha 兜底', () => {
  assert.strictEqual(resolveRefFromGit(repoA), 'main');
  assert.strictEqual(resolveRefFromGit(repoB), 'v1.0.0');
  assert.match(resolveRefFromGit(repoC), /^[0-9a-f]{7,40}$/);
  assert.strictEqual(resolveRefFromGit(repoC, { allowShortSha: false }), '');
  assert.strictEqual(resolveRefFromGit(plainDir), '');
});

test('deriveCommitId：git 取 HEAD，取不到回落平台 SHA', () => {
  assert.match(deriveCommitId(repoA, ''), /^[0-9a-f]{40}$/);
  assert.strictEqual(deriveCommitId(plainDir, 'plat-sha'), 'plat-sha');
  assert.strictEqual(deriveCommitId(plainDir, ''), '');
});

test('isMultiRepoMode：repository 优先、remote 跨仓才启用、本地路径保守单仓', () => {
  assert.strictEqual(isMultiRepoMode('openlibing/repo-b', '', ''), true);
  assert.strictEqual(isMultiRepoMode('', CREDENTIAL_REMOTE, 'openlibing/repo-b'), true);
  assert.strictEqual(isMultiRepoMode('', CREDENTIAL_REMOTE, 'openlibing/repo-a'), false);
  assert.strictEqual(isMultiRepoMode('', '/tmp/local/repo', 'openlibing/repo-a'), false);
  assert.strictEqual(isMultiRepoMode('', '', ''), false);
});

test('buildAutoArgs：门控矩阵决定最终参数', () => {
  const prEnv = { ATOMGIT_EVENT_NAME: 'mr', ATOMGIT_BASE_REF: 'main' };

  let { result } = capture(() => withEnv({ ATOMGIT_EVENT_NAME: '', ATOMGIT_BASE_REF: '' }, () => buildAutoArgs(false)));
  assert.deepStrictEqual(result, { type: 'args', args: '--all-files' });

  ({ result } = capture(() => withEnv(prEnv, () => buildAutoArgs(true))));
  assert.deepStrictEqual(result, { type: 'args', args: '--all-files' });

  const cwd = process.cwd();
  // 夹具中 origin/main 与 HEAD 同提交（不真实 PR 状态）；新增提交使 HEAD 领先基线，
  // 与 buildAutoArgs 的空范围防护（空增量按失败退出）语义一致
  git(repoA, ['commit', '--allow-empty', '-m', 'pr-change']);
  process.chdir(repoA);
  try {
    ({ result } = capture(() => withEnv(prEnv, () => buildAutoArgs(false))));
  } finally {
    process.chdir(cwd);
  }
  assert.deepStrictEqual(result, {
    type: 'args',
    args: '--from-ref origin/main --to-ref HEAD'
  });
});

test('validateInputs：非法 repository / ref 返回错误信息', () => {
  assert.strictEqual(validateInputs('', ''), '');
  assert.strictEqual(validateInputs('openlibing/repo-a', 'feature/x'), '');
  assert.strictEqual(validateInputs('https://gitcode.com/openlibing/repo-a.git', ''), '');
  assert.match(validateInputs('https://bad', ''), /repository 输入非法/);
  assert.match(validateInputs('', 'feature x'), /ref 输入非法/);
});

test('writeAttributionOutputs：写出三段归属信息，非法 repository 仅告警不中断', () => {
  fs.mkdirSync(path.join(tmpRoot, 'out'), { recursive: true });
  const outputFile = path.join(tmpRoot, 'out', 'output');
  fs.writeFileSync(outputFile, '');
  const cwd = process.cwd();

  const readOutputs = () => {
    const map = {};
    for (const line of fs.readFileSync(outputFile, 'utf8').split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return map;
  };

  process.chdir(repoA);
  try {
    withEnv({ STEP_OUTPUT: outputFile, ATOMGIT_SHA: '', GITHUB_SHA: '' }, () => {
      capture(() => writeAttributionOutputs('', '', true));
    });
    let outputs = readOutputs();
    assert.strictEqual(outputs['git-url'], 'https://gitcode.com/openlibing/repo-a.git');
    assert.strictEqual(outputs['branch-name'], 'main');
    assert.match(outputs['commit-id'], /^[0-9a-f]{40}$/);

    fs.writeFileSync(outputFile, '');
    withEnv({ STEP_OUTPUT: outputFile }, () => {
      capture(() => writeAttributionOutputs('openlibing/repo-b', 'feature/x', true));
    });
    outputs = readOutputs();
    assert.strictEqual(outputs['git-url'], 'https://gitcode.com/openlibing/repo-b');
    assert.strictEqual(outputs['branch-name'], 'feature/x');

    fs.writeFileSync(outputFile, '');
    const { logs } = withEnv({ STEP_OUTPUT: outputFile }, () =>
      capture(() => writeAttributionOutputs('https://bad', '', true))
    );
    outputs = readOutputs();
    assert.strictEqual(outputs['git-url'], '');
    assert.ok(logs.some((line) => line.includes('git-url 解析失败')));
  } finally {
    process.chdir(cwd);
  }

  // 非 git 目录：git 推断全部失败 → branch-name 空、commit-id 回落平台 SHA
  fs.writeFileSync(outputFile, '');
  process.chdir(plainDir);
  try {
    withEnv({ STEP_OUTPUT: outputFile, ATOMGIT_SHA: 'plat-sha' }, () => {
      capture(() => writeAttributionOutputs('', '', true));
    });
  } finally {
    process.chdir(cwd);
  }
  const outputs = readOutputs();
  assert.strictEqual(outputs['branch-name'], '');
  assert.strictEqual(outputs['commit-id'], 'plat-sha');
  assert.strictEqual(outputs['git-url'], '');
});

test('readScanInputs：从 INPUT_* 环境变量读取并归一 path', () => {
  const inputs = withEnv(
    {
      INPUT_REPOSITORY: ' openlibing/repo-a ',
      INPUT_REF: ' main ',
      INPUT_PATH: "'./'"
    },
    () => readScanInputs()
  );
  assert.deepStrictEqual(inputs, {
    repository: 'openlibing/repo-a',
    ref: 'main',
    pathInput: ''
  });
});

test('resolveRepoPath：显式 path 优先、非法 path 只回显输入、无仓库时报错', () => {
  assert.strictEqual(resolveRepoPath(workspace, 'repo-a'), fs.realpathSync(repoA));

  let captured = capture(() => resolveRepoPath(workspace, 'missing'));
  assert.strictEqual(captured.result, '');
  assert.ok(captured.logs.some((line) => line.includes('path 输入非法') && line.includes('missing')));

  const wsRepo = path.join(tmpRoot, 'ws-repo-workspace');
  fs.mkdirSync(path.join(wsRepo, 'repo_workspace'), { recursive: true });
  assert.strictEqual(resolveRepoPath(wsRepo, ''), path.join(wsRepo, 'repo_workspace'));

  const emptyWs = path.join(tmpRoot, 'empty-ws');
  fs.mkdirSync(emptyWs, { recursive: true });
  captured = capture(() => resolveRepoPath(emptyWs, ''));
  assert.strictEqual(captured.result, '');
  assert.ok(captured.logs.some((line) => line.includes('无法确定代码目录')));
});

test('detectMultiRepo：平台仓标识多来源回退，跨仓才启用', () => {
  const cwd = process.cwd();
  process.chdir(repoA);
  try {
    const cases = [
      { ATOMGIT_REPOSITORY: 'openlibing/repo-a' },
      { ATOMGIT_REPOSITORY: '', ATOMGIT_REPO: 'openlibing/repo-a' },
      {
        ATOMGIT_REPOSITORY: '',
        ATOMGIT_REPO: '',
        GIT_REPOSITORY: 'openlibing/repo-a'
      },
      {
        ATOMGIT_REPOSITORY: '',
        ATOMGIT_REPO: '',
        GIT_REPOSITORY: '',
        GITHUB_REPOSITORY: 'openlibing/repo-a'
      },
      {
        ATOMGIT_REPOSITORY: '',
        ATOMGIT_REPO: '',
        GIT_REPOSITORY: '',
        GITHUB_REPOSITORY: ''
      }
    ];
    for (const env of cases) {
      const multi = withEnv(env, () => capture(() => detectMultiRepo('')).result);
      assert.strictEqual(multi, false);
    }
    const multi = withEnv(
      { ATOMGIT_REPOSITORY: 'openlibing/repo-a' },
      () => capture(() => detectMultiRepo('openlibing/repo-b')).result
    );
    assert.strictEqual(multi, true);
  } finally {
    process.chdir(cwd);
  }
});

test('resolveRepoPath：无 repo_workspace 时按 .git 自动定位', { skip: process.platform === 'win32' }, () => {
  const wsFind = path.join(tmpRoot, 'ws-find');
  const nestedRepo = path.join(wsFind, 'repo-x');
  initRepo(nestedRepo);

  const { result } = capture(() => resolveRepoPath(wsFind, ''));
  assert.strictEqual(result, nestedRepo);
});

test('run：单仓全流程写出归属输出并正常结束', { skip: process.platform === 'win32' }, () => {
  const ws = path.join(tmpRoot, 'ws-e2e');
  const repoDir = path.join(ws, 'repo_workspace');
  initRepo(repoDir);
  git(repoDir, ['remote', 'add', 'origin', CREDENTIAL_REMOTE]);
  fs.writeFileSync(path.join(repoDir, '.pre-commit-config.yaml'), 'repos: []\n');

  // 伪造 python：满足 pip 版本探测与 pre-commit 执行，避免测试依赖真实环境
  const fakeBin = path.join(tmpRoot, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, 'python'),
    ['#!/bin/sh', 'case "$*" in', '  *"-m pip --version"*) echo "pip 24.0";;', 'esac', 'exit 0', ''].join('\n'),
    { mode: 0o755 }
  );
  // 伪造 go（不可用）：跳过 Go 代理配置，避免测试改写真实 go env
  fs.writeFileSync(path.join(fakeBin, 'go'), ['#!/bin/sh', 'exit 1', ''].join('\n'), { mode: 0o755 });

  const outputFile = path.join(tmpRoot, 'e2e-output');
  fs.writeFileSync(outputFile, '');

  const result = spawnSync(process.execPath, ['-e', "require('./src/index').run()"], {
    cwd: PROJECT_ROOT,
    env: {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
      WORKSPACE: ws,
      STEP_OUTPUT: outputFile,
      ATOMGIT_REPOSITORY: 'openlibing/repo-a',
      ATOMGIT_EVENT_NAME: '',
      ATOMGIT_BASE_REF: '',
      ATOMGIT_SHA: '',
      PIP_MIRROR_DEFAULT: '',
      GO_PROXY_DEFAULT: '',
      INPUT_REPOSITORY: '',
      INPUT_REF: '',
      INPUT_PATH: '',
      INPUT_EXTRA_ARGS: ''
    },
    encoding: 'utf8'
  });

  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const outputs = fs.readFileSync(outputFile, 'utf8');
  assert.match(outputs, /git-url=https:\/\/gitcode\.com\/openlibing\/repo-a\.git/);
  assert.match(outputs, /branch-name=main/);
  assert.match(outputs, /commit-id=[0-9a-f]{40}/);
});

test('run：非法 repository 在扫描前失败退出', () => {
  const result = spawnSync(process.execPath, ['-e', "require('./src/index').run()"], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      INPUT_REPOSITORY: 'https://bad',
      INPUT_REF: '',
      INPUT_PATH: '',
      INPUT_EXTRA_ARGS: ''
    },
    encoding: 'utf8'
  });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /repository 输入非法/);
});
