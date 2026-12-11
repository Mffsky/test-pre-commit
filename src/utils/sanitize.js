'use strict';

/** 清洗日志中的不可信输入（Ref issue #48）：剔除 \r\n 与不可见控制字符，
 * 防止外部可控内容（extra_args、文件名、命令参数）注入伪造日志行。
 * 正常单行内容经清洗后保持不变。 */
function sanitizeLogValue(value) {
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

module.exports = { sanitizeLogValue };
