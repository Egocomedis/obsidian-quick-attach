# Quick Attach for Obsidian Mobile

A proper file browser for attachments in Obsidian on Android, instead of the system file picker
(whose "Recent" often misses fresh files and loses sorting).

Obsidian on Android already has "All files access", so the plugin reads phone storage directly
(Capacitor Filesystem) and copies the chosen files into the vault.

- **Recent**: fresh files from the whole phone in one list, newest first: Download, DCIM, Pictures, Movies,
  Documents, Music, Recordings, including subfolders. The list is cached and pre-scanned in the background,
  so it opens instantly.
- **Folders**: pinned folders (pin any folder with one tap) plus browsing the whole storage.
- Sort by date, name or size (remembered); search by name; filters for photo, video, documents and audio.
- Image thumbnails, large text.
- Multi-select: all chosen files are copied into the vault's attachment folder and the links are inserted at the cursor.
- **Takes over the built-in paperclip** (the "Attach file" command, including the one in the mobile toolbar above
  the keyboard). The old system picker is still one tap away ("Системный…" button). This can be turned off in the settings.

Settings: folders scanned for "Recent", pinned folders, how many days count as recent, list size, scan depth, thumbnails.

The UI is in Russian. Android only, on desktop it just shows a notice.

## Install

Copy `main.js`, `manifest.json`, `styles.css` into `<vault>/.obsidian/plugins/quick-attach/`,
then enable *Quick Attach* in *Settings → Community plugins*. Restart Obsidian once so the paperclip is taken over.

Via adb:

```bash
P="/sdcard/Documents/MyVault/.obsidian/plugins/quick-attach"
adb shell mkdir -p "\"$P\"" && for f in main.js manifest.json styles.css; do adb push $f "$P/$f"; done
```

## License

MIT, see [LICENSE](LICENSE).

*Written with [Claude Code](https://claude.com/claude-code).*
