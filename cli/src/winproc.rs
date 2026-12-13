//! Win32 底层能力：进程身份校验、Ctrl+C 捕获。
//!
//! 只有三件事需要直接调系统 API，而且都找不到「纯标准库」替代：
//!
//! 1. **判断后台任务是否还活着**——`std::process::Child` 拿不到别的进程；
//! 2. **校验进程身份**——CLI-PRD 8.7 明确要求「不得仅凭 PID 是否存在就认定
//!    进程属于当前任务」，PID 会被系统复用，必须再比对进程创建时间；
//! 3. **Ctrl+C**——前台开测要能优雅停止游戏（CLI-PRD 8.5），默认的 Ctrl+C
//!    会直接终止本进程，游戏进程就变成孤儿；
//! 4. **向游戏窗口投递按键**——`dev reload` 的实现基础（见 [`post_key_to_pid`]）。
//!    参考项目 MCDK 的 UI 热重载同样用 `PostMessageW` 模拟按键，是已被验证的做法。
//!
//! 全部手写 FFI：项目不引 `windows`/`winapi`，这两个 crate 的体积对这点需求
//! 不成比例，且会把「无 C 依赖」的构建前提再扩大一圈。

#[cfg(windows)]
mod imp {
    use std::os::raw::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};

    type Handle = *mut c_void;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetExitCodeProcess(handle: Handle, code: *mut u32) -> i32;
        fn GetProcessTimes(
            handle: Handle,
            creation: *mut u64,
            exit: *mut u64,
            kernel: *mut u64,
            user: *mut u64,
        ) -> i32;
        fn GetCurrentProcessId() -> u32;
        fn SetConsoleCtrlHandler(
            handler: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
    }

    static CTRL_C: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn on_ctrl(_code: u32) -> i32 {
        CTRL_C.store(true, Ordering::SeqCst);
        // 返回非 0 表示「已处理」，不再交给默认处理程序去杀进程
        1
    }

    /// 安装 Ctrl+C 处理器。多次调用只注册一次。
    pub fn install_ctrl_c_handler() {
        use std::sync::Once;
        static ONCE: Once = Once::new();
        ONCE.call_once(|| unsafe {
            SetConsoleCtrlHandler(Some(on_ctrl), 1);
        });
    }

    /// 是否已经收到过 Ctrl+C
    pub fn ctrl_c_pressed() -> bool {
        CTRL_C.load(Ordering::SeqCst)
    }

    const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;
    const STD_INPUT_HANDLE: u32 = 0xFFFF_FFF6; // (DWORD)-10
    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5; // (DWORD)-11
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4; // (DWORD)-12

    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(which: u32) -> Handle;
        fn GetHandleInformation(handle: Handle, flags: *mut u32) -> i32;
        fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
    }

    /// 在作用域内让本进程的标准句柄**不可继承**，离开作用域自动恢复。
    ///
    /// ## 为什么必须有它（实测出来的坑）
    ///
    /// Windows 上 `CreateProcessW` 只要有一个 stdio 被重定向就会传
    /// `bInheritHandles = TRUE`，此时**所有带继承位的句柄**都会漏给子进程，
    /// 而不只是 `STARTUPINFO` 里设的那三个。父进程 stdout 是管道时
    /// （`out=$(mcdve dev test --background)`、`mcdve … | 脚本`、CI 的日志采集），
    /// 被 detach 出去的后台宿主持有管道写端 → shell 要等到**游戏退出**才读到
    /// EOF，表现为「同一条命令，重定向到文件 0.2 秒返回，管道里却卡十几秒」。
    ///
    /// 只在 spawn 那一瞬间清继承位，spawn 返回后立刻恢复，不影响父进程自身。
    pub struct StdioInheritGuard {
        saved: Vec<(*mut c_void, u32)>,
    }

    impl StdioInheritGuard {
        pub fn block() -> Self {
            let mut saved = Vec::new();
            for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
                unsafe {
                    let handle = GetStdHandle(which);
                    if handle.is_null() || handle == (-1isize) as Handle {
                        continue;
                    }
                    let mut flags: u32 = 0;
                    if GetHandleInformation(handle, &mut flags) == 0 {
                        continue;
                    }
                    if flags & HANDLE_FLAG_INHERIT == 0 {
                        continue;
                    }
                    if SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) != 0 {
                        saved.push((handle, flags));
                    }
                }
            }
            Self { saved }
        }
    }

    impl Drop for StdioInheritGuard {
        fn drop(&mut self) {
            for (handle, flags) in self.saved.drain(..) {
                unsafe {
                    SetHandleInformation(handle, HANDLE_FLAG_INHERIT, flags & HANDLE_FLAG_INHERIT);
                }
            }
        }
    }

    pub fn current_process_id() -> u32 {
        unsafe { GetCurrentProcessId() }
    }

    /// 进程创建时间（FILETIME 的 100ns 计数）。取不到返回 `None`。
    pub fn creation_ticks(pid: u32) -> Option<u64> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let mut creation: u64 = 0;
            let mut exit: u64 = 0;
            let mut kernel: u64 = 0;
            let mut user: u64 = 0;
            let ok = GetProcessTimes(
                handle,
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            );
            CloseHandle(handle);
            if ok == 0 || creation == 0 {
                None
            } else {
                Some(creation)
            }
        }
    }

    /// 进程是否仍活着**且确实是那个进程**。
    ///
    /// `expected_creation` 为 `None` 时退化成「只看存活」——只在调用方拿不到
    /// 创建时间时才允许这样用（状态文件残缺），并在输出里标注为不可信。
    /* ────────────────────── 窗口消息 ────────────────────── */

    const WM_KEYDOWN: u32 = 0x0100;
    const WM_KEYUP: u32 = 0x0101;
    /// `GetWindowThreadProcessId` 需要的指针类型是 DWORD*
    const MAPVK_VK_TO_VSC: u32 = 0;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(callback: unsafe extern "system" fn(Handle, isize) -> i32, param: isize)
            -> i32;
        fn GetWindowThreadProcessId(window: Handle, pid: *mut u32) -> u32;
        fn IsWindowVisible(window: Handle) -> i32;
        fn GetWindowTextW(window: Handle, buffer: *mut u16, max: i32) -> i32;
        fn PostMessageW(window: Handle, message: u32, wparam: usize, lparam: isize) -> i32;
        fn GetForegroundWindow() -> Handle;
        fn SetForegroundWindow(window: Handle) -> i32;
        fn GetWindowTextLengthW(window: Handle) -> i32;
        fn IsIconic(window: Handle) -> i32;
        fn ShowWindow(window: Handle, command: i32) -> i32;
        fn GetWindow(window: Handle, command: u32) -> Handle;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn MapVirtualKeyW(code: u32, map_type: u32) -> u32;
    }

    /// 找窗口时优先看没有 owner 的顶层窗口：游戏主窗口通常无 owner，
    /// 而启动瞬间弹出的输入法/提示窗口有 owner，不该被当成"游戏主窗口"。
    const GW_OWNER: u32 = 4;
    const SW_RESTORE: i32 = 9;

    #[derive(Debug, Clone)]
    pub struct WindowInfo {
        pub handle: isize,
        pub title: String,
        pub iconic: bool,
        pub foreground: bool,
    }

    struct FindState {
        pid: u32,
        /// 按「可见 > 有标题 > 无 owner > 面积大」排序后的最佳候选
        best: Option<(i32, WindowInfo)>,
    }

    unsafe extern "system" fn enum_callback(window: Handle, param: isize) -> i32 {
        let state = &mut *(param as *mut FindState);
        let handle = window as isize;

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(window, &mut pid);
        if pid != state.pid {
            return 1; // 继续枚举
        }

        let visible = IsWindowVisible(window) != 0;
        let iconic = IsIconic(window) != 0;
        let length = GetWindowTextLengthW(window);
        let mut buffer = vec![0u16; (length.max(0) as usize) + 1];
        let copied = if buffer.len() > 1 {
            GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32)
        } else {
            0
        };
        let title = String::from_utf16_lossy(&buffer[..copied.max(0) as usize]);

        let has_owner = !GetWindow(window, GW_OWNER).is_null();
        let foreground = GetForegroundWindow() == window;

        // 打分：可见 +8、有标题 +4、无 owner +2、前台 +1。
        // 只认「可见且有标题」的窗口作为候选——`EnumWindows` 会把大量
        // 隐藏的辅助窗口一起列出来，不过滤就会往看不见的窗口发按键。
        if !visible || title.is_empty() {
            return 1;
        }
        let mut score = 8;
        if !title.is_empty() {
            score += 4;
        }
        if !has_owner {
            score += 2;
        }
        if foreground {
            score += 1;
        }

        let info = WindowInfo {
            handle,
            title,
            iconic,
            foreground,
        };

        match &state.best {
            Some((best_score, _)) if *best_score >= score => {}
            _ => state.best = Some((score, info)),
        }

        1
    }

    /// 找出某个进程的「主窗口」。
    ///
    /// 只用 `EnumWindows` + `GetWindowThreadProcessId` 按 **pid** 匹配，
    /// 绝不按标题猜——那是「把按键发给无关进程」的根源（CLI-PRD 8.9）。
    pub fn find_main_window(pid: u32) -> Option<WindowInfo> {
        if pid == 0 {
            return None;
        }
        let mut state = FindState { pid, best: None };
        unsafe {
            EnumWindows(enum_callback, &mut state as *mut FindState as isize);
        }
        state.best.map(|(_, info)| info)
    }

    /// 该窗口是否已经是前台窗口
    pub fn is_foreground(handle: isize) -> bool {
        unsafe { GetForegroundWindow() == handle as Handle }
    }

    /// 尝试把窗口带到前台（最小化先还原）。
    ///
    /// Windows 对前台切换有限制，失败是常态而非异常——调用方要把结果
    /// 如实告诉用户，而不是假装成功。
    pub fn focus_window(info: &WindowInfo) -> bool {
        unsafe {
            if info.iconic {
                ShowWindow(info.handle as Handle, SW_RESTORE);
            }
            SetForegroundWindow(info.handle as Handle) != 0
        }
    }

    /// 构造按键消息的 lParam。
    ///
    /// 位布局（Win32 文档）：0-15 重复次数、16-23 扫描码、30 前一状态、31 转换状态。
    /// 扫描码必须真实——很多引擎用扫描码而非虚拟键码判键，填 0 就会被丢弃。
    fn key_lparam(virtual_key: u32, key_up: bool) -> isize {
        let scan = unsafe { MapVirtualKeyW(virtual_key, MAPVK_VK_TO_VSC) } as isize;
        let mut value = 1isize | (scan << 16);
        if key_up {
            value |= 1 << 30;
            value |= 1 << 31;
        }
        value
    }

    /// 向指定窗口投递一次「按下 + 抬起」。
    ///
    /// 用 `PostMessageW` 而不是 `SendInput`：后者打到**当前前台窗口**，
    /// 无法保证是我们的游戏（可能把按键灌进用户的编辑器）。`PostMessage`
    /// 带着明确的目标句柄，前提是句柄由 [`find_main_window`] 按 pid 查出。
    #[cfg(test)]
    pub fn key_lparam_for_test(virtual_key: u32, key_up: bool) -> isize {
        key_lparam(virtual_key, key_up)
    }

    pub fn post_key(info: &WindowInfo, virtual_key: u32) -> bool {
        let down = unsafe {
            PostMessageW(
                info.handle as Handle,
                WM_KEYDOWN,
                virtual_key as usize,
                key_lparam(virtual_key, false),
            )
        } != 0;
        if !down {
            return false;
        }
        let up = unsafe {
            PostMessageW(
                info.handle as Handle,
                WM_KEYUP,
                virtual_key as usize,
                key_lparam(virtual_key, true),
            )
        };
        up != 0
    }

    pub fn process_matches(pid: u32, expected_creation: Option<u64>) -> bool {
        if pid == 0 {
            return false;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }

            let mut code: u32 = 0;
            let alive = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE;

            let matched = if alive {
                match expected_creation {
                    // 身份不可用：只能报「活着」，由上层决定怎么呈现
                    None => true,
                    Some(expected) => {
                        let mut creation: u64 = 0;
                        let mut exit: u64 = 0;
                        let mut kernel: u64 = 0;
                        let mut user: u64 = 0;
                        let ok = GetProcessTimes(
                            handle,
                            &mut creation,
                            &mut exit,
                            &mut kernel,
                            &mut user,
                        );
                        ok != 0 && creation == expected
                    }
                }
            } else {
                false
            };

            CloseHandle(handle);
            matched
        }
    }
}

