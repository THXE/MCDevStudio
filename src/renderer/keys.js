/* ============================================================
   热重载按键：键码映射与「单键」判定
   ------------------------------------------------------------
   游戏侧 OnKeyPressInGame 的 key 参数是「int 转成的 str」，
   取值来自官方枚举 mod.common.minecraftEnum.KeyBoardType。
   因此前端捕获到的任意按键都要换算成这套虚拟键码，游戏内才对得上。

   为什么不做组合键：游戏侧只给单键码，组合键需要软件自己维护
   修饰键的按下/抬起时序、窗口失焦、按键重复，不可靠。
   ============================================================ */

/**
 * 官方 `KeyBoardType` 枚举（ModSDK 3.10 快照，`枚举值/KeyBoardType.md`）。
 *
 * 只收录「能作为独立热重载键」的码：字母、数字、F 键、编辑键、方向键、
 * 小键盘、符号键。**不含鼠标键与修饰键**——前者不是键盘输入，后者是组合键成分。
 */
export const KEY_BOARD_TYPE = [
  // 编辑与导航
  { code: 8, label: 'Backspace' },
  { code: 9, label: 'Tab' },
  { code: 13, label: 'Enter' },
  { code: 19, label: 'Pause' },
  { code: 20, label: 'Caps Lock' },
  { code: 27, label: 'Esc' },
  { code: 32, label: 'Space' },
  { code: 33, label: 'Page Up' },
  { code: 34, label: 'Page Down' },
  { code: 35, label: 'End' },
  { code: 36, label: 'Home' },
  { code: 37, label: 'Left' },
  { code: 38, label: 'Up' },
  { code: 39, label: 'Right' },
  { code: 40, label: 'Down' },
  { code: 45, label: 'Insert' },
  { code: 46, label: 'Delete' },

  // 主键盘数字
  { code: 48, label: '0' },
  { code: 49, label: '1' },
  { code: 50, label: '2' },
  { code: 51, label: '3' },
  { code: 52, label: '4' },
  { code: 53, label: '5' },
  { code: 54, label: '6' },
  { code: 55, label: '7' },
  { code: 56, label: '8' },
  { code: 57, label: '9' },

  // 字母
  { code: 65, label: 'A' },
  { code: 66, label: 'B' },
  { code: 67, label: 'C' },
  { code: 68, label: 'D' },
  { code: 69, label: 'E' },
  { code: 70, label: 'F' },
  { code: 71, label: 'G' },
  { code: 72, label: 'H' },
  { code: 73, label: 'I' },
  { code: 74, label: 'J' },
  { code: 75, label: 'K' },
  { code: 76, label: 'L' },
  { code: 77, label: 'M' },
  { code: 78, label: 'N' },
  { code: 79, label: 'O' },
  { code: 80, label: 'P' },
  { code: 81, label: 'Q' },
  { code: 82, label: 'R' },
  { code: 83, label: 'S' },
  { code: 84, label: 'T' },
  { code: 85, label: 'U' },
  { code: 86, label: 'V' },
  { code: 87, label: 'W' },
  { code: 88, label: 'X' },
  { code: 89, label: 'Y' },
  { code: 90, label: 'Z' },

  // 小键盘
  { code: 96, label: 'Num 0' },
  { code: 97, label: 'Num 1' },
  { code: 98, label: 'Num 2' },
  { code: 99, label: 'Num 3' },
  { code: 100, label: 'Num 4' },
  { code: 101, label: 'Num 5' },
  { code: 102, label: 'Num 6' },
  { code: 103, label: 'Num 7' },
  { code: 104, label: 'Num 8' },
  { code: 105, label: 'Num 9' },
  { code: 106, label: 'Num *' },
  { code: 107, label: 'Num +' },
  { code: 109, label: 'Num -' },
  { code: 110, label: 'Num .' },
  { code: 111, label: 'Num /' },

  // 功能键
  { code: 112, label: 'F1' },
  { code: 113, label: 'F2' },
  { code: 114, label: 'F3' },
  { code: 115, label: 'F4' },
  { code: 116, label: 'F5' },
  { code: 117, label: 'F6' },
  { code: 118, label: 'F7' },
  { code: 119, label: 'F8' },
  { code: 120, label: 'F9' },
  { code: 121, label: 'F10' },
  { code: 122, label: 'F11' },
  { code: 123, label: 'F12' },
  { code: 124, label: 'F13' },

  // 锁键
  { code: 144, label: 'Num Lock' },
  { code: 145, label: 'Scroll Lock' },

  // 符号键
  { code: 186, label: ';' },
  { code: 187, label: '=' },
  { code: 188, label: ',' },
  { code: 189, label: '-' },
  { code: 190, label: '.' },
  { code: 191, label: '/' },
  { code: 192, label: '`' },
  { code: 219, label: '[' },
  { code: 220, label: '\\' },
  { code: 221, label: ']' },
  { code: 222, label: "'" }
];

