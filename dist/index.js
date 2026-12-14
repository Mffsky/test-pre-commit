/******/ (() => { // webpackBootstrap
/******/ 	var __webpack_modules__ = ({

/***/ 105:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

const { execSync, execFileSync, spawn } = __nccwpck_require__(317);
const fs = __nccwpck_require__(896);
const os = __nccwpck_require__(857);
const path = __nccwpck_require__(928);
const { buildToolSarif, matchToolParser } = __nccwpck_require__(806);
const { sanitizeLogValue } = __nccwpck_require__(900);
const {
  normalizePathInput,
  resolveSourceDir,
  isFullGitUrl,
  isValidRepoShortName,
  resolveGitUrl,
  resolveRefFromGit,
  deriveCommitId,
  isMultiRepoMode
} = __nccwpck_require__(667);
const { resolveReportedBranch } = __nccwpck_require__(610);

// 镜像地址改为环境变量注入（PIP_MIRROR_DEFAULT / GO_PROXY_DEFAULT），源码不再硬编码第三方镜像公网地址；
// 未配置时回退到官方源。PIP_ORIGINAL / GO_PROXY_ORIGINAL 为官方源地址，属功能必需，登记白名单（合规例外）。
const PIP_MIRROR_DEFAULT = process.env.PIP_MIRROR_DEFAULT || '';
const GO_PROXY_DEFAULT = process.env.GO_PROXY_DEFAULT || '';
const PIP_ORIGINAL = 'https://pypi.org/simple'; // gitleaks:allow 官方 PyPI 源，功能必需
const GO_PROXY_ORIGINAL = 'https://proxy.golang.org/'; // gitleaks:allow 官方 Go 代理，功能必需
const SPEED_TEST_TIMEOUT = 5;
let PIP_MIRROR = '';
let GO_PROXY = '';
const PIP_TIMEOUT = '120';

// 报告生成相关常量
const REPORT_DIR_DEFAULT = '/tmp/pre-commit-reports/'; // 各工具扫描报告约定目录（机器临时目录）

function getInput(name) {
  // 兼容连字符与下划线两种命名：report-dir 同时支持 INPUT_REPORT-DIR / INPUT_REPORT_DIR
  const dashKey = `INPUT_${name.toUpperCase().replace(/-/g, '-')}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, '_')}`;
  const val = process.env[dashKey] || process.env[underscoreKey] || '';
  const trimmed = val.trim();

  if (name === 'extra_args' && trimmed) {
    const allowedArgs = ['--all', '--all-files', '--help', '--show-diff-on-failure', '--from-ref', '--to-ref', '--files'];
    const argsWithValue = ['--from-ref', '--to-ref', '--files'];
    const args = trimmed.split(' ');
    let skipNext = false;
    for (const arg of args) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (argsWithValue.includes(arg)) {
        skipNext = true;
        continue;
      }
      if (!allowedArgs.includes(arg) && !arg.startsWith('--')) {
        console.log(`[ERROR] Invalid extra_args: ${sanitizeLogValue(arg)}. Only -- arguments are allowed.`);
        process.exit(1);
      }
    }
  }

  return trimmed;
}

/** 输出 action output（GitHub GITHUB_OUTPUT / GitCode STEP_OUTPUT 双平台机制）。
 * 两平台均为追加式文件写入（key=value 一行），仅环境变量名不同。 */
function setOutput(key, value) {
  const stepOutput = process.env.GITHUB_OUTPUT || process.env.STEP_OUTPUT;
  if (!stepOutput) {
    console.log(`[WARN] GITHUB_OUTPUT/STEP_OUTPUT env not set, skip output: ${key}=${value}`);
    return;
  }
  let filePath;
  try {
    filePath = fs.statSync(stepOutput).isDirectory() ? path.join(stepOutput, 'output') : stepOutput;
  } catch (e) {
    // 文件不存在但父目录有效时按文件路径追加（appendFileSync 自动创建）
    const parentDir = path.dirname(stepOutput);
    if (!(fs.existsSync(parentDir) && fs.statSync(parentDir).isDirectory())) {
      console.log(`[WARN] GITHUB_OUTPUT/STEP_OUTPUT path is invalid, skip output: ${key}=${value}`);
      return;
    }
    filePath = stepOutput;
  }
  fs.appendFileSync(filePath, `${key}=${value}\n`, 'utf-8');
  console.log(`[OUTPUT] ${key}=${value}`);
}

function exec(cmd) {
  console.log(`> ${sanitizeLogValue(cmd)}`);
  execSync(cmd, { stdio: 'inherit', shell: '/bin/bash' });
}

function execFile(cmd, args, options = {}) {
  console.log(`> ${sanitizeLogValue(cmd)} ${sanitizeLogValue(args.join(' '))}`);
  const spawnOptions = { stdio: 'inherit', cwd: options.cwd };
  // 仅在显式传入时覆盖 env（兼容路径下 token 经环境变量传给 askpass 子进程，不出现在命令行）
  if (options.env) spawnOptions.env = options.env;
  execFileSync(cmd, args, spawnOptions);
}

function sanitizePath(pathStr) {
  return pathStr.replace(/(\d+\.\d+\.\d+\.\d+)/g, '[IP_ADDRESS]');
}

// 数组传参执行，不经 shell 解析（Ref issue #26）；stderr 丢弃，仅捕获 stdout
function execCapture(argv) {
  try {
    return execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return '';
  }
}

function testUrlSpeed(url) {
  const result = execCapture(['curl', '-s', '-o', '/dev/null', '-w', '%{time_total}', '--max-time', String(SPEED_TEST_TIMEOUT), url]);
  if (!result) return -1;
  const seconds = parseFloat(result);
  if (isNaN(seconds) || seconds <= 0) return -1;
  return Math.round(seconds * 1000);
}

function detectMirrorConfig() {
  console.log('[INFO] 开始网络测速，选择最快的源...');

  // 镜像地址由环境变量注入；未配置时跳过镜像测速，直接使用官方源
  if (!PIP_MIRROR_DEFAULT) {
    PIP_MIRROR = PIP_ORIGINAL;
    console.log('[INFO] 未配置 PIP_MIRROR_DEFAULT 环境变量，使用 PyPI 官方源');
  } else {
    const pipOriginalMs = testUrlSpeed(PIP_ORIGINAL);
    const pipMirrorMs = testUrlSpeed(PIP_MIRROR_DEFAULT);

    console.log(`[INFO] PyPI 源站 (${PIP_ORIGINAL}) 响应: ${pipOriginalMs >= 0 ? pipOriginalMs + 'ms' : '超时/不可达'}`);
    console.log(`[INFO] 配置镜像 (${PIP_MIRROR_DEFAULT}) 响应: ${pipMirrorMs >= 0 ? pipMirrorMs + 'ms' : '超时/不可达'}`);

    if (pipOriginalMs < 0 && pipMirrorMs < 0) {
      PIP_MIRROR = PIP_ORIGINAL;
      console.log('[WARN] PyPI 源站和镜像均不可达，默认使用源站');
    } else if (pipOriginalMs < 0) {
      PIP_MIRROR = PIP_MIRROR_DEFAULT;
      console.log('[INFO] PyPI 源站不可达，使用配置镜像');
    } else if (pipMirrorMs < 0) {
      PIP_MIRROR = PIP_ORIGINAL;
      console.log('[INFO] 配置镜像不可达，使用 PyPI 源站');
    } else if (pipOriginalMs <= pipMirrorMs) {
      PIP_MIRROR = PIP_ORIGINAL;
      console.log(`[OK] PyPI 源站更快 (${pipOriginalMs}ms <= ${pipMirrorMs}ms)，使用源站`);
    } else {
      PIP_MIRROR = PIP_MIRROR_DEFAULT;
      console.log(`[OK] 配置镜像更快 (${pipMirrorMs}ms < ${pipOriginalMs}ms)，使用镜像`);
    }
  }

  const goVersion = execCapture(['go', 'version']);
  if (goVersion) {
    if (!GO_PROXY_DEFAULT) {
      GO_PROXY = GO_PROXY_ORIGINAL;
      console.log('[INFO] 未配置 GO_PROXY_DEFAULT 环境变量，使用 Go 官方代理');
    } else {
      const goOriginalMs = testUrlSpeed(GO_PROXY_ORIGINAL);
      const goMirrorMs = testUrlSpeed(GO_PROXY_DEFAULT);

      console.log(`[INFO] Go 源站 (${GO_PROXY_ORIGINAL}) 响应: ${goOriginalMs >= 0 ? goOriginalMs + 'ms' : '超时/不可达'}`);
      console.log(`[INFO] 配置镜像 (${GO_PROXY_DEFAULT}) 响应: ${goMirrorMs >= 0 ? goMirrorMs + 'ms' : '超时/不可达'}`);

      if (goOriginalMs < 0 && goMirrorMs < 0) {
        GO_PROXY = GO_PROXY_ORIGINAL;
        console.log('[WARN] Go 源站和镜像均不可达，默认使用源站');
      } else if (goOriginalMs < 0) {
        GO_PROXY = GO_PROXY_DEFAULT;
        console.log('[INFO] Go 源站不可达，使用配置镜像');
      } else if (goMirrorMs < 0) {
        GO_PROXY = GO_PROXY_ORIGINAL;
        console.log('[INFO] 配置镜像不可达，使用 Go 源站');
      } else if (goOriginalMs <= goMirrorMs) {
        GO_PROXY = GO_PROXY_ORIGINAL;
        console.log(`[OK] Go 源站更快 (${goOriginalMs}ms <= ${goMirrorMs}ms)，使用源站`);
      } else {
        GO_PROXY = GO_PROXY_DEFAULT;
        console.log(`[OK] 配置镜像更快 (${goMirrorMs}ms < ${goOriginalMs}ms)，使用镜像`);
      }
    }
  } else {
    GO_PROXY = GO_PROXY_ORIGINAL;
    console.log('[INFO] Go 未安装，跳过 Go 代理测速');
  }
}

/** 为兼容路径的 git fetch 生成 GIT_ASKPASS 凭证脚本（gc_token 已废弃，仅存量调用方使用）。
 * 脚本写在系统临时目录，token 经环境变量 PRE_COMMIT_GC_TOKEN 传给 askpass 子进程，
 * 不出现在进程命令行参数，也不写入被检仓 .git/config。
 * @param {string} token 用户凭证
 * @returns {(string|null)} askpass 脚本绝对路径；token 为空时返回 null */
function createGitAskpass(token) {
  if (!token) return null;
  const scriptPath = path.join(os.tmpdir(), `gc-askpass-${process.pid}.sh`);
  const scriptContent = [
    '#!/bin/sh',
    'case "$1" in',
    '  Username*) echo "oauth2" ;;',
    '  *) echo "$PRE_COMMIT_GC_TOKEN" ;;',
    'esac',
    ''
  ].join('\n');
  fs.writeFileSync(scriptPath, scriptContent, { mode: 0o700 });
  return scriptPath;
}

/** 删除 GIT_ASKPASS 凭证脚本（任务结束立即清理，避免临时残留）。 */
function removeGitAskpass(scriptPath) {
  if (!scriptPath) return;
  try {
    fs.rmSync(scriptPath, { force: true });
  } catch (e) {
    console.log(`[WARN] 清理 GIT_ASKPASS 脚本失败: ${sanitizePath(String(scriptPath))}`);
  }
}

/** 基线 ref 缺失且回退 fetch 失败时，输出可直接照抄的配置修复指引。
 * @param {string} baseRef PR 目标分支 */
function printBaseRefFixHint(baseRef) {
  const safeRef = sanitizeLogValue(baseRef);
  const lines = [
    '基线 ref 解析失败，PR 增量检查无法运行。',
    `修复方式：在 checkout 步骤显式配置 fetch-depth: 0（全量检出会生成 origin/${safeRef}）。`,
    '  - name: Checkout repository',
    '    uses: checkout',
    '    with:',
    '      fetch-depth: 0',
    '原因：未生成基线远端 ref，且未传入 gc_token，回退 git fetch 无可用凭证（托管 checkout 默认不持久化凭证）。',
    '存量 workflow 仍可继续传入 gc_token（兼容保留），但建议迁移为 fetch-depth: 0 后删除该输入。',
  ];
  lines.forEach((line) => console.log(`[ERROR] ${line}`));
}

/** 浅克隆下基线历史不完整，增量口径可能退化，输出提示但不阻断。
 * 覆盖「origin/<baseRef> 存在但历史仍是浅的」中间态（如 fetch-depth: 1 且回退 fetch 成功）。 */
function warnIfShallowClone() {
  const shallow = execCapture(['git', 'rev-parse', '--is-shallow-repository']);
  if (shallow === 'true') {
    console.log('[WARN] 当前仓库为浅克隆（shallow），基线历史不完整');
    console.log('[WARN] 增量比较可能退化为近似全量或无法定位 merge-base；建议在 checkout 步骤配置 fetch-depth: 0');
  }
}

/** 解析 PR 增量比较的基线 ref。
 * 优先使用 checkout 全量检出（fetch-depth: 0）已生成的远端基线 ref origin/<baseRef>；
 * 缺失时若存量调用方仍传入 gc_token（已废弃，仅兼容），走原 askpass 认证 fetch 路径并打印废弃警告；
 * 否则做无凭证 fetch（开源仓场景匿名可拉取），失败即 fail-closed。
 * @param {string} baseRef PR 目标分支
 * @returns {string} 可作为 pre-commit --from-ref 的 ref */
function resolveBaseRef(baseRef) {
  const baseSha = execCapture(['git', 'rev-parse', '--verify', '--quiet', `origin/${baseRef}`]);
  if (baseSha) {
    console.log(`[INFO] 使用已检出的基线 ref origin/${baseRef} (${sanitizeLogValue(baseSha.slice(0, 8))}) 做增量比较`);
    warnIfShallowClone();
    return `origin/${baseRef}`;
  }

  console.log(`[WARN] 未找到基线 ref origin/${sanitizeLogValue(baseRef)}，回退为直接 fetch 目标分支`);
  console.log('[WARN] 原因：checkout 未做全量检出（fetch-depth: 0），未生成基线远端 ref');

  const gcToken = getInput('gc_token');
  if (gcToken) {
    // 兼容存量调用方：仍传入 gc_token 时保持原有的 askpass 认证 fetch 行为
    console.log('[DEPRECATED] gc_token 输入已废弃（仅兼容保留）；建议 checkout 配置 fetch-depth: 0 后删除该输入');
    const askpassScript = createGitAskpass(gcToken);
    try {
      execFile('git', ['fetch', 'origin', baseRef], {
        env: askpassScript
          ? { ...process.env, GIT_ASKPASS: askpassScript, PRE_COMMIT_GC_TOKEN: gcToken, GIT_TERMINAL_PROMPT: '0' }
          : process.env
      });
    } catch (e) {
      console.log(`[ERROR] 拉取目标分支 ${sanitizeLogValue(baseRef)} 失败: ${sanitizeLogValue(e.message)}`);
      console.log('[ERROR] 请确认 gc_token 具备读取目标分支权限，或在 checkout 配置 fetch-depth: 0 后删除该输入');
      process.exit(1);
    } finally {
      // 无论 fetch 成功与否都立即清理凭证脚本，缩小 token 暂存时间窗
      removeGitAskpass(askpassScript);
    }
    warnIfShallowClone();
    return 'FETCH_HEAD';
  }

  try {
    execFile('git', ['fetch', 'origin', baseRef]);
  } catch (e) {
    console.log(`[ERROR] 拉取目标分支 ${sanitizeLogValue(baseRef)} 失败: ${sanitizeLogValue(e.message)}`);
    printBaseRefFixHint(baseRef);
    process.exit(1);
  }
  warnIfShallowClone();
  return 'FETCH_HEAD';
}

/** 判断 fromRef..HEAD 的增量提交范围是否为空（HEAD 为 fromRef 的祖先或两者相同）。
 * 空范围意味着 pre-commit 没有文件可检查，会以「0 文件、成功」退出造成假绿灯。
 * 典型场景：pull_request_target 事件运行在 base 分支上下文，workflow 未显式检出 PR head
 * 时 HEAD 与 origin/<baseRef> 指向同一提交（见检视意见 d25ede16）。
 * @param {string} fromRef 增量基线 ref
 * @returns {boolean} 增量范围为空返回 true */
function isIncrementalRangeEmpty(fromRef) {
  try {
    const count = execFileSync('git', ['rev-list', '--count', `${fromRef}..HEAD`], { encoding: 'utf-8' }).trim();
    return Number(count) === 0;
  } catch (e) {
    // ref 不可解析等异常不阻断正常流程（resolveBaseRef 已保证基线 ref 可用）
    return false;
  }
}

/** 构造 pre-commit 运行参数。
 * 优先级：extra_args（调用方已提前处理）> 多仓全量 > 单仓 PR 增量 > 默认全量。
 * @param {boolean} multiRepo 是否多仓模式（多仓固定全量，不做单仓 PR 增量）
 */
function buildAutoArgs(multiRepo) {
  const eventName = (process.env.GITHUB_EVENT_NAME || process.env.ATOMGIT_EVENT_NAME || '').toLowerCase();
  const baseRef = process.env.GITHUB_BASE_REF || process.env.ATOMGIT_BASE_REF || '';
  console.log(`[INFO] 当前事件: ${eventName || '(未知)'}, 目标分支: ${sanitizeLogValue(baseRef) || '(无)'}`);

  if (multiRepo) {
    console.log('[INFO] 多仓模式：固定使用 --all-files 全量检查（不做单仓 PR 增量）');
    return { type: 'args', args: '--all-files' };
  }

  if ((eventName === 'mr' || eventName.startsWith('pull_request') || eventName === 'note') && baseRef) {
    console.log(`[INFO] 检测到 PR 事件，目标分支: ${sanitizeLogValue(baseRef)}`);

    // 增量基线由 checkout 全量检出生成（fetch-depth: 0），插件不注入任何凭证
    const fromRef = resolveBaseRef(baseRef);

    // 空范围防护：pull_request_target 等事件默认检出 base 分支提交时 HEAD 与基线相同，
    // --from-ref/--to-ref 增量范围为空，pre-commit 会「0 文件、成功」退出造成假绿灯。
    // 检测到空范围即明确告警并按失败退出，避免空范围绿灯（见检视意见 d25ede16）。
    if (isIncrementalRangeEmpty(fromRef)) {
      console.log(`[ERROR] 增量范围为空：HEAD 与基线 ${sanitizeLogValue(fromRef)} 之间无新增提交。`);
      console.log('[ERROR] 这通常发生在 pull_request_target 事件默认检出 base 分支提交的场景。');
      console.log('[ERROR] 请在工作流 checkout 中显式检出 PR head（如 ref: ${{ github.event.pull_request.head.sha }}），或改用 --all-files 全量检查。');
      process.exit(1);
    }

    console.log(`[INFO] 使用 --from-ref ${fromRef} --to-ref HEAD 增量检查`);
    return { type: 'args', args: `--from-ref ${fromRef} --to-ref HEAD` };
  }

  console.log('[INFO] 非 PR 事件，使用 --all-files 检查全量文件');
  return { type: 'args', args: '--all-files' };
}

/**
 * 流式执行子进程：实时转发 stdout/stderr 到控制台，同时完整累积输出文本。
 * 不使用 spawnSync：其默认 maxBuffer 仅 1MB，大型项目（如 C 项目 clang-tidy 全量检查）
 * 输出超限时会被硬截断并抛 ERR_CHILD_PROCESS_STDIO_MAXBUFFER，导致：
 *   1) 误判为"钩子安装/环境错误"（sp.error 非空 → failureType=install）；
 *   2) 日志兜底解析（parsePreCommitLog / generateFallbackSarif）依据缺失。
 * @param {string} command 可执行文件
 * @param {string[]} args 命令行参数
 * @param {object} [options] spawn 选项（如 cwd）
 * @returns {Promise<{status: (number|null), error: (Error|undefined), output: string}>}
 */
function runStreaming(command, args, options = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let sp;
    try {
      sp = spawn(command, args, { cwd: options.cwd });
    } catch (e) {
      done({ status: null, error: e, output });
      return;
    }

    sp.stdout.setEncoding('utf8');
    sp.stderr.setEncoding('utf8');
    // 防御：子进程管道异常中断（如被强杀）时流可能触发 error，未监听会抛未捕获异常导致 action 崩溃
    sp.stdout.on('error', (err) => {
      console.log(`[WARN] pre-commit 输出流异常（stdout）: ${err.message}`);
    });
    sp.stderr.on('error', (err) => {
      console.log(`[WARN] pre-commit 输出流异常（stderr）: ${err.message}`);
    });
    sp.stdout.on('data', (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    sp.stderr.on('data', (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    sp.on('error', (err) => done({ status: null, error: err, output }));
    sp.on('close', (code, signal) => {
      if (code === null && signal) {
        console.log(`[WARN] pre-commit 子进程被信号终止: ${signal}`);
      }
      done({ status: code, error: undefined, output });
    });
  });
}

async function runPreCommit(cmdResult, runner = runStreaming) {
  if (cmdResult.type === 'skip') {
    console.log('[OK] 无需检查');
    return { failed: false, output: '' };
  }

  // 流式捕获 pre_commit run 的输出（stdout+stderr），实时转发控制台且完整累积，
  // 供用户未提供 SARIF 时的日志兜底解析；不使用 spawnSync 以免 maxBuffer 截断大输出。
  const runArgs = cmdResult.type === 'file'
    ? ['-m', 'pre_commit', 'run', '--files', ...cmdResult.files]
    : ['-m', 'pre_commit', 'run', ...cmdResult.args.split(' ')];
  console.log(`> python ${sanitizeLogValue(runArgs.join(' '))}`);

  const { status, error, output } = await runner('python', runArgs, { cwd: process.cwd() });

  const checkFailed = status !== 0;
  if (checkFailed) {
    // 区分"检查出告警"与"钩子安装/环境失败"：
    //  - 检查出告警：钩子正常运行，输出含标准 "xxx....Failed" 钩子状态行（parsePreCommitLog 可解析出失败钩子）
    //  - 安装/环境失败：spawn 失败、无失败钩子状态行，或输出含 pre-commit 未预期错误标志
    const hasFailureHooks = parsePreCommitLog(output).length > 0;
    const unexpectedError = /An unexpected error has occurred|Failed to install|InstallError|error occurred/i.test(output);
    const installError = error !== undefined || !hasFailureHooks || unexpectedError;

    if (installError) {
      console.log('[ERROR] pre-commit 执行失败（钩子安装或环境错误），任务按失败状态退出');
      console.log('[INFO] 请检查网络连通性、钩子仓库地址（建议 GitCode 镜像仓）、.pre-commit-config.yaml 配置后重试');
      console.log('      详细错误可查看 pre-commit 日志: ~/.cache/pre-commit/pre-commit.log');
      console.log('\n[INFO] 如需了解更多 pre-commit 配置等信息，请查阅项目 README 的「更多文档」章节');
      return { failed: true, output, failureType: 'install' };
    }

    // 检查出告警（钩子正常运行但发现问题）
    console.log('[ERROR] pre-commit 检查发现告警');
    console.log('\n[INFO] 请在本地执行以下命令修复后重新提交:');
    console.log('1. 安装/初始化环境');
    console.log('   pip install pre-commit && pre-commit install --install-hooks');
    console.log('2. 检查并修复变更文件');
    if (cmdResult.type === 'file') {
      console.log(`   pre-commit run --files ${sanitizeLogValue(cmdResult.files.join(' '))}`);
    } else {
      console.log('   pre-commit run --all-files');
    }
    console.log('\n[INFO] 如需了解更多告警屏蔽、pre-commit配置等信息，请查阅项目 README 的「更多文档」章节');
    // 不在此退出：pre-commit 失败时扫描报告同样有价值，报告上传完成后由 run() 统一按失败状态退出
    return { failed: true, output, failureType: 'check' };
  }
  console.log('[OK] pre-commit 检查通过');
  console.log('[INFO] 如需了解更多告警屏蔽、pre-commit配置等信息，请查阅项目 README 的「更多文档」章节');
  return { failed: false, output, failureType: 'none' };
}

/** 解析 pre-commit 运行日志，提取失败的钩子（兜底 SARIF 数据源）。
 * pre-commit 标准输出格式：
 *   trailing whitespace.................................................Failed
 *   - hook id: trailing-whitespace
 *   - exit code: 1
 *
 *     Files were modified by this hook. Additional output:
 *
 *     src/foo.py
 *   detect-secrets-report................................................Passed
 * @returns {Array<{hookId: string, exitCode: (number|null), message: string, files: string[]}>}
 */
function parsePreCommitLog(output) {
  const failures = [];
  const lines = String(output || '').split('\n');
  // hook id 可能含空格（如 "trailing whitespace"），非贪婪捕获 + 至少 3 个点分隔状态
  const hookLineRe = /^(.+?)\s*\.{3,}\s*(Failed|Passed)\s*$/;
  // 疑似文件路径：单 token，可带 :line / :line:col 后缀（flake8/eslint 等 "path:1:1: msg" 只取 path 段）
  const pathLikeRe = /^[^\s:=]+$/;

  let current = null;      // 当前失败的钩子
  let collecting = false;  // 是否在收集失败钩子的输出块

  for (const line of lines) {
    const m = line.match(hookLineRe);
    if (m) {
      if (m[2] === 'Failed') {
        current = { hookId: m[1].trim(), exitCode: null, message: '', files: [], lines: [] };
        failures.push(current);
      } else {
        current = null;
      }
      collecting = false;
      continue;
    }
    if (!current) continue;

    const hookIdMatch = line.match(/^-\s*hook id:\s*(\S+)/);
    if (hookIdMatch) {
      current.hookId = hookIdMatch[1];
      collecting = true;
      continue;
    }
    const exitMatch = line.match(/^-\s*exit code:\s*(\d+)/);
    if (exitMatch) {
      current.exitCode = parseInt(exitMatch[1], 10);
      continue;
    }
    if (!collecting) continue;

    const trimmed = line.trim();
    if (!trimmed || /^-{3,}$/.test(trimmed)) continue;
    // 跳过 " - xxx" 元信息行（"- hook id"/"- exit code" 已在上方处理）；但 "--> path:line:col"
    // 是 rust-clippy 的位置行，以 "-" 开头但属有效输出，需保留
    if (/^-\s*\S/.test(trimmed) && !trimmed.startsWith('-->')) continue;
    // 收集输出块原始行（供按工具解析器使用）
    current.lines.push(trimmed);
    // detect-secrets 输出 "Filename: .env" → 提取文件（行可能带前导空格，用 trimmed 匹配）
    const fnMatch = trimmed.match(/^Filename:\s*(\S+)/);
    if (fnMatch) {
      if (current.files.length < 50) current.files.push(fnMatch[1]);
      continue;
    }
    // "Files were modified by this hook." / "Additional output:" 等说明行不作为文件，但可作 message 上下文
    if (pathLikeRe.test(trimmed) && !/^(Files|Additional|All|Total|skipping|Skipping)/i.test(trimmed)) {
      if (current.files.length < 50) current.files.push(trimmed);
    } else if (current.message.length === 0) {
      current.message = trimmed.slice(0, 300);
    }
  }
  return failures;
}

/** 由 pre-commit 运行日志按工具维度补齐兜底 SARIF 文件，写入报告目录。
 * 每个失败钩子按规则处理：
 *   1. 用户已提供该工具 sarif 文件（报告目录中存在 <tool>.sarif）→ 直接使用，跳过日志解析
 *   2. 未提供，且工具在支持列表（第一批：clang-tidy/bandit/gosec/spotbugs/rust-clippy/eslint/gitleaks/detect-secrets）
 *      → 解析日志生成 <tool>.sarif
 *   3. 未提供且不支持 → 不生成报告，仅提示 "<工具> 工具未查询到 sarif 文件，且暂不支持日志自动解析"
 * @param {string} preCommitOutput pre_commit run 的捕获输出（stdout+stderr）
 * @param {string[]} [existingSarifNames] 报告目录中已有的 *.sarif 文件名（用户提供的报告）
 * @returns {string[]} 新生成的兜底文件名数组（可能为空） */
function generateFallbackSarif(preCommitOutput, existingSarifNames) {
  const failures = parsePreCommitLog(preCommitOutput);
  if (failures.length === 0) return [];
  console.log(`[INFO] pre-commit 日志解析到 ${failures.length} 个失败钩子: ${failures.map(f => f.hookId).join(', ')}`);

  const reportDir = getInput('report-dir') || REPORT_DIR_DEFAULT;
  // 报告目录可能不存在（纯拦截钩子不生成报告），兜底生成前确保目录可写
  fs.mkdirSync(reportDir, { recursive: true });
  const generated = [];

  // 用户已提供的 sarif 文件名集合（小写），用于判断"该工具用户是否已输出 sarif"
  const existing = new Set((existingSarifNames || []).map(n => String(n).toLowerCase()));

  const writeSarif = (name, sarifObj) => {
    try {
      // uri 归一化与代码上下文补齐由 openlibing-upload-sarif 在上传前完成，此处直接写盘
      fs.writeFileSync(path.join(reportDir, name), JSON.stringify(sarifObj, null, 2), 'utf-8');
      generated.push(name);
      return true;
    } catch (e) {
      console.log(`[WARN] 生成兜底 SARIF 写入失败 (${name}): ${e.message}`);
      return false;
    }
  };

  for (const f of failures) {
    const parser = matchToolParser(f.hookId);
    const toolName = parser ? parser.toolName : String(f.hookId || '').toLowerCase();
    // 规则1：该工具用户已输出 sarif → 直接使用，跳过日志解析
    if (existing.has(`${toolName}.sarif`)) {
      console.log(`[INFO] ${toolName} 已提供 sarif 文件，直接使用: ${toolName}.sarif`);
      continue;
    }
    // 规则2：支持日志解析的工具 → 解析日志生成 <tool>.sarif
    if (parser) {
      const findings = parser.parse(f.lines || []);
      const sarifObj = buildToolSarif(parser.toolName, findings);
      if (sarifObj) {
        const name = `${parser.toolName}.sarif`;
        if (writeSarif(name, sarifObj)) {
          console.log(`[INFO] 已按 ${parser.toolName} 解析日志生成兜底 SARIF（${findings.length} 条问题）: ${name}`);
        }
      } else {
        console.log(`[WARN] ${parser.toolName} 日志中未解析到可识别的问题条目`);
      }
    } else {
      // 规则3：未提供 sarif 且不支持日志解析 → 仅提示
      console.log(`[WARN] ${toolName} 工具未查询到 sarif 文件，且暂不支持日志自动解析`);
    }
  }
  return generated;
}

/** 是否为 PR 类型触发（门禁场景：pre-commit 检查失败必须退出阻塞合并）。
 * 与 buildAutoArgs 的 PR 判断保持一致。 */
function isPrEvent() {
  const eventName = (process.env.GITHUB_EVENT_NAME || process.env.ATOMGIT_EVENT_NAME || '').toLowerCase();
  const baseRef = process.env.GITHUB_BASE_REF || process.env.ATOMGIT_BASE_REF || '';
  return (eventName === 'mr' || eventName.startsWith('pull_request') || eventName === 'note') && baseRef;
}

/** 清理默认报告目录中的历史残留 SARIF（Ref issue #43）。
 * 默认目录固定为 /tmp/pre-commit-reports/，成功路径会保留报告供后续
 * openlibing-upload-sarif 消费；在共享 runner 上，上一次任务残留的 *.sarif
 * 会被本次 collectScanReports 全量收集并误归属到当前仓。
 * 因此必须在 pre-commit 执行之前清空默认目录内的 *.sarif：钩子会在运行阶段把
 * 本次报告写入同一目录（报告契约 ①/②），清理放到收集阶段会把本次报告一并删掉。
 * 用户通过 report-dir 显式指定的目录属业务资产，不在清理范围。 */
function clearStaleDefaultReports() {
  if (!fs.existsSync(REPORT_DIR_DEFAULT)) return;
  let removed = 0;
  try {
    for (const name of fs.readdirSync(REPORT_DIR_DEFAULT)) {
      if (!name.toLowerCase().endsWith('.sarif')) continue;
      fs.rmSync(path.join(REPORT_DIR_DEFAULT, name), { force: true });
      removed += 1;
    }
  } catch (e) {
    console.log(`[WARN] 清理历史残留报告失败: ${e.message}`);
    return;
  }
  if (removed > 0) {
    console.log(`[INFO] 已清理历史残留 SARIF 报告 ${removed} 个: ${REPORT_DIR_DEFAULT}`);
  }
}

/** 收集 SARIF 报告：优先收集业务仓转换好的 *.sarif（用户通过 sarif-file / report-dir 提供）；
 * 若报告目录无 *.sarif，则解析 pre-commit 运行日志生成兜底 SARIF（防止用户未提供报告的场景）。
 * 只负责生成/归一化报告文件，不做上传回调——上传由 workflow 中 openlibing-upload-sarif 完成。
 * PR 类型触发（mr / pull_request / note）只做门禁检查，不生成/收集报告。
 * @param {string} preCommitOutput pre_commit run 的捕获输出（stdout+stderr）
 * @returns {string[]} 收集到的 SARIF 文件绝对路径数组（可能为空） */
function collectScanReports(preCommitOutput) {
  console.log('\n===== [7] 报告收集与兜底生成（上传交由 workflow 中的 openlibing-upload-sarif） =====');

  // PR 场景只做门禁检查，不生成报告（门禁失败退出逻辑在 run() 中处理）
  if (isPrEvent()) {
    console.log('[INFO] PR 类型触发，按约定不生成/收集 SARIF 报告，跳过');
    return [];
  }

  const reportDir = getInput('report-dir') || REPORT_DIR_DEFAULT;
  const workspace = process.env.GITHUB_WORKSPACE || process.env.WORKSPACE || process.cwd();

  // 用户提供的报告（绝对路径列表）：
  //   1) sarif-file 输入：逗号分隔的文件/目录（目录非递归扫描 *.sarif），与 openlibing-upload-sarif 一致
  //   2) report-dir 目录扫描：向后兼容既有行为
  const candidatePaths = [];
  const sarifFileInput = getInput('sarif-file');
  if (sarifFileInput) {
    sarifFileInput.split(',').map(s => s.trim()).filter(Boolean).forEach(p => candidatePaths.push(p));
  }
  if (fs.existsSync(reportDir)) {
    fs.readdirSync(reportDir)
      .filter(f => f.endsWith('.sarif'))
      .sort()
      .forEach(f => candidatePaths.push(path.join(reportDir, f)));
  } else {
    console.log(`[INFO] 报告目录不存在，尝试从 pre-commit 日志兜底生成: ${reportDir}`);
  }

  const userSarifFiles = [];
  const missingPaths = [];
  for (const rawPath of candidatePaths) {
    let p = rawPath;
    if (!fs.existsSync(p)) {
      const joined = path.join(workspace, rawPath);
      if (fs.existsSync(joined)) p = joined;
    }
    if (!fs.existsSync(p)) {
      missingPaths.push(rawPath);
      continue;
    }
    if (fs.statSync(p).isDirectory()) {
      console.log(`[INFO] 输入为目录: ${p}，扫描其中所有 .sarif 文件`);
      const found = fs.readdirSync(p)
        .filter(f => f.toLowerCase().endsWith('.sarif'))
        .map(f => path.join(p, f));
      if (found.length === 0) console.log(`[WARN] 目录中未找到 .sarif 文件: ${p}`);
      userSarifFiles.push(...found);
    } else {
      userSarifFiles.push(p);
    }
  }
  // 去重（同名文件保留首个）
  const seen = new Set();
  const userSarifFilesDedup = userSarifFiles.filter(f => {
    const key = path.basename(f);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  userSarifFiles.length = 0;
  userSarifFiles.push(...userSarifFilesDedup);
  if (missingPaths.length > 0) {
    // 报告属附加能力，路径缺失不阻断 pre-commit 检查主流程，仅告警
    console.log(`[WARN] SARIF 路径不存在（已忽略）: ${missingPaths.join(', ')}`);
  }

  // 按工具维度补齐：失败钩子对应工具已有用户 sarif 直接用；
  // 未提供且支持日志解析则生成 <tool>.sarif；未提供且不支持则提示。
  const existingNames = userSarifFiles.map(f => path.basename(f));
  const fallbackFiles = generateFallbackSarif(preCommitOutput, existingNames);
  if (fallbackFiles.length > 0) {
    console.log('[INFO] 已根据 pre-commit 日志生成兜底 SARIF: ' + fallbackFiles.join(', '));
  }

  // 上传列表 = 用户提供的报告（绝对路径） + 兜底生成的文件（report-dir 下）
  const uploadFiles = userSarifFiles.map(f => ({ file: f, name: path.basename(f) }));
  for (const name of fallbackFiles) {
    uploadFiles.push({ file: path.join(reportDir, name), name });
  }

  if (uploadFiles.length === 0) {
    console.log(`[INFO] 无 SARIF 报告可生成（失败钩子工具均未提供 sarif 且不支持日志解析）: ${reportDir}`);
    return [];
  }

  // 上传前不做 uri 归一化/代码上下文补齐：由 openlibing-upload-sarif 统一完成，避免双份逻辑

  console.log(`[OK] 收集到 ${uploadFiles.length} 个 SARIF 报告:`);
  uploadFiles.forEach(u => console.log(`  - ${u.file}`));

  // 返回文件绝对路径列表，供 run() 输出到 sarif-files output，
  // workflow 中 openlibing-upload-sarif 的 sarif-file input 可直接消费。
  return uploadFiles.map(u => u.file);
}

/** 临时报告目录清理（Ref issue #17）：默认报告目录位于机器临时目录（/tmp/pre-commit-reports/），
 * 任务结束后不应残留（兜底报告中可能含检出 secret 明文）。
 * 注册 process exit 钩子——包括 process.exit(1) 失败退出路径在内统一兜底；
 * 是否清理由 cleanupState.clean 决定：成功路径生成了 SARIF 报告时保留目录，
 * 报告文件需存活到 workflow 后续 openlibing-upload-sarif 消费；其余场景
 * （门禁失败 / 钩子环境失败 / 未生成报告）一律清理。
 * 用户通过 report-dir 显式指定的目录视为业务资产，不在清理范围（本函数只处理默认目录）。 */
function registerTmpReportCleanup(cleanupState) {
  process.on('exit', () => {
    if (!cleanupState.clean) return;
    try {
      if (fs.existsSync(REPORT_DIR_DEFAULT)) {
        fs.rmSync(REPORT_DIR_DEFAULT, { recursive: true, force: true });
        console.log(`[INFO] 已清理临时报告目录: ${REPORT_DIR_DEFAULT}`);
      }
    } catch (e) {
      console.log(`[WARN] 清理临时报告目录失败: ${e.message}`);
    }
  });
}

/** 校验新输入形态（fail-closed）：repository 必须为完整 .git URL 或 owner/name；
 * ref 禁止空白与控制字符（其值会被直接作为输出上报）。
 * @returns {string} 错误信息；合法时为空串 */
function validateInputs(repository, ref) {
  if (repository && !isFullGitUrl(repository) && !isValidRepoShortName(repository)) {
    return `repository 输入非法（需为完整 .git URL 或 owner/name）: ${sanitizeLogValue(repository)}`;
  }
  // eslint-disable-next-line no-control-regex
  if (ref && /[\s\u0000-\u001f\u007f]/.test(ref)) {
    return 'ref 输入非法（禁止空白与控制字符）';
  }
  return '';
}

/** 计算并写出归属信息（git-url / branch-name / commit-id）。
 * git 推断失败只告警、对应输出为空，不阻断扫描（fail-open）。
 * @param {string} repository repository 输入
 * @param {string} ref ref 输入（非空时直接作为 branch-name）
 * @param {boolean} multiRepo 是否多仓模式（决定短 sha 兜底是否启用）
 */
function writeAttributionOutputs(repository, ref, multiRepo) {
  const cwd = process.cwd();

  let gitUrl = '';
  try {
    gitUrl = resolveGitUrl(repository, execCapture(['git', 'remote', 'get-url', 'origin']));
  } catch (e) {
    console.log(`[WARN] git-url 解析失败，输出为空: ${sanitizeLogValue(e.message)}`);
  }

  let branchName = '';
  if (ref) {
    branchName = ref;
  } else {
    const resolvedRef = resolveRefFromGit(cwd, { allowShortSha: multiRepo });
    branchName = resolvedRef ? resolveReportedBranch(cwd, resolvedRef) : '';
  }

  const commitId = deriveCommitId(cwd, process.env.ATOMGIT_SHA || process.env.GITHUB_SHA || '');

  setOutput('git-url', gitUrl);
  setOutput('branch-name', branchName);
  setOutput('commit-id', commitId);
}

/** 读取多仓相关输入（均 trim；path 额外去除引号并识别 ./ 与 . 为空）。 */
function readScanInputs() {
  return {
    repository: getInput('repository'),
    ref: getInput('ref'),
    pathInput: normalizePathInput(getInput('path'))
  };
}

/** 定位扫描根：显式 path 优先，其次 repo_workspace，再按 .git 自动定位。
 * path 显式传入时校验失败只回显用户输入并返回空串（由调用方退出）。
 * @returns {string} 扫描根绝对路径；无法确定时为空串
 */
function resolveRepoPath(workspace, pathInput) {
  if (pathInput) {
    try {
      const dir = resolveSourceDir(workspace, pathInput);
      console.log(`[OK] 使用指定扫描根 path: ${dir}`);
      return dir;
    } catch (e) {
      console.log(`[ERROR] path 输入非法: ${sanitizeLogValue(e.message)}`);
      return '';
    }
  }

  if (fs.existsSync(path.join(workspace, 'repo_workspace'))) {
    const dir = path.join(workspace, 'repo_workspace');
    console.log(`[OK] 使用 repo_workspace: ${dir}`);
    return dir;
  }

  let gitDirOutput = '';
  try {
    gitDirOutput = execFileSync('find', [workspace, '-maxdepth', '3', '-name', '.git', '-type', 'd'], { encoding: 'utf-8' });
  } catch (e) {
    gitDirOutput = '';
  }
  const gitDir = gitDirOutput.trim().split('\n')[0];
  if (gitDir) {
    const dir = path.dirname(gitDir);
    console.log(`[OK] 通过 .git 定位: ${dir}`);
    return dir;
  }

  console.log('[ERROR] 无法确定代码目录');
  return '';
}

/** 多仓门控：repository 非空，或扫描根 remote 与平台仓标识不一致。 */
function detectMultiRepo(repository) {
  const platformRepo = process.env.ATOMGIT_REPOSITORY || process.env.ATOMGIT_REPO
    || process.env.GIT_REPOSITORY || process.env.GITHUB_REPOSITORY || '';
  const multiRepo = isMultiRepoMode(
    repository,
    execCapture(['git', 'remote', 'get-url', 'origin']),
    platformRepo
  );
  if (multiRepo) {
    console.log('[INFO] 多仓模式已启用（repository 显式指定，或扫描根 remote 与平台仓不一致）');
  }
  return multiRepo;
}

async function run() {
  const extraArgs = getInput('extra_args');
  const { repository, ref, pathInput } = readScanInputs();
  console.log('===== pre-commit-action 启动 =====');

  const invalidInput = validateInputs(repository, ref);
  if (invalidInput) {
    console.log(`[ERROR] ${invalidInput}`);
    process.exit(1);
  }

  // Ref issue #17：临时报告目录生命周期管理，各退出路径由 exit 钩子统一兜底清理
  const cleanupState = { clean: true };
  registerTmpReportCleanup(cleanupState);

console.log('\n===== [1] 检查 Python 环境 =====');
  execFile('python', ['--version']);

  console.log('\n===== [2] 安装 pre-commit =====');
  detectMirrorConfig();
  execFile('python', ['-m', 'pip', 'config', 'set', 'global.index-url', PIP_MIRROR]);
  console.log('[INFO] 检查 Go 环境...');
  const goVersion = execCapture(['go', 'version']);
  console.log(`[INFO] goVersion = "${goVersion}"`);
  if (goVersion) {
    execFile('go', ['env', '-w', 'GO111MODULE=on']);
    execFile('go', ['env', '-w', `GOPROXY=${GO_PROXY}`]);
    // 不再设置 GONOSUMDB=*（Ref issue #31）：本平台仓无私有 Go 模块，
    // 公共模块全部走 sum.golang.org 校验，保留供应链完整性防线
  } else {
    console.log('[WARN] Go 未安装，跳过 Go 代理配置');
  }
  const MIN_PIP_VERSION = '21.0';
  const pipVersionOutput = execCapture(['python', '-m', 'pip', '--version']);
  const pipVersionMatch = pipVersionOutput.match(/pip\s+(\d+\.\d+)/);
  if (pipVersionMatch) {
    const currentVersion = parseFloat(pipVersionMatch[1]);
    const minVersion = parseFloat(MIN_PIP_VERSION);
    if (currentVersion >= minVersion) {
      console.log(`[OK] pip ${pipVersionMatch[1]} 已安装且 >= ${MIN_PIP_VERSION}，跳过升级`);
    } else {
      console.log(`[INFO] pip ${pipVersionMatch[1]} < ${MIN_PIP_VERSION}，使用 --ignore-installed 升级（避免卸载系统 pip 失败）`);
      execFile('python', ['-m', 'pip', 'install', '--ignore-installed', '--upgrade', 'pip', '--timeout', PIP_TIMEOUT]);
    }
  } else {
    console.log('[INFO] pip 未安装，开始安装 pip');
    execFile('python', ['-m', 'pip', 'install', '--upgrade', 'pip', '--timeout', PIP_TIMEOUT]);
  }
  // 固定 pre-commit 版本（Ref issue #23），防止 PyPI 上游投毒随 latest 自动引入；
  // 升级需按安全整改节奏手动更新版本号，不做 --require-hashes
  const PRE_COMMIT_VERSION = '4.7.0';
  execFile('python', ['-m', 'pip', 'install', `pre-commit==${PRE_COMMIT_VERSION}`, '--timeout', PIP_TIMEOUT]);
  execFile('python', ['-m', 'pre_commit', '--version']);

  console.log('\n===== [3] 定位代码目录 =====');
  const workspace = process.env.GITHUB_WORKSPACE || process.env.WORKSPACE || process.cwd();

  if (!/^\/[\w\-/.]+$/.test(workspace)) {
    console.log('[ERROR] Invalid workspace path');
    process.exit(1);
  }

  const repoPath = resolveRepoPath(workspace, pathInput);
  if (!repoPath) {
    process.exit(1);
  }

  process.chdir(repoPath);
  console.log(`代码目录: ${process.cwd()}`);

  console.log('\n===== [3.1] 计算归属信息 =====');
  const multiRepo = detectMultiRepo(repository);
  writeAttributionOutputs(repository, ref, multiRepo);

  console.log('\n===== [4] 检查 .pre-commit-config.yaml =====');
  if (!fs.existsSync('.pre-commit-config.yaml')) {
    console.log('[INFO] 未找到 .pre-commit-config.yaml，跳过 pre-commit 检查');
    return;
  }
  console.log('[OK] 找到 .pre-commit-config.yaml');

  console.log('\n===== [5] 构建运行参数 =====');
  let cmdResult;
  if (extraArgs) {
    console.log(`[INFO] 检测到自定义参数: ${sanitizeLogValue(extraArgs)}`);
    cmdResult = { type: 'args', args: extraArgs };
  } else {
    cmdResult = buildAutoArgs(multiRepo);
  }

  // Ref issue #43：在 pre-commit 执行前清理共享 runner 上历史任务残留的默认目录报告，
  // 避免误收集归属当前仓；同时不影响本次运行中钩子写入的报告
  clearStaleDefaultReports();

  console.log('\n===== [6] 运行 pre-commit 检查 =====');
  const preCommitResult = await runPreCommit(cmdResult);

  // 收集/兜底生成 SARIF 报告文件（不做上传回调，上传由 workflow 中的 openlibing-upload-sarif 完成）
  const sarifFiles = collectScanReports(preCommitResult.output);
  if (sarifFiles.length > 0) {
    // 输出到 sarif-files，workflow 中 openlibing-upload-sarif 的 sarif-file input 可直接消费
    setOutput('sarif-files', sarifFiles.join(','));
    // 报告文件需存活到 workflow 后续 openlibing-upload-sarif 消费，退出时保留报告目录
    cleanupState.clean = false;
  }

  if (preCommitResult.failed) {
    if (preCommitResult.failureType === 'install') {
      // 钩子安装/环境失败：任何场景都必须任务失败（不是检查出告警）
      console.log('[ERROR] pre-commit 钩子安装或环境错误，任务按失败状态退出');
      process.exit(1);
    }
    if (isPrEvent()) {
      // 门禁场景（PR 增量检查）：检查失败必须退出，阻塞合并
      console.log('[ERROR] pre-commit 检查失败（门禁），任务按失败状态退出');
      process.exit(1);
    } else {
      // 版本级场景（push / workflow_dispatch / schedule 全量检查）：
      // 报告文件已生成（sarif-files output），上传与解析由 workflow 负责，检查发现告警仅提示，不按失败退出
      console.log('[WARN] pre-commit 检查发现告警（版本级），扫描报告已生成，任务不按失败状态退出');
    }
  }
}

if (require.main === require.cache[eval('__filename')]) {
  run().catch(err => {
    const sanitizedMessage = sanitizePath(err.message);
    console.error(`Action 执行失败: ${sanitizedMessage}`);
    process.exit(1);
  });
}

module.exports = {
  run,
  runPreCommit,
  collectScanReports,
  parsePreCommitLog,
  generateFallbackSarif,
  resolveBaseRef,
  buildAutoArgs,
  validateInputs,
  writeAttributionOutputs,
  readScanInputs,
  resolveRepoPath,
  detectMultiRepo
};


/***/ }),

/***/ 806:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

"use strict";


/**
 * pre-commit 失败日志按工具解析（兜底 SARIF 数据源）。
 * 第一批支持：clang-tidy / bandit / gosec / spotbugs / rust-clippy / eslint / gitleaks / detect-secrets。
 * 每种工具实现一个行解析器：输入失败钩子的输出块行（trimmed 非空），输出结构化 findings。
 * 供 pre-commit-action 在用户未提供 *.sarif 时生成 <tool>.sarif。
 *
 * 【安全合规说明】本文件中的公网地址（SARIF $schema 与各工具 helpUri）为 SARIF 2.1.0 标准
 * 格式声明字段与工具官方文档链接，属功能必需，已登记白名单作为合规例外，不得删除或替换。
 */

const crypto = __nccwpck_require__(982);

const LEVEL_ERROR = 'error';
const LEVEL_WARNING = 'warning';
const LEVEL_NOTE = 'note';

/** sha256 稳定指纹（后端 StandardSarifParser 用 partialFingerprints.primaryLocationLineHash 构建 fingerprintKey）。 */
function _locationHash(toolName, ruleId, file, line, column) {
  const raw = [toolName, ruleId, file || '', line || '', column || ''].join('|');
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** 由 findings 构建 SARIF 2.1.0（rules 去重，每个 finding 一个 result）。 */
function buildToolSarif(toolName, findings) {
  const rules = [];
  const ruleMap = {};
  const results = [];
  for (const f of findings) {
    const ruleId = f.ruleId || toolName;
    if (!ruleMap[ruleId]) {
      ruleMap[ruleId] = true;
      rules.push({
        id: ruleId,
        name: ruleId,
        shortDescription: { text: f.ruleDesc || ruleId },
        helpUri: f.helpUri || ''
      });
    }
    const region = {};
    if (f.line) region.startLine = f.line;
    if (f.column) region.startColumn = f.column;
    results.push({
      ruleId,
      level: f.level || LEVEL_ERROR,
      message: { text: f.message || ruleId },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: f.file || toolName },
          region
        }
      }],
      partialFingerprints: {
        primaryLocationLineHash: _locationHash(toolName, ruleId, f.file, f.line, f.column)
      }
    });
  }
  if (rules.length === 0) return null;
  return {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: {
        driver: {
          name: toolName,
          rules
        }
      },
      results
    }]
  };
}

