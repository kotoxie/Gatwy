## 🚀 What's New in 1.2.4

### ✨ Features
- 📊 **Server stats footer for SSH sessions** with a live CPU graph, shown immediately on connect, with icons and dividers.
- ⌨️ **Unicode keyboard toggle** in the RDP session panel.

### 🐛 Fixes
- RDP connections now use the Domain configured on a linked password credential; usernames already qualified as `DOMAIN\user` continue to take precedence.
- SSH stats polling is now robust to shell output and transient failures.
- The SSH stats footer now renders outside the tunnels bar.

### 🔧 Other
- Dependency upgrades.

### 🙌 Contributors
@kotoxie