#[cfg(not(windows))]
mod imp {
    /// 非 Windows 不需要（fork/exec 不继承句柄）
    pub struct StdioInheritGuard;

    impl StdioInheritGuard {
        pub fn block() -> Self {
            Self
        }
    }

    pub fn install_ctrl_c_handler() {}
    pub fn ctrl_c_pressed() -> bool {
        false
    }
    pub fn current_process_id() -> u32 {
        std::process::id()
    }
    pub fn creation_ticks(_pid: u32) -> Option<u64> {
        None
    }
    pub fn process_matches(_pid: u32, _expected_creation: Option<u64>) -> bool {
        false
    }

    #[derive(Debug, Clone)]
    pub struct WindowInfo {
        pub handle: isize,
        pub title: String,
        pub iconic: bool,
        pub foreground: bool,
    }

    pub fn find_main_window(_pid: u32) -> Option<WindowInfo> {
        None
    }

    pub fn is_foreground(_handle: isize) -> bool {
        false
    }

    pub fn focus_window(_info: &WindowInfo) -> bool {
        false
    }

    pub fn post_key(_info: &WindowInfo, _virtual_key: u32) -> bool {
        false
    }
}

pub use imp::*;

/// 以「独立、无窗口、不继承当前控制台」的方式拉起子进程。
///
/// 后台测试宿主必须这样启动：它要在父进程退出后继续跑，并且绝不能因为用户在
/// 终端按了 Ctrl+C 就被连带打死（那会让游戏变成孤儿）。
#[cfg(windows)]
pub fn detach_flag() -> u32 {
    /// 新建进程组：父控制台的 Ctrl+C 不会广播给它
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    /// 不分配控制台窗口
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
}