/** clang-tidy：path:line[:col]: warning|error|note: message [rule-id] */
function parseClangTidy(lines) {
  const findings = [];
  // 非贪婪匹配路径段，避免 path:line:col 三段时行号被吞进 file（贪婪会匹配到最后一个冒号前的 ":line"）
  const re = /^(.+?):(\d+)(?::(\d+))?:\s*(warning|error|note):\s*(.+?)\s*(?:\[([^\]]+)\])?$/;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const lvl = m[4];
    findings.push({
      ruleId: m[6] || 'clang-tidy',
      ruleDesc: m[6] || 'clang-tidy diagnostic',
      level: lvl === 'error' ? LEVEL_ERROR : (lvl === 'warning' ? LEVEL_WARNING : LEVEL_NOTE),
      message: m[5],
      file: m[1],
      line: parseInt(m[2], 10),
      column: m[3] ? parseInt(m[3], 10) : undefined,
      helpUri: 'https://clang.llvm.org/extra/clang-tidy/'
    });
  }
  return findings;
}

/** bandit：多行格式（>> Issue / Severity / Location）或单行格式（Issue: [B1xx:id] msg in file x at line n） */
function parseBandit(lines) {
  const findings = [];
  let cur = null;
  for (const line of lines) {
    let m = line.match(/^>>\s*Issue:\s*\[([A-Z]\d+):([\w-]+)\]\s*(.+)$/);
    if (m) {
      cur = { ruleId: m[1], ruleDesc: m[2], message: m[3], severity: '' };
      findings.push(cur);
      continue;
    }
    if (!cur) continue;
    m = line.match(/^Severity:\s*(\w+)/);
    if (m) { cur.severity = m[1]; continue; }
    m = line.match(/^Location:\s*(.+?):(\d+)(?::(\d+))?$/);
    if (m) {
      cur.file = m[1];
      cur.line = parseInt(m[2], 10);
      cur.column = m[3] ? parseInt(m[3], 10) : undefined;
      continue;
    }
  }
  // 单行格式
  for (const line of lines) {
    const m = line.match(/^Issue:\s*\[([A-Z]\d+):([\w-]+)\]\s*(.+?)\s+in file\s+(\S+)\s+at line\s+(\d+)/);
    if (m) {
      findings.push({
        ruleId: m[1],
        ruleDesc: m[2],
        message: m[3],
        severity: '',
        file: m[4],
        line: parseInt(m[5], 10)
      });
    }
  }
  return findings.map(f => ({
    ...f,
    level: f.severity === 'High' ? LEVEL_ERROR : LEVEL_WARNING,
    helpUri: 'https://bandit.readthedocs.io/'
  }));
}

