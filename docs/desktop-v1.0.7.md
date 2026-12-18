# Pi Agent 1.0.7 · Windows x64

- 更新更稳。安装前先确认 Pi Agent 和它的后台进程都已退出：应用内更新会自动等待几秒；仍在运行时提示退出后重试，选择取消则不改动任何文件，当前版本可继续使用。修复了更新中途被打断后，每次启动都报「could not start its background service」的问题。
- 启动时检查安装是否完整。若上次安装或更新被打断，会直接提示从 [Releases](https://github.com/Denis-Tang/pi-agent-desktop/releases/latest) 重新下载安装包并覆盖安装。设置、项目和会话不受影响。