#[cfg(not(windows))]
pub fn detach_flag() -> u32 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 无效 pid 必须直接返回空，不能去枚举全系统窗口碰运气
    #[test]
    fn find_window_rejects_zero_pid() {
        assert!(find_main_window(0).is_none());
    }

    #[cfg(windows)]
    mod lparam {
        use super::*;

        /// 按键消息的 lParam 位布局：位0=重复次数、位16-23=扫描码、
        /// 位30=前一状态、位31=转换状态。扫描码填 0 时部分引擎会丢键，
        /// 所以这里必须断言扫描码来自 MapVirtualKeyW。
        #[test]
        fn key_lparam_layout() {
            let vk = 0x52; // 'R'
            let down = imp::key_lparam_for_test(vk, false);
            let up = imp::key_lparam_for_test(vk, true);

            assert_eq!(down & 0xFFFF, 1, "重复次数必须为 1");
            let scan = (down >> 16) & 0xFF;
            assert_ne!(scan, 0, "扫描码不能为 0");
            assert_eq!(down >> 24, 0, "按下时位 30/31 必须为 0");

            assert_eq!(up >> 16 & 0xFF, scan, "按下与抬起的扫描码必须一致");
            assert_eq!((up >> 30) & 1, 1, "抬起必须置位 30");
            assert_eq!((up >> 31) & 1, 1, "抬起必须置位 31");
        }
    }
}