/** gosec：[path:line] - GXXX: message (Confidence: X, Severity: X) */
function parseGosec(lines) {
  const findings = [];
  const re = /^\[(.+):(\d+)\]\s*-\s*([A-Z]\d+):\s*(.+?)\s*\(Confidence: \w+, Severity: (\w+)\)/;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const severity = m[5];
    findings.push({
      ruleId: m[3],
      ruleDesc: m[3],
      message: m[4],
      level: severity === 'MEDIUM' || severity === 'HIGH' ? LEVEL_ERROR : LEVEL_WARNING,
      file: m[1],
      line: parseInt(m[2], 10),
      helpUri: 'https://github.com/securego/gosec'
    });
  }
  return findings;
}

/** SpotBugs（-textui 默认格式）：H|M|L CATEGORY TYPE: message  In class X  In method Y  At File.java:[line n] */
function parseSpotbugs(lines) {
  const findings = [];
  // 格式：M DLS_DEAD_LOCAL_STORE: message  In class Foo  In method bar  At Foo.java:[line 10]
  const re = /^([HML])\s+([\w.]+):\s*(.+?)\s+In class\s+(\S+)\s+In method\s+(.+?)\s+At\s+(\S+):\[line\s+(\d+)(?:-(\d+))?\]/;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    findings.push({
      ruleId: m[2],
      ruleDesc: m[2],
      message: m[3],
      level: m[1] === 'H' ? LEVEL_ERROR : LEVEL_WARNING,
      file: m[6],
      line: parseInt(m[7], 10),
      helpUri: 'https://spotbugs.readthedocs.io/'
    });
  }
  return findings;
}

