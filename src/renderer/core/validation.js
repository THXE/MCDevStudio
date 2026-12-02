/**
 * 校验规则。
 *
 * 新建项目 / 导入项目 / 项目配置三处共用同一套规则，避免各写一份
 * 导致口径漂移（用户会看到「这里能过的名字那里过不了」）。
 *
 * 只提供**布尔判断**，不做错误文案：文案由各表单自己决定，
 * 同一规则在不同场景下的说法可能不同（"不能包含空格" vs
 * "目录名非法"），规则与文案分开更灵活。
 */

/** 目录名不允许空格与文件系统非法字符 */
export const ILLEGAL_FOLDER = /[\s\\/:*?"<>|]/;

/** 命名空间：与内核 validate_namespace 对齐，不允许数字开头 */
export const NS_RULE = /^[a-z_][a-z0-9_]*$/;

/**
 * 目录名是否合法。
 *
 * 注意：空串在此返回 **true**（视为合法）——各调用点的语义是
 * 「有值时才校验」，空值由必填校验单独处理。
 * @param {string} value
 * @returns {boolean}
 */
export function isValidFolderName(value) {
  return !ILLEGAL_FOLDER.test(value);
}

/**
 * 命名空间是否合法。
 *
 * 同上：空串视为合法，空值由必填校验单独处理。
 * @param {string} value
 * @returns {boolean}
 */
export function isValidNamespace(value) {
  return NS_RULE.test(value);
}
