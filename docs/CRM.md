# FELAG CRM 连接器

在 FELAG 同步插件后，进入「连接器」找到 CRM，点击登录。在默认浏览器中用本人 CRM 账号授权，返回客户端后启用并新建会话。账号、站点切换后需要对应身份的授权。13 个工具沿用 CRM 账号原有权限。

## 运行条件

- 全平台使用同一套浏览器授权、回调、续期和工具调用流程。插件从 FELAG 获取登录站点和用户信息，回调只监听本机回环地址。
- Windows 沿用原有 DPAPI 加密文件。macOS 通过系统钥匙串保存授权。其他桌面环境需要 `xdg-open` 和 Secret Service 的 `secret-tool`。凭据服务不可用时检查系统钥匙串是否已解锁，不回退到明文文件。
- 旧版提示「请从 Windows 版 FELAG 启动 CRM」时，确认当前账号已同步 `bestfunc-crm` 0.2.2 或更新版本。连接器随插件独立更新。

## 验证

在仓库根目录执行 `node --test tests/crm.test.mjs` 和 `python -m pytest -q plugins/felag-console-plugin/tests/test_crm_catalog.py`。平台实机验收时，使用本人账号授权并在新会话中执行只读查询，再切换账号检查授权隔离。