/** rust-clippy（cargo clippy 格式）：warning|error: message + "  --> path:line:col" + "= note: `#[warn(clippy::x)]`" */
function parseClippy(lines) {
  const findings = [];
  let cur = null;
  const startRe = /^(warning|error|note):\s*(.+)$/;
  const locRe = /^-->\s*(.+):(\d+):(\d+)/;
  const noteRe = /^= note:\s*`#\[warn\(([\w:]+)\)\]/;
  for (const line of lines) {
    const m = line.match(startRe);
    if (m) {
      cur = {
        ruleId: 'clippy',
        ruleDesc: 'clippy lint',
        message: m[2],
        level: m[1] === 'error' ? LEVEL_ERROR : (m[1] === 'warning' ? LEVEL_WARNING : LEVEL_NOTE)
      };
      findings.push(cur);
      continue;
    }
    if (!cur) continue;
    const nm = line.match(noteRe);
    if (nm) { cur.ruleId = nm[1]; cur.ruleDesc = nm[1]; continue; }
    const lm = line.match(locRe);
    if (lm) {
      cur.file = lm[1];
      cur.line = parseInt(lm[2], 10);
      cur.column = parseInt(lm[3], 10);
    }
  }
  return findings.map(f => ({ ...f, helpUri: 'https://rust-lang.github.io/rust-clippy/' }));
}

/** ESLint（stylish 格式）：文件头行 + "  line:col  error|warning  message  rule-id" */
function parseEslint(lines) {
  const findings = [];
  let currentFile = '';
  const resultRe = /^\s*(\d+):(\d+)\s+(error|warning)\s+(.+?)\s+([\w-./\\@]+)\s*$/;
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = line.match(resultRe);
    if (m) {
      findings.push({
        ruleId: m[5],
        ruleDesc: m[5],
        message: m[4],
        level: m[3] === 'error' ? LEVEL_ERROR : LEVEL_WARNING,
        file: currentFile,
        line: parseInt(m[1], 10),
        column: parseInt(m[2], 10),
        helpUri: 'https://eslint.org/'
      });
      continue;
    }
    // 文件头：非结果行、非统计行（如 "✖ 2 problems" / "N problems"）、非缩进行
    if (!/^\s*\d+:\d+/.test(line) && !/^✖/.test(line) && !/^\d+\s+problems/.test(line) && !line.startsWith(' ')) {
      currentFile = line.trim();
    }
  }
  return findings;
}

/** gitleaks：单行 "○  [rule] msg in file:line" 或多行 Finding（RuleID/File/Line/Secret/Description） */
function parseGitleaks(lines) {
  const findings = [];
  const singleRe = /^○\s*\[([\w-]+)\]\s*(.+?)\s+in\s+(\S+):(\d+)/;
  let cur = null;
  for (const line of lines) {
    const m = line.match(singleRe);
    if (m) {
      findings.push({
        ruleId: m[1],
        ruleDesc: m[1],
        message: m[2],
        level: LEVEL_ERROR,
        file: m[3],
        line: parseInt(m[4], 10)
      });
      cur = null;
      continue;
    }
    let f = line.match(/^RuleID:\s*(\S+)/);
    if (f) {
      cur = { ruleId: f[1], ruleDesc: f[1], message: '', level: LEVEL_ERROR };
      findings.push(cur);
      continue;
    }
    if (!cur) continue;
    f = line.match(/^(File|Line|Secret|Finding|Description|Match):\s*(.+)/);
    if (f) {
      const k = f[1];
      const v = f[2].trim();
      if (k === 'File') cur.file = v;
      else if (k === 'Line') cur.line = parseInt(v, 10);
      else if (k === 'Secret' || k === 'Match') cur.message = (cur.message ? cur.message + ' ' : '') + v.slice(0, 60);
      else if (k === 'Description' || k === 'Finding') cur.message = cur.message || v;
    }
  }
  return findings.map(f => ({ ...f, helpUri: 'https://github.com/gitleaks/gitleaks' }));
}

/** detect-secrets（detect-secrets-hook 输出）："Secret Type: X" + "Location:    file:line" 成对格式 */
function parseDetectSecrets(lines) {
  const findings = [];
  let cur = null;
  const typeRe = /^Secret Type:\s*(.+)$/;
  const locRe = /^Location:\s*(\S+):(\d+)(?::(\d+))?/;
  for (const line of lines) {
    const m = line.match(typeRe);
    if (m) {
      const type = m[1].trim();
      cur = {
        ruleId: type,
        ruleDesc: type,
        message: `Potential secret detected: ${type}`,
        level: LEVEL_ERROR
      };
      findings.push(cur);
      continue;
    }
    if (!cur) continue;
    const lm = line.match(locRe);
    if (lm) {
      cur.file = lm[1];
      cur.line = parseInt(lm[2], 10);
      cur.column = lm[3] ? parseInt(lm[3], 10) : undefined;
    }
  }
  return findings.map(f => ({ ...f, helpUri: 'https://github.com/Yelp/detect-secrets' }));
}

/** 工具映射表：hook id（小写）→ 解析器。 */
const TOOL_PARSERS = [
  { toolName: 'clang-tidy', hooks: ['clang-tidy', 'clang_tidy'], parse: parseClangTidy },
  { toolName: 'bandit', hooks: ['bandit'], parse: parseBandit },
  { toolName: 'gosec', hooks: ['gosec'], parse: parseGosec },
  { toolName: 'spotbugs', hooks: ['spotbugs', 'spot-bugs'], parse: parseSpotbugs },
  { toolName: 'rust-clippy', hooks: ['rust-clippy', 'rust_clippy', 'clippy'], parse: parseClippy },
  { toolName: 'eslint', hooks: ['eslint'], parse: parseEslint },
  { toolName: 'gitleaks', hooks: ['gitleaks'], parse: parseGitleaks },
  { toolName: 'detect-secrets', hooks: ['detect-secrets', 'detect-secrets-report'], parse: parseDetectSecrets }
];

/** 按失败钩子 id 匹配工具解析器；未支持的工具返回 null。 */
function matchToolParser(hookId) {
  const id = String(hookId || '').toLowerCase();
  for (const t of TOOL_PARSERS) {
    if (t.hooks.includes(id)) return t;
  }
  return null;
}

module.exports = {
  buildToolSarif,
  matchToolParser,
  parseClangTidy,
  parseBandit,
  parseGosec,
  parseSpotbugs,
  parseClippy,
  parseEslint,
  parseGitleaks,
  parseDetectSecrets,
  TOOL_PARSERS
};


/***/ }),

/***/ 610:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

"use strict";


/**
 * 分支名归一：把为目标仓解析出的 ref（分支 / tag / 短 sha）归一成"应上报的分支名"。
 * git 调用失败一律降级返回原 ref，不抛异常（fail-open）。
 */

const { execFileSync } = __nccwpck_require__(317);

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


/***/ }),

/***/ 667:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

"use strict";


/**
 * 多仓扫描支撑：路径解析 / 仓库标识校验 / URL 清洗 / git 元数据推断。
 *
 * 外部输入（repository / path / ref）先经此处校验再进入 git 命令；
 * git 调用一律走 execFileSync 参数数组，不拼 shell。
 * 所有 git 推断失败均返回空串，由调用方决定是否告警（fail-open，不阻断扫描）。
 */

const { execFileSync } = __nccwpck_require__(317);
const fs = __nccwpck_require__(896);
const path = __nccwpck_require__(928);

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


/***/ }),

/***/ 900:
/***/ ((module) => {

"use strict";


/** 清洗日志中的不可信输入（Ref issue #48）：剔除 \r\n 与不可见控制字符，
 * 防止外部可控内容（extra_args、文件名、命令参数）注入伪造日志行。
 * 正常单行内容经清洗后保持不变。 */
function sanitizeLogValue(value) {
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

module.exports = { sanitizeLogValue };


/***/ }),

/***/ 317:
/***/ ((module) => {

"use strict";
module.exports = require("child_process");

/***/ }),

/***/ 982:
/***/ ((module) => {

"use strict";
module.exports = require("crypto");

/***/ }),

/***/ 896:
/***/ ((module) => {

"use strict";
module.exports = require("fs");

/***/ }),

/***/ 857:
/***/ ((module) => {

"use strict";
module.exports = require("os");

/***/ }),

/***/ 928:
/***/ ((module) => {

"use strict";
module.exports = require("path");

/***/ })

/******/ 	});
/************************************************************************/
/******/ 	// The module cache
/******/ 	var __webpack_module_cache__ = {};
/******/ 	
/******/ 	// The require function
/******/ 	function __nccwpck_require__(moduleId) {
/******/ 		// Check if module is in cache
/******/ 		var cachedModule = __webpack_module_cache__[moduleId];
/******/ 		if (cachedModule !== undefined) {
/******/ 			return cachedModule.exports;
/******/ 		}
/******/ 		// Create a new module (and put it into the cache)
/******/ 		var module = __webpack_module_cache__[moduleId] = {
/******/ 			// no module.id needed
/******/ 			// no module.loaded needed
/******/ 			exports: {}
/******/ 		};
/******/ 	
/******/ 		// Execute the module function
/******/ 		var threw = true;
/******/ 		try {
/******/ 			__webpack_modules__[moduleId](module, module.exports, __nccwpck_require__);
/******/ 			threw = false;
/******/ 		} finally {
/******/ 			if(threw) delete __webpack_module_cache__[moduleId];
/******/ 		}
/******/ 	
/******/ 		// Return the exports of the module
/******/ 		return module.exports;
/******/ 	}
/******/ 	
/************************************************************************/
/******/ 	/* webpack/runtime/compat */
/******/ 	
/******/ 	if (typeof __nccwpck_require__ !== 'undefined') __nccwpck_require__.ab = __dirname + "/";
/******/ 	
/************************************************************************/
/******/ 	
/******/ 	// startup
/******/ 	// Load entry module and return exports
/******/ 	// This entry module is referenced by other modules so it can't be inlined
/******/ 	var __webpack_exports__ = __nccwpck_require__(105);
/******/ 	module.exports = __webpack_exports__;
/******/ 	
/******/ })()
;