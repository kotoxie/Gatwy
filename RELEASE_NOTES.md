## 🚀 What's New in 1.3.0

### ✨ Features
- 🔊 **Remote desktop sound** in RDP sessions, with a Sound switch in the session panel and a per-connection Audio switch in the editor.
- 🎞 **H.264 video for RDP** where the host supports it, plus **quality presets** (Default, Low bandwidth, Best quality or custom visual effects) per connection.
- 👆 **Touch control for RDP** on phones and tablets: Touchscreen (tap where you click, long-press or two-finger tap for right-click) or Touchpad (move the cursor like a trackpad) (#10).
- 🖥 **Virtual monitors**: split an RDP window into up to four monitors so Windows can snap apps side by side.
- 💾 **Browser drive**: a drive stored in the browser appears in the remote File Explorer, per connection, with an admin kill switch.
- ⌨️ **Keyboard layout per connection** for RDP.
- 🔑 **Credential prompt**: RDP connections without a saved password ask for one when you connect.
- 🔍 **Command search** across recorded SSH and Telnet sessions, jumping straight to that moment in the recording.
- 🛡 **SIEM forwarding**: send every audit event as RFC 5424 syslog over UDP, TCP or TLS (Settings › Audit › SIEM Forwarding).
- ⬆️ **Large SFTP uploads** stream straight to the host; the 100 MB limit is gone for SFTP (#111), thanks to @carlozanocco.
- 📁 Folder sizes are calculated on demand in the file browser's Info dialog.
- 🆕 A **What's New** dialog shows each user the highlights once after an upgrade (admins can turn it off under Settings › Global › Version).

### 🔒 Security
- The RDP WebSocket ticket is now sent as a WebSocket subprotocol instead of in the URL, so it no longer appears in proxy access logs.

### 🐛 Fixes
- Email-shaped Windows usernames (`user@domain`) now work over NLA (#108), thanks to @Nu11Point3r.
- Request bodies outside SFTP uploads keep a 5 minute deadline.

### 🔧 Other
- Upgraded IronRDP to 0.9.0.
- The RDP section of the connection editor is now grouped into collapsible Display, Performance, Devices and Security sections.
- Dependency upgrades, including helmet 9.

### ⚠️ Upgrade notes
- Reverse proxies must pass the `Sec-WebSocket-Protocol` header through to Gatwy (nginx and most proxies do by default).

### 🙌 Contributors
@kotoxie, @carlozanocco, @Nu11Point3r
