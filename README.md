# MeloX Jellyfin

Jellyfin 的 MeloX V1 插件。通过插件详情授权私网 IPv4 地址，在账号页保存用户名并登录。支持曲目、专辑、歌手和歌单搜索、收藏管理及音频播放。`X-Emby-Token` 由宿主为用户授权的服务器注入。

使用 `npm test` 运行模拟 API 测试。使用 `npm run build` 生成 `dist/melox-jellyfin-0.1.3.0.melox-plugin`。需要包含 `lanTokenHeader` 支持的 MeloX Android。

目前已实现私网直连。私网反代可在登录前设置路径，例如 `/jellyfin`。已有直连配置无需修改。公网部署与历史内置数据关联仍待迁移。歌单排序首版支持前 210 个成员。旧版音源保留到真实服务器的功能验收完成。

插件源码使用 GPL-3.0-only。打包脚本沿用 [melox-unm-resolver](https://github.com/MeloX-Third/melox-unm-resolver)，适用 `BUILD-SCRIPT-LICENSE`。
