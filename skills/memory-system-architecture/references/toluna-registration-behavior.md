# Toluna 注册页面行为分析

> 诊断日期：2026-08-31
> 问题：访问 https://www.toluna.com/register 时自动跳转到 /zh/home

## 根因

**语言 Cookie 导致重定向链**：

```
访问 /register (无 GUEST_LANGUAGE_ID cookie)
  → 服务端返回 Set-Cookie: GUEST_LANGUAGE_ID=en_US
  → 页面 JS 检测到已登录状态 → window.location = origin + "/home"
  → 用户被重定向到 /zh/home（主页）而非注册页
```

**中文环境下的额外问题**：
- `Accept-Language: zh-CN` 会被识别为繁体中文用户
- 服务端设置 `GUEST_LANGUAGE_ID=zh_HK`
- 访问 `/register` 时自动重定向到 `/zh/register`
- 页面 JS 逻辑相同，已登录状态下仍会跳转到 `/home`

## 解决方案

### 方案1：指定英文语言 Cookie（推荐）
```bash
curl -s 'https://www.toluna.com/register' \
  -H 'User-Agent: Mozilla/5.0 ...' \
  -b 'GUEST_LANGUAGE_ID=en_US'
# 返回: <title>Register - Influence Your World | Toluna</title>
```

### 方案2：使用无痕/隐私模式
浏览器无痕模式没有已保存的 Cookie，不会触发登录态检测。

### 方案3：清除 Toluna 相关 Cookie
在浏览器设置中删除 `toluna.com` 域下的所有 Cookie，特别是：
- `JSESSIONID`
- `GUEST_LANGUAGE_ID`
- `COOKIE_SUPPORT`

## 技术细节

### Cookie 字段说明
| Cookie | 作用 |
|--------|------|
| `JSESSIONID` | 会话 ID（登录态核心） |
| `GUEST_LANGUAGE_ID` | 语言偏好（en_US/zh_HK/de_DE 等） |
| `COOKIE_SUPPORT` | 是否支持 Cookie |
| `AWSALB` / `AWSALBCORS` | AWS ALB 会话保持 |

### 语言重定向规则
```
无语言 Cookie → 默认 en_US
zh-HK/zh-TW → zh_HK (繁体)
zh-CN → 可能映射到 zh_HK
de-DE → de_DE
```

### 注册页 JavaScript 跳转逻辑
```javascript
// 检测到已登录时跳转到主页
window.location = window.location.origin + "/home";
```

跳转条件（满足任一）：
1. 存在有效的 `JSESSIONID`
2. 页面检测到用户已认证

## 自动化测试建议

对于 Puppeteer/Playwright/Camoufox 测试：

```javascript
// 方案 A: 创建新浏览器上下文，不继承 Cookie
const context = await browser.createBrowserContext();
const page = await context.newPage();

// 方案 B: 启动时清除所有 Cookie
const browser = await puppeteer.launch({
  args: ['--disk-cache-size=0', '--disable-session-storage']
});

// 方案 C: 手动设置语言 Cookie
await page.setCookie({
  name: 'GUEST_LANGUAGE_ID',
  value: 'en_US',
  domain: '.toluna.com',
  path: '/'
});
```

## 相关发现

- 注册表单包含 hCaptcha 验证（challenge 模式，非 normal）
- 注册接口：`POST https://www.toluna.com/register?p_p_id=RegistrationForm_INSTANCE_xxx&_RegistrationForm_INSTANCE_xxx_javax.portlet.action=saveRegistration`
- 页面使用 Liferay Portal 框架