const LABEL_BY_CODE = new Map(KEY_BOARD_TYPE.map((item) => [item.code, item.label]));

/** 键码 → 展示名。未知码给出可见提示，不显示空白 */
export function keyLabel(code) {
  const label = LABEL_BY_CODE.get(code);
  return label === undefined ? `键码 ${code}` : label;
}

/**
 * 浏览器 KeyboardEvent → 官方虚拟键码。
 *
 * **优先用 `event.keyCode`**：它直接对应 Win32 虚拟键码，保留 Num Lock 与
 * 键盘布局语义（`event.code` 对 Numpad 与主键盘数字的区分虽好，但拿不到
 * 例如 `;` 与 `:` 共用一键时的实际产出）。`keyCode` 缺失时才按 `event.code` 反推。
 *
 * 返回 `null` 表示「这个键不能用作热重载键」——修饰键、组合键、输入法组字。
 */
export function virtualKeyOf(event) {
  // 输入法组字中：keyCode 为 229，此时按键不代表用户想绑定的物理键
  if (event.isComposing || event.keyCode === 229) return null;
  // 忽略长按重复：录入只应该在第一次按下时完成
  if (event.repeat) return null;

  // 修饰键本身不能作为单键绑定（它们是组合键成分）
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph'].includes(event.key)) {
    return null;
  }

  // 组合键拒绝：按住任意修饰键时按下的键都不接受
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
    return null;
  }

  const code = event.keyCode;
  if (Number.isInteger(code) && LABEL_BY_CODE.has(code)) {
    return code;
  }

  // keyCode 缺失（或不在枚举内）时按 event.code 反推
  const fallback = codeFromEventCode(event.code);
  if (fallback !== null && LABEL_BY_CODE.has(fallback)) {
    return fallback;
  }

  return null;
}

/** 按 `event.code` 反推虚拟键码；无法识别返回 null */
function codeFromEventCode(code) {
  if (!code) return null;

  let match = /^Key([A-Z])$/.exec(code);
  if (match) return 65 + (match[1].charCodeAt(0) - 65);

  match = /^Digit([0-9])$/.exec(code);
  if (match) return 48 + Number(match[1]);

  match = /^Numpad([0-9])$/.exec(code);
  if (match) return 96 + Number(match[1]);

  match = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
  if (match) return 111 + Number(match[1]);

  const special = {
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    Pause: 19,
    CapsLock: 20,
    Escape: 27,
    Space: 32,
    PageUp: 33,
    PageDown: 34,
    End: 35,
    Home: 36,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Insert: 45,
    Delete: 46,
    NumpadMultiply: 106,
    NumpadAdd: 107,
    NumpadSubtract: 109,
    NumpadDecimal: 110,
    NumpadDivide: 111,
    NumLock: 144,
    ScrollLock: 145,
    Semicolon: 186,
    Equal: 187,
    Comma: 188,
    Minus: 189,
    Period: 190,
    Slash: 191,
    Backquote: 192,
    BracketLeft: 219,
    Backslash: 220,
    BracketRight: 221,
    Quote: 222
  };

  return special[code] ?? null;
}

/**
 * 键码是否可用作热重载键。
 *
 * 游戏侧 `OnKeyPressInGame` 给的是虚拟键码，只接受 `u16` 范围内、
 * 且属于键盘（非鼠标）的码。内核也按 `u16` 存储，这里做同一口径的前置校验。
 */
export function isBindableKey(code) {
  return Number.isInteger(code) && code > 0 && code <= 65535 && LABEL_BY_CODE.has(code);
}
