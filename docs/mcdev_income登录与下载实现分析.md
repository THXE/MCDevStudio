# mcdev_income 登录与下载游戏功能实现分析

> 分析对象：[MCDFsteve/mcdev_income](https://github.com/MCDFsteve/mcdev_income)（Flutter / Dart）
> 用途：为 MCDevStudio 的 P0 待办「登录（URS + 447 风控）」「下载游戏（依赖登录）」提供可直接参考的实现路径。
> 配套：[功能清单](功能清单.md)、[启动测试](启动测试.md)

## 阅读约定

- 所有结论标注 `文件:行号`，行号基于 `main` 分支浅克隆快照，文件路径相对仓库根。
- 证据强度分三级：**源码直读**（默认可信）、**测试交叉印证**（标注 `test/`）、**仓库自带说明**（标注 `docs/`，未独立复核）。
- 本文只做静态分析，**未运行该程序、未实机登录、未真实下载**。涉及「服务端如何校验」的判断均属推断，已显式标注。

---

## 一、项目概览

| 项 | 内容 |
| --- | --- |
| 语言 / 框架 | Dart + Flutter，OreUI 组件库 |
| 规模 | `lib/` 下 135 个 dart 文件，约 1.22 MB |
| 核心分层 | `lib/core.dart` 声明「deliberately independent of Flutter and dart:ui」（`core.dart:1`），业务内核与 GUI 解耦，GUI 与 `--headless` CLI 共用同一实现 |
| 登录 | 纯手写协议，无网易官方 SDK；自实现 SM4、RSA、VDF、NECaptcha 桥接 |
| 下载 | 官方 MCS 清单接口 + 官方 CDN，逐文件 MD5 校验 |

体量最大的几个文件（与本主题相关）：

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `lib/development/launcher_io.dart` | 2731 | 开发环境全部业务实现（含下载安装、启动测试） |
| `lib/development/development_panel.dart` | 1858 | 开发页 UI |
| `lib/core/login_service.dart` | 1516 | 登录协议全部实现 |
| `lib/services/mcdev_api.dart` | 820 | 开发者平台 JSON 接口客户端 |
| `lib/development/mcs_api.dart` | 489 | MCS 游戏服务客户端（清单 + 令牌 + 加密信封） |

---

## 二、登录功能

### 2.1 入口分层

| 层 | 位置 | 职责 |
| --- | --- | --- |
| UI 设置页 | `settings_page.dart:88-96`、`:236-248` | 「登录」按钮 push `LoginPage`；展示状态与 Cookie 数量 |
| UI 登录页 | `login_page.dart:47-115` | 表单校验 → 调登录 → 承载验证码窗口 |
| Flutter 适配层 | `login_cookie_helper.dart:4-77` | 绑定 `CoreRuntime` 依赖、`sessionRevision` 变更通知 |
| 业务核心 | `core/login_service.dart` | 全部协议实现（作为 `part` 编入 `core.dart:25`） |
| 平台接口 | `mcdev_api.dart:748-763` | 用 cookie 头调用开发者平台 JSON 接口 |
| CLI 入口 | `cli/cli.dart:344-385` | `auth login/status/logout` 复用同一 `LoginService` |

适配层每次调用先 `_configure()` 注入运行时依赖：

```dart
// lib/services/login_cookie_helper.dart:11-24
static void _configure() {
  CoreRuntime.preferences = AppPreferences.getInstance;
  CoreRuntime.secrets = AppSecretStore.getInstance;
  CoreRuntime.onAuthExpired = notifySessionExpired;   // 平台 401 回调
  CoreRuntime.log = app_logger.info;
  CoreRuntime.system = switch (defaultTargetPlatform) { ... };  // 上报给 URS
}
```

登录成功或清除后自增 `sessionRevision`（`login_cookie_helper.dart:65`、`:72`），各页面监听该值刷新。

### 2.2 双通道判定与回退

判定**只看邮箱域名**（`login_service.dart:801-804`）：

```dart
static bool _isOverseaEmail(String email) {
  final lower = email.toLowerCase();
  return lower.endsWith('@gmail.com') || lower.endsWith('@outlook.com');
}
```

顺序与回退（`login_service.dart:178-217`）：gmail/outlook 先海外后国内，其余先国内后海外。只有 `_shouldTryNextLoginChannel` 认可的错误才继续下一通道，否则直接 `rethrow`：

```dart
// lib/core/login_service.dart:206-217
for (final attempt in attempts) {
  try {
    return await attempt();
  } on McDevException catch (error) {
    firstError ??= error;
    if (!_shouldTryNextLoginChannel(error)) {
      rethrow;
    }
  }
}
throw firstError ?? McDevException('登录失败', _mcdevUri());
```

回退白名单是**中文文案匹配**，不是错误码（`login_service.dart:806-811`）：

```dart
static bool _shouldTryNextLoginChannel(McDevException error) {
  final message = error.message;
  return message.contains('账号不存在') ||           // 对应 ret 420
      message.contains('海外登录响应') ||
      message.contains('密码不正确或账号不存在');
}
```

注意两点设计后果：
- 最终抛**第一个**错误（`:216`），第二通道的真实失败原因被丢弃。
- 改任何一条中文文案都会静默破坏双通道回退。

`test/login_service_test.dart:366-378` 验证了国内 420 会回退海外并成功。

### 2.3 国内 URS 通道时序

#### 统一加密信封

所有 URS 调用经 `_postUrsJson`，路径前缀 `/dl/zj/mail/`（`:813`）。流程：明文 JSON → SM4/ECB + PKCS#7 → 全小写 hex → 包成 `{"encParams": hex}`：

```dart
// lib/core/login_service.dart:440-455（节选）
final payload = <String, dynamic>{...data};
payload.putIfAbsent('channel', () => 0);
payload['topURL'] = 'https://$_mcdevHost/';
payload['rtid'] = _randomString(32);                 // 32 位随机请求 id
final encrypted = _sm4EncryptHex(jsonEncode(payload), _ursSm4Key);
final response = await client.post(uri, headers: {
  'Content-Type': 'application/json',
  'Origin': 'https://$_ursHost',
  'Referer': 'https://$_ursHost/webzj/v1.0.1/pub/index_dl2.html',
  if (cookies.isNotEmpty) 'Cookie': _buildCookieHeader(cookies),
}, body: jsonEncode({'encParams': encrypted}));
_mergeSetCookies(cookies, response);                 // 累积 set-cookie
```

三个字段永远自动补齐：`channel=0`、`topURL`、`rtid`（测试固定校验，`login_service_test.dart:502-506`）。

#### 逐步时序

| 步 | 端点 | 关键参数 | 说明 |
| --- | --- | --- | --- |
| 1 | `ini`（`:251-256`） | `pd`、`pkid`、`pkht` | 初始化，返回 `capFlag`、`capId` |
| 2 | 条件分支（`:300-302`） | — | `capFlag == 6` 时伪造 `ret=447` 异常，立刻走验证 |
| 3 | `powGetP`（`:483-503`） | `pd`、`pkid`、`un` | 取 `pVInfo`，`needCheck` 为真才算 VDF |
| 4 | `gt`（`:314-319`） | `un`、`pkid`、`pd` | 取**一次性**票据 `tk` |
| 5 | `l`（`:325-342`） | 见下 | 真正提交登录 |
| 6 | `_completeUrsCookieSet`（`:348-352`） | — | 消费 `nextUrls`，补齐 `S_INFO` / `P_INFO` |
| 7 | `_finishDeveloperLogin`（`:353-357`） | — | `POST /users/login` 建立开发者平台会话 |
| 8 | 断言（`:359-362`） | — | 缺 `S_INFO`/`P_INFO` 直接报错，不落库 |

第 5 步 `l` 的完整参数（`:329-341`）：

```dart
data: {
  'un': email,
  'pw': _rsaEncryptPassword(password),   // RSA-1024 PKCS#1 v1.5
  'pd': _ursProduct,
  'l': 0,
  'd': 10,
  't': DateTime.now().millisecondsSinceEpoch,
  'pkid': _ursPromark,
  'domains': '',
  'tk': tk,                              // 上一步的一次性票据
  'pwdKeyUp': 0,
  'pVParam': ?powerData,                 // Dart 空感知元素：为 null 时整键省略
}
```

第 3~5 步包在 `while (true)` 里（`:305-347`），遇 447 就验证后重来——因为注释说明「凭证与证明都是一次性且可能在用户做验证时过期」（`:307-308`）。

> **端点核实**：全仓库 URS 子路径只有 `ini`、`vfscp`、`powGetP`、`gt`、`l`、`go` 六个。**没有 `powGetR`**。验证码 token 回填端点是 `vfscp`（`:286-297`）。

#### 密码预处理与 RSA

- 预处理仅 `utf8.encode(password)`，无哈希、无盐（`:1018-1019`）。
- 长度上限 117 字节（128 减去 11 字节 PKCS#1 开销），超长抛「密码过长」（`:1020-1023`）。
- 手写 PKCS#1 v1.5 填充：`0x00 || 0x02 || 非零随机填充 || 0x00 || 明文`，固定 128 字节，`modPow` 后 base64：

```dart
// lib/core/login_service.dart:1024-1040（节选）
final block = <int>[0, 2];
final paddingLength = keyLength - bytes.length - 3;
for (var i = 0; i < paddingLength; i++) {
  var value = 0;
  while (value == 0) { value = _random.nextInt(255) + 1; }   // 非零填充
  block.add(value);
}
block..add(0)..addAll(bytes);
final message = _bigIntFromBytes(block);
final encrypted = message.modPow(
  BigInt.parse(_ursPublicExponent, radix: 16),
  BigInt.parse(_ursPublicModulus, radix: 16),
);
return base64Encode(_bytesFromBigInt(encrypted, keyLength));
```

#### `nextUrls` 消费与 cookie 合并

`l` 成功后返回 `nextUrls`（`:565-600`）：`http://` 强制改写成 `https://`（`:579`）；路径为 `/dl/zj/mail/go` 的改走 `_postUrsJson(path:'go')` 并把原 query 拆成字段（`:581-587`）；其余 URL 直接 GET 吸取 `set-cookie`（`:588-598`）。**`S_INFO` / `P_INFO` 正是在这一步拿到的。**

`_rawQueryParameters`（`:876-894`）**不做 URL 解码**，`opaque%2Bvalue` 保持原样（测试确认，`login_service_test.dart:573`）。

cookie 合并（`:824-849`）会正确跳过 `Expires=` 内部的逗号（`_splitSetCookieHeader`，`:851-874`），并把**空值语义化为删除**：

```dart
// lib/core/login_service.dart:843-847
if (value.isEmpty) {
  cookies.remove(name);      // 服务端用空值表示清除该 cookie
} else {
  cookies[name] = value;
}
```

### 2.4 VDF 工作量证明（`_solveUrsVdfPower`）

仅当 `hashFunc == 'VDF_FUNCTION'` 才执行，否则直接拒绝（`:505-512`）。`args` 中 `puzzle`/`mod`/`x`/`t`/`sid` 任一缺失即抛「参数不完整」（`:514-532`）。

逐步骤（`:534-562`）：

1. `mod`、`x` 按**十六进制**解析为 `BigInt`（`:534-535`）。
2. `Stopwatch` 计时，循环执行 `x = (x * x) % modulus`（`:538-540`）——重复平方模，是天然串行、不可并行的延迟函数。
3. 退出条件：次数达 `t` **且** 耗时 ≥ `minTime`（默认 1000 ms）；耗时 > `maxTime`（默认 1050 ms）立即 `break`。工作量由服务端下发的 `t` 与时间窗共同约束。
4. 签名原文键序**固定**为 `runTimes&spendTime&t&x`（顺序敏感，`:942-951`）：

```dart
// lib/core/login_service.dart:942-951
static String _encodePowerSignParams(Map<String, Object> values) {
  const sortedKeys = ['runTimes', 'spendTime', 't', 'x'];
  return sortedKeys
      .map((key) => '${Uri.encodeComponent(key)}='
          '${Uri.encodeComponent(values[key].toString())}')
      .join('&');
}
```

5. `sign = _powSign(signParams, count)` 是 **MurmurHash3 x86-32 变体**（`:953-1004`）：种子为 `count`，块常量 `0xcc9e2d51` / `0x1b873593`，末尾用 `0x85ebca6b` / `0xc2b2ae35` 混淆。纯整数混淆，非密码学强度。
6. 返回结构（`:556-562`）：

```dart
return {
  'puzzle': puzzle,
  'spendTime': spendTime,
  'runTimes': count,
  'sid': sid,
  'args': jsonEncode({'x': resultHex, 't': count, 'sign': sign}),
};
```

注意 `args` 是**被再序列化成字符串**的 JSON，整体作为 `l` 的一个字段，再被外层 SM4 加密。

### 2.5 447 风控完整链路

#### 识别与数据结构

任何 URS 响应 `ret == '447'` 即翻译为异常并带出 `capId`（`:469-476`）：

```dart
// lib/core/login_service.dart:470-476
if (ret == '447') {
  throw LoginChallengeException(
    ret, uri,
    captchaId: decoded['capId']?.toString() ?? '',
  );
}
```

三件套（`:4-25`）：

| 类型 | 字段 | 用途 |
| --- | --- | --- |
| `LoginCaptchaChallenge` | `captchaId`、`email`、`ret` | 传给验证窗口 |
| `LoginChallengeException extends McDevException` | `ret`、`captchaId` | 跨层传递挑战（headless 调用者必须原样上抛，不得重试） |
| `typedef LoginCaptchaHandler = Future<String?> Function(LoginCaptchaChallenge)` | — | UI 注入的验证回调 |

#### 触发点与重试上限

两条触发路径：`ini` 的 `capFlag == 6`（`:300-302`）、`gt`/`l` 返回 447（`:344-346`）。`verifyCaptcha`（`:259-298`）规则：

- 响应里的 `capId` 覆盖初始化值（`:260-262`，测试 `login_service_test.dart:179-198`）。
- **最多 2 次**（含初始化那次）：`onCaptcha == null || challenges >= 2` 直接抛出（`:263-269`）。
- `capId` 为空抛「网易未返回安全验证配置」（`:270-272`）；用户取消（返回 null/空白）抛「已取消安全验证」（`:281-283`）。
- 验证通过后回填 `vfscp`，`acceptedReturns` 收紧为 `{'201'}`，且**不带密码字段**：

```dart
// lib/core/login_service.dart:284-297
// The official SDK's onVerify token is verified in the existing URS
// cookie session. No password or URS cookies are given to the browser.
await _postUrsJson(
  client: client, cookies: cookies, path: 'vfscp',
  data: {'un': email, 'pd': _ursProduct, 'pkid': _ursPromark, 'cap': validate},
  acceptedReturns: const {'201'},
);
```

测试断言该 payload 不含 `pw`（`login_service_test.dart:546`）。

#### 验证窗口：本机回环服务 + 内嵌 WebView

这是整个登录里最值得借鉴的设计。分层：
`WebViewLoginCaptcha.start`（`login_captcha_window.dart:28-94`）→ `LoginCaptcha.start`（`login_captcha.dart:7-19`，按 `dart.library.io` 条件导入）→ `login_captcha_io.dart:10-104`（回环 HTTP 服务 + 内联页面）+ `login_captcha_window.dart:112-259`（原生窗口 / WebView2）。

**不是纯 WebView 直连**，链路是：

```
Flutter 进程
  ├─ HttpServer.bind(loopbackIPv4, 0)           ← 随机端口
  ├─ 页面路径含 32 字节随机 token                ← /<token>/
  ├─ 内嵌 WebView 打开 http://127.0.0.1:<port>/<token>/
  │     └─ 页面加载官方 https://cstaticdun.126.net/load.min.js
  │     └─ initNECaptcha({captchaId, onVerify})
  └─ onVerify 拿到 validate → fetch POST 回 /<token>/verify → 服务端 finish()
```

关键实现点：

| 要点 | 证据 |
| --- | --- |
| 回环端口随机，路径带 32 字节随机 token | `login_captcha_io.dart:48`、`:52-61` |
| 页面只含 `captchaId`，**不含邮箱/密码/cookie** | `login_captcha_io.dart:63-65` |
| 加载官方脚本，失败自动降级备用 CDN | `login_captcha_io.dart:327-336` |
| `initNECaptcha` 用 `mode:'bind'`，20 s 超时 | `login_captcha_io.dart:300-317` |
| 回环服务防护 | `:114-157` |
| 结果分类 | `:172-187` |
| 超时 3 分钟 | `login_captcha.dart:11`、`login_captcha_io.dart:41-44` |
| 取消经 future 提前结束 | `login_captcha_io.dart:31-40` |

回环服务的防护清单（`login_captcha_io.dart:114-157`）：

```dart
response.headers
  ..set(HttpHeaders.cacheControlHeader, 'no-store')
  ..set('Referrer-Policy', 'no-referrer')
  ..set('X-Frame-Options', 'DENY')
  ..set('X-Content-Type-Options', 'nosniff')
  ..set('Content-Security-Policy',
      "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'");
// 校验 Host == page.authority
// 校验 Origin == page.origin（POST 时强制）
// 拒绝 Sec-Fetch-Site: cross-site
// 拒绝任何带 query 的请求
// body ≤ 8192 字节，validate ≤ 4096 字符
```

窗口侧（`login_captcha_window.dart`）：

| 要点 | 证据 |
| --- | --- |
| Windows 需 WebView2 运行时，缺失提示安装 | `:137-144` |
| 系统临时目录建私有 profile + InPrivate，防 cookie 残留 | `:145-151`、`:185-194` |
| 导航白名单只允许主框架停在初始页 | `:100-110`、`:363-373` |
| 拒绝全部权限申请与新窗口 | `:376-395` |
| Windows 先隐藏再 `show()`，避开创建期关窗竞态 | `:281-290`、`:330-348` |
| 成功先置 `finished` 再关窗，避免 `onExit` 把成功误判为取消 | `:83-92` |

### 2.6 海外通道

`_loginWithOverseaEmail`（`login_service.dart:377-430`）：

- 接口：`POST https://mc-launcher.webapp.163.com/users/oversea/login_check`（`:382`）。
- 请求体：`{"urs": email, "password": password, "remember": false}`（`:392-396`）——**密码明文进 JSON**，安全性完全依赖 HTTPS。
- 成功判定：HTTP 200 且 `status` 缺省 / `ok` / `200`（`:398-408`）；token 可来自 `data.token` 或顶层 `token`（`:410-415`）。
- 落地为 `LoginSessionKind.oversea`，token 同时写进 `cookies['oversea_authcode']`（`:416-422`）。
- **有效期 7 天**，与国内共用 `_tokenLifetime = Duration(days: 7)`（`:38`）。
- 后续该 token 以 `ACCOUNT-TOKEN` 头补进平台接口（`mcdev_api.dart:755-758`）与 MCS 令牌交换（`mcs_api.dart:419-424`）。

### 2.7 会话持久化

#### 抽象

```dart
// lib/core/secret_store.dart:1-6
abstract interface class SecretStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}
```

平台实现选择顺序：测试注入 → 桌面原生库 → 移动端 MethodChannel → 内存兜底（`storage/app_secret_store.dart:21-35`）。

#### 载荷格式

Secret 键 `login_session_v1`（`login_service.dart:30`），载荷是 JSON，**仅未过期时才写 token/cookies**：

```dart
// lib/core/login_service.dart:696-704
return jsonEncode({
  'version': 1,
  'email': session.email,
  'kind': session.kind.name,
  'expires_at': session.expiresAt.millisecondsSinceEpoch,
  if (!expired && session.token.isNotEmpty) 'token': session.token,
  if (!expired && session.cookies.isNotEmpty) 'cookies': session.cookies,
});
```

读取时反向校验：过期只回元数据；海外缺 token 或国内缺 cookies 视为无效（`:707-742`）。

#### Windows 凭据管理器

`WindowsSecretStore` 用 Win32 FFI 直调 `CredReadW` / `CredWriteW` / `CredDeleteW`（`windows_secret_store.dart`），不经 Flutter 插件，因此 CLI 也能用（`:140-145`）。

| 要点 | 证据 |
| --- | --- |
| 条目名 `mcdev_income:$scope:$key` | `:161` |
| `CRED_TYPE_GENERIC=1`、`CRED_PERSIST_LOCAL_MACHINE=2` | `:12-13`、`:310-321` |
| blob 超 2048 字节自动分块写 `#0..#N` + 清单 `{"__mcdev_chunks__":N}` | `:19-20`、`:212-245` |
| 网络/SSH 会话下 `ERROR_NO_SUCH_LOGON_SESSION=1312` 时降级 DPAPI 写 `session.dpapi` | `:15-17`、`:164-194` |
| 全部读写套 `withFileLock` 跨进程文件锁 | `:165-194` |

其他平台：macOS 走 Keychain、Linux 走 `libsecret` + `secret-tool` 兜底且**绝不明文**。存储按路径隔离：`scope = sha256(绝对路径)[0..16]`（`desktop_secret_store_io.dart:18-22`）。

#### legacy 明文清理（三层）

1. **读取时迁移**：`readLoginSession` 先迁 legacy 键，然后**无条件删除全部 legacy 键（含明文密码键）**（`:655-693`）；即使安全存储写入抛错也先清 `login_password_v1` 再 rethrow（`:679-686`）。
2. **首次 GUI 启动种子迁移**：`migrateGui` 跳过所有 `login_` 前缀键防明文进 JSON（`file_preferences.dart:171-177`），再调 `migrateLegacySeed`，其语义是「always discarding any saved password」（`login_service.dart:157-171`）。
3. **SharedPreferences 清剿**：桌面模式删全部 legacy 明文键（`app_preferences.dart:31-38`）；macOS 旧容器 plist 用 `plutil -remove` 逐键抹除（`file_preferences.dart:84-112`）。

#### 过期语义

- 过期是**纯本地时间比较**（`models.dart:239-240`）：`!expiresAt.isAfter(now)`。
- 登录时写死 `now + 7 天`，**全程无续期、无 refresh**。
- `readCookies` 遇过期直接返回空 map（`:70-73`），业务侧表现为「未登录」。
- 读到「已过期但残留凭证」的载荷会自动重写只剩元数据（`:112-123`）——**读取即擦除**。
- `markSessionExpired`（`:132-155`）把 `expiresAt` 改成 `now - 1s`，只保留 email/kind，丢弃 cookie 与 token，以便提示重登。
- `clearLogin`（`:233-241`）删 Secret 条目 + 置 `login_state_managed_v1=true` + 清空全部 legacy 键。

### 2.8 Cookie 复用

`readCookies`（`:63-86`）按通道分流：海外把 token 伪装成 `oversea_authcode`，国内摊平 cookie 表。`buildCookieHeader`（`:88-97`）拼成 `k=v; k=v` 并跳过空键值（`:817-822`）。

消费方清单：

| 位置 | 用途 |
| --- | --- |
| `mcdev_api.dart:748-763` | 所有平台 JSON 接口的 `Cookie` 头，并补 `ACCOUNT-TOKEN` |
| `home_page.dart:63-68` | 概览 / 排行榜；cookie 为空抛「请先到设置里登录」 |
| `income_page.dart:573`、`:1149`、`:1160` | 收益汇总 |
| `mailbox_button.dart:53`、`mailbox_page.dart:37` | 站内邮件 |
| `development_page.dart:318` → `launcher_io.dart:1067-1077` | 开发页；以 cookie 的 sha256 作账号指纹，变化即失效令牌与清单缓存 |
| `mcs_api.dart:407-459` | 用 cookie 换 MCS 短期游戏令牌 |
| `cli.dart:224-251` | CLI `api()`：优先环境变量 `MCDEV_COOKIE`，否则读本地会话 |

**被动过期信号闭环**：

```
平台返回 401 且 cookie 非空
  → CoreRuntime.onAuthExpired()            (mcdev_api.dart:825-828)
  → notifySessionExpired() → markSessionExpired() + 广播  (login_cookie_helper.dart:26-37)
  → HomeShell 订阅并弹「登录已过期」对话框  (home_shell.dart:32-34、:60-100)
  → 启动时另主动检查一次                    (home_shell.dart:52-58)
```

### 2.9 关键常量与错误码

均为硬编码类常量（`login_service.dart:49-60`）：

| 常量 | 值 | 用途 |
| --- | --- | --- |
| `_mcdevHost` | `mcdev.webapp.163.com` | 开发者平台站点、`pkht`、`topURL` |
| `_launcherHost` | `mc-launcher.webapp.163.com` | 海外登录与 `/users/login` |
| `_ursHost` | `dl.reg.163.com` | URS 主机，路径前缀 `/dl/zj/mail/` |
| `_ursProduct` | `x19_developer` | 参数 `pd`（产品号） |
| `_ursPromark` | `kBSLIYY` | 参数 `pkid`（产品 key） |
| `_ursSm4Key` | 32 hex = 16 字节 | SM4/ECB 对称密钥 |
| `_ursPublicModulus` | 512 hex | RSA-1024 公钥模数 |
| `_ursPublicExponent` | `010001` | RSA 公钥指数 |

> **安全边界说明**：SM4 密钥与 RSA 公钥都写死在客户端源码里，属「逆向即可得的静态密钥」，价值仅在于协议混淆而非真实保密；RSA 只用于传输密码，固无前向安全性。SM4 实现在 `:1061-1176`（S 盒 `:1213-1470`、CK 表 `:1472-1505`），测试用独立解码器做往返 + 国标向量双校验。

`_ursErrorMessages`（`:1178-1211`）以 `ret` 或 `ret-dt` 复合键命中并覆盖服务端文案（`:902-913`），覆盖 `401`/`402`/`408`/`409`/`412~420`/`423`/`427`/`428`/`441~445`/`447`/`500`/`503`/`505`。注意 **`441~445` 已映射但未实现处理**，最终只变成一条提示文案。

---

## 三、下载游戏功能

### 3.1 端到端链路

```
DevelopmentPage
  → DevelopmentEnvironmentPanel（每个 Tab 一个 DevelopmentLauncher）
  → DevelopmentVersionDialog（「已安装」/「可下载」两个视图）
  → launcher.installVersion(version) / installLatest()
  → _operation()：busy 门禁 + 跨进程文件锁 + DownloadControl
  → _loadCatalog()：_connectAccount() → McsApi.catalog()
  → _installPackage()：下 patch.json → 下 zip → 解压暂存 → 逐文件校验 → rename 提交
```

| 步骤 | 位置 |
| --- | --- |
| 面板入口 | `development_panel.dart:775-779`（「管理游戏版本」「浏览可下载版本」） |
| 无游戏时主按钮变安装 | `development_panel.dart:1421-1424` |
| 弹窗打开 | `development_panel.dart:638-646` |
| 弹窗自动拉清单 | `version_dialog.dart:34-43` |
| 安装按钮 | `version_dialog.dart:106-127`（未安装且未登录则禁用） |
| 接口抽象 | `launcher_service.dart:388-392` |
| 实现主体 | `launcher_io.dart:1103-1270` |

### 3.2 版本清单来源

#### 服务地址发现（先发现再解析资源路径）

```dart
// lib/development/mcs_api.dart:338-355（节选）
final response = await client.get(Uri.parse(
    'https://x19.update.netease.com/serverlist/experience.0.4.json'))
  .timeout(const Duration(seconds: 30));
final uri = Uri.parse(data['WebServerUrl']);
if (uri.scheme != 'https' || !uri.host.endsWith('.nie.netease.com')) {
  throw const DevelopmentStorageException('游戏服务地址无效。');
}
```

#### 清单接口

`POST /interconn/web/pack-setting/get-for-mcstudio`，正文 `{'setting_name': 'sdkclient_full_patchlist'}`（`mcs_api.dart:461-469`）。返回的 `entity['setting_value']` 是**字符串**，需要二次 `jsonDecode`（`:466-468`）。

鉴权**不用 Cookie**：Cookie 只用于向开发者平台换短期游戏令牌，游戏服务请求改用 `user-id` / `user-token` 头（`mcs_api.dart:366-376`）。

#### `GameCatalog.fromJson` 解析规则（`mcs_api.dart:219-309`）

| 规则 | 证据 |
| --- | --- |
| `entities` 为 版本号 → `{url, md5, size}` | `:220-230`、`:294` |
| 仅接受 `^\d+(\.\d+){1,5}$`；`PCLauncher_x64` 等启动器别名跳过 | `:233` |
| 条目须 http(s)、host 非空、无 userInfo、路径以 `/patch.json` 结尾、md5 为 32 位 hex，否则 `skipped++` | `:235-248` |
| 架构：路径含 `Win64`/`Win32`，否则用渠道指针推断 | `:249-267` |
| 客户端类型：命中 `*_haldra_x64` 或路径含 `haldra\|renderdragon` → `haldra` | `:274-283` |
| 渠道：`stable` / `stable_new`→preview / `beta` / `test`，含 `_x64`、`_haldra_x64` 变体 | `:224-229`、`:284-293` |
| 稳定版只认 `stable_x64` 指针 | `:216-217`、`:304-306` |
| 排序：版本号分段数值降序 | `:160-170`、`:301` |

**zip 地址不是独立字段**，由 patch 地址推导：

```dart
// lib/development/mcs_api.dart:194-197
Uri get zipUrl => patchUrl.replace(
  path: '${patchUrl.path.substring(0, patchUrl.path.length - '/patch.json'.length)}.zip',
);
```

`skippedEntries` 会回传 UI 显示「N 个下载描述无效的条目已略过」（`version_dialog.dart:316-319`）。

> 仓库自带说明（`docs/development.md:166-172`，未独立复核）：2026-09-30 实测清单含 249 个数值版本（x64 59、x86 190），稳定指针为 `3.8.0.313229`。**稳定指针不等于最新数值版本**——这是失败路径设计上必须注意的一点。

#### CDN 签名

```dart
// lib/development/mcs_api.dart:312-330（节选）
const keys = {
  'g79.gdl.netease.com': 'mEE7Cot48r9j2AvEL2N6jpXEc',   // 协议常量，非账号密钥
  'x19.gdl.netease.com': 'l6FL78MtyLSyvkBRjo3b8kBHM',
};
final key = keys[uri.host];
if (key == null) return uri;                            // 未知 host 原样返回
final expires = ((now ?? DateTime.now()).add(const Duration(hours: 12))
    .millisecondsSinceEpoch ~/ 1000).toRadixString(16);
final hash = md5.convert(utf8.encode('$key$path$expires')).toString();
return uri.replace(query: 'key1=$hash&key2=$expires${uri.hasQuery ? '&${uri.query}' : ''}');
```

`key1 = md5(key + path + expires)`，`key2 = expires`（16 进制 Unix 秒），有效期 12 小时。调用点：`launcher_io.dart:1154`（patch.json）、`:1170`（zip）。

### 3.3 登录依赖与令牌交换

```dart
// lib/development/mcs_api.dart:407-434（节选）
Future<McsSession> authenticateDeveloper(String cookie) async {
  session = null;
  if (cookie.isEmpty) {
    throw const DevelopmentStorageException('请先使用软件现有登录入口登录开发者账号。');
  }
  final headers = <String, String>{... 'Cookie': cookie};
  for (final part in cookie.split(';')) {          // oversea_authcode → ACCOUNT-TOKEN
    if (index > 0 && part.substring(0, index).trim() == 'oversea_authcode') {
      headers['ACCOUNT-TOKEN'] = part.substring(index + 1).trim();
    }
  }
  final response = await client.post(
    Uri.https('mc-launcher.webapp.163.com', '/users/refresh_mcs_user_token'),
    headers: headers, body: '{}');
```

返回体校验 `status=='ok'`、`user_id>0`、`token` 非空、`expired_at` 未过期（`:443-452`）。游戏服务响应码 `10`/`22` 视为登录失效并清 session（`:394-401`）。

令牌刷新策略（`launcher_io.dart:1067-1087`）：

```dart
Future<String> _refreshAccount() async {
  final cookie = await _cookieProvider();
  final fingerprint = sha256.convert(utf8.encode(cookie)).toString();
  if (fingerprint != _accountFingerprint) {   // Cookie 变化 → 丢弃旧令牌与旧清单
    api.session = null;
    catalog = null;
    _accountFingerprint = fingerprint;
  }
  loggedIn = cookie.isNotEmpty;
  return cookie;
}

Future<void> _connectAccount() async {
  final cookie = await _refreshAccount();
  final expiry = api.session?.expiresAt ?? 0;
  if (api.session == null ||
      expiry <= DateTime.now().millisecondsSinceEpoch ~/ 1000 + 60) {  // 提前 60 秒续期
    await api.authenticateDeveloper(cookie);
  }
}
```

- 未登录：`cookie` 为空串 → `loggedIn=false` → `authenticateDeveloper('')` 抛错（`mcs_api.dart:409-411`），UI 按钮同步禁用并给「前往登录」入口（`version_dialog.dart:112-115`、`:329-341`）。
- Cookie 注入链：`development_page.dart:318`（`LoginCookieHelper.buildCookieHeader`）→ `development_panel.dart:61-66` → `launcher_io.dart:69-72` → `:1068`。
- 令牌**只存内存**，进程重启后重新读取登录。

### 3.4 下载实现

传输层是单请求串行读流，**支持续传，无分片、无并发**：

```dart
// lib/development/download_io.dart:52-99（节选）
final part = File('${destination.path}.part');
for (var attempt = 0; attempt < 2; attempt++) {          // 只有 2 次尝试
  control?.check();
  var offset = await part.exists() ? await part.length() : 0;
  final request = http.Request('GET', url);
  request.headers['Accept-Encoding'] = 'identity';       // 禁压缩，保证字节对齐
  if (offset > 0) request.headers['Range'] = 'bytes=$offset-';
  final response = await client.send(request).timeout(const Duration(seconds: 30));
  if (response.statusCode == 416 && offset > 0) {
    await response.stream.drain<void>();
    if (await valid(part)) return part.rename(destination.path);
    await part.delete();
    continue;
  }
  if (response.statusCode != 200 && response.statusCode != 206) { ... }
  if (response.statusCode == 200) offset = 0;            // 服务器忽略 Range → 从头下
```

| 要点 | 证据 |
| --- | --- |
| 206 需校验 `content-range` 起点等于本地 offset，否则抛「下载服务器返回了错误的续传范围」 | `:81-90` |
| 长度自检：`total != 0 && completed != total` → 「下载尚未完成，重试时会继续下载」 | `:114-116` |
| 超时：建连/响应头 30 s，单块 45 s | `:60-62`、`:97-99` |
| 进度节流 150 ms | `:103-108` |

进度到 UI 的路径：`onProgress = _update`（`launcher_io.dart:1158`、`:1174`）→ `progress = value; _notify()`（`:800-803`）→ 进度条 `OreProgressBar(value: progress?.fraction)`（`development_panel.dart:1592-1599`）。暂停按钮仅当 `progress.message == '下载中'` 时显示（`development_panel.dart:1623-1624`），点击调 `launcher.cancel()`（`launcher_io.dart:2623-2626`），抛 `DownloadCancelled`，提示「下载已暂停，重试时会继续。」

**两处下载的摘要策略不同**：

| 对象 | 目标文件 | 摘要校验 | 复用条件 |
| --- | --- | --- | --- |
| patch.json | `downloads/<version>-patch.json` | `expectedMd5: package.patchMd5` | `valid()` 命中即返回 |
| 游戏 zip | `downloads/minecraft-<version>.zip` | **无整包摘要** | 仅要求存在且非空 |

```dart
// lib/development/download_io.dart:29-51（节选）
Future<bool> valid(File file) async {
  if (!await file.exists()) return false;
  if (expectedSha256 != null && ... != expectedSha256) return false;
  if (expectedMd5 != null && ... != expectedMd5) return false;
  return expectedSha256 != null || expectedMd5 != null;   // 无期望值 → 永不判「有效」
}
if (await valid(destination)) return destination;
if (reuseCompleted && expectedSha256 == null && expectedMd5 == null &&
    await destination.exists() && await destination.length() > 0) {
  control?.check();
  return destination;                                     // 非空即视为可复用缓存
}
```

设计意图见注释（`:15-26`）：整包权威校验交给官方 patch 清单，`.part` 永远不算完成品。代价是 zip 缓存本身无摘要保护。

### 3.5 校验：算法、对象、失败处理

**patch.json 结构** = `{"md5": {"<相对路径>": "<32 位 MD5>"}}`：

```dart
// lib/development/game_archive_io.dart:117-138（节选）
Map<String, String> parseGamePatch(String text) {
  final entries = jsonDecode(text)['md5'];
  if (entries is! Map || entries.isEmpty) {
    throw const DevelopmentStorageException('游戏补丁清单无效。');
  }
  for (final entry in entries.entries) {
    final key = safeArchivePath(entry.key as String);
    if (entry.value is! String ||
        !RegExp(r'^[a-fA-F0-9]{32}$').hasMatch(entry.value) ||
        !lower.add(key.toLowerCase())) {          // 大小写去重，防 Win/mac 冲突
      throw const DevelopmentStorageException('游戏清单包含无效摘要或重复路径。');
    }
    hashes[key] = entry.value.toLowerCase();
  }
  if (!hashes.containsKey('Minecraft.Windows.exe')) {
    throw const DevelopmentStorageException('游戏清单缺少主程序。');
  }
  return hashes;
}
```

**逐文件 MD5 校验 + 清单即白名单**（`game_archive_io.dart:140-183`）：

```dart
await rejectTreeLinks(root);                        // 先拒绝符号链接
// 权威清单即白名单：清单外的 DLL 不允许被加载
await for (final entity in Directory(root).list(recursive: true, followLinks: false)) {
  if (entity is File) {
    final relative = p.relative(entity.path, from: root).replaceAll('\\', '/');
    if (!hashes.containsKey(relative) &&
        !['patch.json', '.mcdev-game.json'].contains(relative)) {
      await entity.delete();                        // 多余文件直接删
    }
  }
}
for (final entry in hashes.entries) {
  control?.check();
  final path = p.join(root, entry.key);
  if (await FileSystemEntity.type(path, followLinks: false) != FileSystemEntityType.file ||
      (await md5.bind(File(path).openRead()).first).toString() != entry.value) {
    throw DevelopmentStorageException('游戏文件校验失败：${entry.key}');
  }
}
```

这是本次分析里最值得抄的一条：**校验不止于「清单里的文件都对」，还要「清单外的文件全删」**，理由是防止额外 DLL 被游戏加载。

**失败后的缓存处理**（`launcher_io.dart:1199-1208`）：

```dart
} on ArchiveException {
  await zip.delete();
  throw const DevelopmentStorageException('游戏压缩包损坏，重试将重新下载。');
} on FormatException {
  await zip.delete();
  throw const DevelopmentStorageException('游戏压缩包格式无效，重试将重新下载。');
} on DevelopmentStorageException catch (e) {
  await zip.delete();
  throw DevelopmentStorageException('$e；重试将重新下载游戏包。');
}
```

- 解压 / 校验失败 → **删除 zip 缓存**，重试必然重新下载（文案已明说）。
- `downloadManaged` 内部摘要失败也会删 `.part` 并重试一次，最终抛「下载文件校验失败，未安装。」
- **磁盘 / 权限错误不删缓存**，由 `_operation` 包装成「阶段 + 系统错误码 + 路径」（`launcher_io.dart:836-842`）。

### 3.6 解压与安装

```dart
// lib/development/launcher_io.dart:1142-1178（节选）
Future<void> _installPackage(GamePackage package) async {
  final destination = Directory(p.join(storage.paths.games, package.version));
  if (await File(p.join(destination.path, '.mcdev-game.json')).exists()) {
    await refresh();
    notice = '该游戏版本已安装，可在启动区切换使用。';
    return;                                             // 幂等：已装直接返回
  }
  final patchFile = File(p.join(storage.paths.downloads, '${package.version}-patch.json'));
  await downloadManaged(api.client, signMcsDownload(package.patchUrl), patchFile,
      expectedMd5: package.patchMd5, control: _control, onProgress: _update);
  final patch = await patchFile.readAsString();
  final hashes = parseGamePatch(patch);
  if (await destination.exists()) {                     // 半残留目录：不自动清理
    throw const DevelopmentStorageException('目标游戏目录已有未完成的数据，请保留备份后移走该目录再重试。');
  }
  final zip = File(p.join(storage.paths.downloads, 'minecraft-${package.version}.zip'));
  await downloadManaged(api.client, signMcsDownload(package.zipUrl), zip,
      reuseCompleted: true, control: _control, onProgress: _update);
```

提交阶段（`:1176-1227`）：

```dart
final stage = await Directory(storage.paths.games).createTemp('.game-install-');
try {
  try {
    _update(const StorageMigrationProgress('解压游戏包'));
    final input = InputFileStream(zip.path);
    try {
      await extractGameZipSafe(ZipDecoder().decodeStream(input), stage.path,
          control: _control, onProgress: _update);
    } finally { await input.close(); }
    await verifyGameFiles(stage.path, hashes, control: _control, onProgress: _update);
  } on ArchiveException { ... }                        // 见 3.5
  final gameRoot = stage.path;
  await File(p.join(gameRoot, 'patch.json')).writeAsString(patch, flush: true);
  await _saveJson(File(p.join(gameRoot, '.mcdev-game.json')), {
    'version': package.version, 'patch_md5': package.patchMd5,
    'architecture': package.architecture.name,
    'channels': package.channels.map((c) => c.name).toList(),
    'client_type': package.clientType.name,
    'installed_at': DateTime.now().toUtc().toIso8601String(),
  });
  await Directory(gameRoot).rename(destination.path);   // 同卷 rename = 原子提交
  await refresh();
  notice = '游戏 ${package.version} 已安装。';
} finally {
  await deleteTreeIfExists(stage.path);                 // 失败回滚：删暂存区
}
```

关键设计：

| 要点 | 说明 | 证据 |
| --- | --- | --- |
| 暂存目录 | `games/.game-install-XXXX`，`refresh()` 跳过点开头目录，半成品不会被当成已安装 | `:1176-1178`、`:875` |
| 原子提交 | 暂存区与目标同在 `games/`，`Directory.rename` 是同卷改名 | `:1221` |
| 失败回滚 | `finally` 清暂存区，不产生半个 `games/<version>` | `:1224-1226` |
| 元数据原子写 | `_saveJson` = 临时文件 + rename | `:854-863` |
| 解压库 | `package:archive`，`ZipDecoder().decodeStream(InputFileStream)` 逐条目写 `OutputFileStream` | `game_archive_io.dart:67-72` |
| 两遍遍历 | 预检先遍历一遍所有条目再写入，无法一遍流式完成 | `game_archive_io.dart:43-48`、`:53-86` |
| 外层构建目录裁剪 | 只认路径深度 ≤2 且 basename 为 `Minecraft.Windows.exe` 的**唯一**目录作 `sourceRoot`，否则报「游戏包中没有唯一的游戏目录」 | `game_archive_io.dart:91-115` |

**解压安全预检**（`safeArchivePath`，`game_archive_io.dart:10-32`）拒绝：绝对路径、盘符、`..`、NUL、Windows 非法字符、结尾点/空格、`CON/PRN/AUX/NUL/COM1-9/LPT1-9` 设备名。此外再拒绝符号链接条目与大小写重复条目（`:43-48`）——后者是为 macOS 大小写不敏感文件系统准备的。

阶段文案链（可直接照抄作为进度状态机）：
`查询可下载的游戏版本` → `下载中` → `校验下载文件` → `解压游戏包` → `校验游戏文件`

### 3.7 importGame 与 installPackage 的差异

```dart
// lib/development/launcher_io.dart:1230-1270（节选）
Future<void> importGame(String directory) => _operation(() async {
  final source = await Directory(directory).resolveSymbolicLinks();
  final patchFile = File(p.join(source, 'patch.json'));
  if (!await File(p.join(source, 'Minecraft.Windows.exe')).exists() || !await patchFile.exists()) {
    throw const DevelopmentStorageException('请选择包含 Minecraft.Windows.exe 和 patch.json 的完整游戏目录。');
  }
  final version = p.basename(source);
  if (!RegExp(r'^\d+(\.\d+){1,5}$').hasMatch(version)) {
    throw const DevelopmentStorageException('游戏文件夹名称必须是完整版本号。');
  }
  final target = Directory(p.join(storage.paths.games, version));
  if (await target.exists()) {
    throw const DevelopmentStorageException('此版本已有本机安装，未覆盖。');
  }
  final stage = await Directory(storage.paths.games).createTemp('.game-import-');
  try {
    _update(const StorageMigrationProgress('复制已有游戏'));
    await rejectTreeLinks(source);
    await copyDevelopmentTree(source, stage.path);
    await verifyGameFiles(stage.path, parseGamePatch(await patchFile.readAsString()),
        control: _control, onProgress: _update);
    await _saveJson(File(p.join(stage.path, '.mcdev-game.json')),
        {'version': version, 'imported': true});
    await renameDirectoryNative(stage.path, target.path);
    ...
  } finally { await deleteTreeIfExists(stage.path); }
});
```

| 维度 | installPackage | importGame |
| --- | --- | --- |
| 数据来源 / 登录 | 官方清单 + CDN，需登录换令牌 | 本地目录，**不需登录** |
| 版本号来源 | 清单键 | **目录名**，须匹配纯版本号正则 |
| 前置文件 | patch.json 由下载得到 | 要求 `Minecraft.Windows.exe` + `patch.json` 同源存在 |
| 拷贝方式 | zip 解压 | `copyDevelopmentTree`（Win 用 robocopy / mac 用 ditto） |
| 目标已存在 | 已装→提示返回；半残留→报错 | 存在即报错「未覆盖」 |
| 校验 | 共用 `verifyGameFiles` + `parseGamePatch` | 同上 |
| 元数据 | 6 字段完整 | 仅 `version` + `imported: true` |
| 提交方式 | `Directory.rename` | `renameDirectoryNative`（`\\?\` 扩展路径） |
| 暂存名 | `.game-install-` | `.game-import-` |

共用骨架：**暂存区 → 校验 → 写元数据 → rename 提交 → `refresh()`**，且都不覆盖已有版本。

坑点：importGame 的元数据缺 `architecture/channels/client_type`，`refresh()` 回退成 `unknown` / 空渠道 / `openGL`（`launcher_io.dart:885-901`），UI 会显示「其他版本」。

### 3.8 存储布局与并发锁

五个固定子目录（`development_storage.dart:14-24`）：`runtimes`、`games`、`prefixes`、`downloads`、`logs`。

| 平台 | 默认 `root` | 证据 |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\mcdev_income\development` | `storage_backend_io.dart:43-44` |
| macOS | `~/Library/Application Support/mcdev_income/development` | `storage_backend_io.dart:45-51` |

可用偏好 `development_data_root_v1` 覆盖。`games/` 放安装目标与暂存区；`downloads/` 放 `<version>-patch.json`、`minecraft-<version>.zip`、`.part`。

并发控制（`launcher_io.dart:811-852`）：

```dart
Future<void> _operation(Future<void> Function() action, {bool sharedLock = true}) async {
  if (busy || running) {
    throw const DevelopmentStorageException('请等待当前任务完成或退出测试游戏。');
  }
  busy = true; error = null; notice = null;
  _control = DownloadControl();
  try {
    Future<void> work() async { await _requireStorage(); await action(); };
    if (sharedLock) { await withFileLock(_lock, work); }  // 跨进程排他文件锁
    else { await work(); }                                // 启动游戏时改用会话租约
  } on DownloadCancelled {
    notice = '下载已暂停，重试时会继续。';
  } finally { busy = false; progress = null; _control = null; _notify(); }
}
```

- 进程内：`busy` / `running` 双重门禁，拒绝并发安装与「运行中安装」。
- 进程间：`_lock = storage.lockPath`（`:644`）→ `mcdevHome()/development-storage.lock`。
- 跑游戏时 `sharedLock: false` 并改用 `prefixes/.session-*.lock` 会话租约（`storage_backend_io.dart:98-120`），避免启动准备长期占锁。

### 3.9 Windows 与 macOS 差异

| 维度 | Windows | macOS |
| --- | --- | --- |
| 运行环境 | 原生，`install()` 空实现、`ready()` 恒 true | Wine，需下约 185 MB 并打补丁 |
| 安装额外依赖 | 无 | 必须先有已修补 Wine，否则抛「请先安装 Wine」 |
| 游戏文件隔离 | `WindowsSessionDrive` subst 盘符，让游戏看到 `X:\users\Developer\AppData\Roaming` | APFS `cp -cR` 克隆到 `prefixes/.../mcdev-games/<version>` |
| 路径长度 | 遍历/改名/删除走 `\\?\` 扩展路径 | 无 |
| 复制实现 | `robocopy /E /COPY:DAT /MT:8` | `/usr/bin/ditto` |

**结论：Wine 与 `windows_session_drive` 不参与「下载 → 校验 → 解压 → 落盘」本身**，只影响安装完成后的运行准备。安装阶段的平台差异仅限复制、改名、长路径与提交方式。

---

## 四、两条链路的交汇点

这是理解整个系统的关键一张图：

```
用户输入邮箱 + 密码
   └─ LoginService.loginWithEmail()
        ├─ 国内：URS(SM4/RSA/VDF/447) → cookies{S_INFO, P_INFO, ...}
        └─ 海外：/users/oversea/login_check → token
        └─ 全部塞进 SecretStore["login_session_v1"]（OS 凭据库，7 天本地过期）

任意业务需要鉴权
   └─ LoginCookieHelper.buildCookieHeader() → "k=v; k=v"
        ├─ 开发者平台接口：直接作 Cookie 头（+ 海外补 ACCOUNT-TOKEN）
        └─ 开发页 / 下载：
             └─ POST /users/refresh_mcs_user_token（Cookie）
                  → McsSession{user_id, token, expired_at}   ← 只存内存
                       └─ MCS 请求头 user-id / user-token
                            └─ POST get-for-mcstudio → 完整版本清单
                                 └─ CDN 下载 patch.json + zip（12 小时签名 URL）
                                      └─ 逐文件 MD5 校验 → 原子落盘 games/<version>
```

**两级令牌，职责分离**（`docs/development.md:162-166` 与源码一致）：
- **网站 Cookie** 只发给开发者平台（`mcdev.webapp.163.com`、`mc-launcher.webapp.163.com`）。
- **游戏令牌**（MCS `user-token`）只发给游戏服务（`*.nie.netease.com`），且**只驻留内存**，进程退出即失效。

---

## 五、坑点汇总

### 登录侧

1. **CLI 日志必须静默**：`cli.dart:155-156` 注释「Login internals can include account identifiers; never forward their logs」，并置 `CoreRuntime.log = (_) {}`；只有 GUI 把日志接到 `app_logger.info`。新增登录日志必须遵守这条分界。
2. **CLI 无法处理 447**：`cli.dart:362` 不传 `onCaptcha`，遇 447 必然失败。设计上要求先在 GUI 完成验证，再用共用会话跑 CLI。
3. **回退只看中文文案**：`_shouldTryNextLoginChannel` 依赖硬编码中文串，改文案会静默破坏双通道回退。
4. **首个错误被保留**：双通道都失败时用户只看到第一通道的报错。
5. **被动过期无续期**：7 天写死、不刷新，只能靠平台 401 触发擦除或手动重登。
6. **风控参数缺失即硬失败**：`capId` 空、`args` 不完整、`hashFunc` 非 `VDF_FUNCTION` 全部直接抛错，不做降级。
7. **平台差异**：验证码窗口在 Web 与 Linux 不可用；Linux 无密钥环时建议走 `MCDEV_COOKIE`。
8. **Cookie 数量被当登录判据**：`loggedIn = cookies.length > 0`「cookie 存在但已失效」仍显示已登录，需 401 或刷新信息才发现。

### 下载侧

1. **登录是硬前置**：未登录时 `authenticateDeveloper('')` 直接抛错，UI 按钮同步禁用。
2. **版本可能「安装时消失」**：`installVersion` 重查清单，缺失即报错并**明确不回退到稳定版**；稳定指针也不等于最新数值版本。
3. **zip 缓存无整包摘要**：非空即复用，坏包靠下游解压 / 逐文件 MD5 发现并删缓存重下。
4. **无磁盘空间预检查**：全仓库无 free space 探测，只在文档建议预留 15 GB；实际失败为 `FileSystemException` 被翻译成「阶段 + 系统错误 + 路径」。
5. **无网络代理配置**：游戏包直连官方 CDN；代码里的 `gh-proxy.com` / `ghfast.top` 只服务 Wine 与渲染龙组件，与游戏包无关。
6. **续传不跨进程协调**：`.part` 文件名固定，多客户端会抢同一文件，实际靠共享文件锁串行化。
7. **半残留目录需人工处理**：目标存在但无 `.mcdev-game.json` 时拒绝安装，要求用户自行移走，不自动清理。
8. **暂存区可能泄漏**：`finally` 必删，但进程强杀会留下 `.game-install-*`；因点开头被跳过，不会误判，只占磁盘。
9. **UI 与文案耦合**：「暂停下载」按钮靠 `progress.message == '下载中'` 判定，改文案即丢按钮。
10. **安装不改当前选择**：安装后只 `refresh()`，不切换 `selectedVersion`，易误导用户以为已切换。
11. **CLI 无下载 / 安装命令**：该能力仅存在于 GUI。

---

## 六、对 MCDevStudio 的可借鉴结论

MCDevStudio 当前 P0 待办正是「登录（URS + 447 风控）」与「下载游戏（依赖登录）」。按本分析，可拆成以下几件明确的事：

### 登录

| 事项 | 可直接复用的结论 |
| --- | --- |
| URS 协议栈 | 路径前缀 `/dl/zj/mail/`，六个端点 `ini`/`vfscp`/`powGetP`/`gt`/`l`/`go`；参数 `pd=x19_developer`、`pkid=kBSLIYY` |
| 请求信封 | SM4/ECB + PKCS#7 → 小写 hex → `{"encParams": ...}`；自补 `channel`/`topURL`/`rtid` |
| 密码加密 | RSA-1024 PKCS#1 v1.5，117 字节上限，base64 |
| 反爬 | VDF 重复平方模 + 定序签名 + MurmurHash3；无法绕过，只能照实现 |
| 447 风控 | **本机回环 HTTP + 内嵌 WebView** 是正解：页面只含 `captchaId`，`validate` 回传本机，凭证永不进浏览器 |
| 凭据存储 | 用 OS 凭据库（本项目可直接用 Windows Credential Manager / DPAPI），**绝不落明文 JSON** |

> 本项目是 Rust + Electron：447 的 WebView 桥接可复用同一思路——Rust 侧起回环 HTTP 服务，Electron 用 `BrowserWindow` 加载本地页面，`validate` 经 IPC 回传。

### 下载游戏

| 事项 | 可直接复用的结论 |
| --- | --- |
| 服务发现 | `https://x19.update.netease.com/serverlist/experience.0.4.json` → `WebServerUrl`（须校验 `https` + `.nie.netease.com`） |
| 清单接口 | `POST /interconn/web/pack-setting/get-for-mcstudio`，`setting_name=sdkclient_full_patchlist`，响应是**二次编码的 JSON 字符串** |
| 令牌交换 | `POST /users/refresh_mcs_user_token`（带 Cookie），取 `user_id`/`token`/`expired_at`，提前 60 s 续期 |
| 游戏服务鉴权 | 头 `user-id` + `user-token`，**不发 Cookie** |
| 下载签名 | `key1 = md5(key+path+expires)`、`key2=expires(hex)`，12 小时有效；只对 `g79.gdl.netease.com` / `x19.gdl.netease.com` 两个 host 生效 |
| 校验思路 | **patch.json 即白名单**：清单内文件逐个 MD5 + 清单外文件全删 |
| 安装思路 | 同卷暂存目录 → 校验 → 写元数据 → `rename` 原子提交 → `finally` 回滚 |
| 续传 | `.part` 文件 + `Range` 头 + `Accept-Encoding: identity` + 校验 `content-range` 起点 |
| 安全预检 | 解压前拒绝绝对路径 / `..` / 符号链接 / 大小写重复 / Windows 设备名 |

### 明确不该抄的

| 做法 | 原因 |
| --- | --- |
| zip 缓存「非空即复用」 | 无整包摘要，坏包要靠下游逐文件校验才发现，浪费一次完整解压 |
| 登录回退靠中文文案匹配 | 脆性极高，应改用错误码（`ret`/`dt`）判定 |
| 7 天本地过期且无续期 | 实际可用期与平台真实有效期脱钩，只能靠 401 纠正 |
| 「拼 UI 文案判定状态」 | 暂停按钮靠 `progress.message == '下载中'`，改文案即丢功能 |
| 明文密码进 JSON（海外通道） | 仅靠 HTTPS 保护，无额外加密 |

---

## 七、证据边界

### 7.1 分析方法与基本限制

1. **纯静态分析**：未运行该程序、未实机登录、未真实下载。所有「服务端会如何校验」「CDN 是否支持 Range」的判断属**基于客户端代码的推断**。
2. **独立交叉核验**：关键判据已由分析者之外独立 grep / 读源码复核，包括 `powGetR` 不存在、URS 六个端点、无磁盘空间预检、CLI 无安装命令、`refresh()` 跳过点目录、暂停按钮与文案耦合、无游戏时主按钮入口。
3. **快照时效**：基于浅克隆的 `main` 分支快照。上游若已改动，行号与实现可能偏移。

### 7.2 明确属于「推断」而非源码直读的结论

以下结论不应被当作已验证事实使用，引用前需自行复核：

| # | 结论 | 性质与限度 |
| --- | --- | --- |
| 1 | `package:archive` 的 `decodeStream` 是否真正惰性流式 | 本机无 pub cache 源码，只能从「逐条目 `OutputFileStream` 写入 + 预检遍历两遍」反推，**未断言其内存模型** |
| 2 | 「无磁盘空间预检查」 | 由全仓 grep `diskSpace`/`freeSpace`/`availableSpace` 无命中得出，属**搜索完备性推断**，不等于运行时绝不会报空间错误 |
| 3 | 「无网络代理配置」 | 同理，只证明代码内无代理开关；`gh-proxy.com`/`ghfast.top` 仅服务 Wine 与渲染龙，**不证明环境变量代理一定不生效** |
| 4 | 「续传不跨进程协调」 | 由固定 `.part` 文件名 + 共享文件锁推出的**并发风险**，无实际双进程实测 |
| 5 | 仓库自带实测数字 | 249 个版本、15 GB 建议、稳定指针 `3.8.0.313229` 均转引 `docs/development.md` 作者实测，**未联网复核** |
| 6 | 「暂存区强杀后残留」 | 异常路径推理，未构造现场 |
| 7 | importGame 元数据缺失导致 UI 显示「其他版本」 | 由代码链路推断（`launcher_io.dart:885-901` + `version_dialog.dart:79-96`），未运行 GUI 验证 |

### 7.3 属于源码直读、可直接采信的结论

接口路径与字段、MD5 逐文件校验、清单即白名单裁剪、暂存 + `rename` 原子提交、`finally` 回滚、失败删缓存的文案、锁与路径布局、Windows/macOS 差异、SM4/RSA/VDF 实现与常量表、447 回环服务防护清单、凭据存储分块与 DPAPI 兜底。

### 7.4 分析产物

- 原始笔记：`.temp/notes/login.md`、`.temp/notes/download.md`
- 仓库副本：`.temp/mcdev_income`（已分析完毕并删除，需要时可重新 `git clone --depth 1` 取回）
- `.temp/` 已加入 `.gitignore`，不会进入版本库。
