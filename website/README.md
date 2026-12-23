# HrazCode download site

A static landing page for HrazCode 3.2.0 (signed automatic updates from GitHub + automatic maintenance screen). No build step, no CDN, no external fonts.

## Preview

Open `index.html` directly, or double-click `start-website.bat` and visit:

```
http://127.0.0.1:8765/
```

Or run it manually:

```powershell
python -m http.server 8765 --bind 127.0.0.1 --directory .
```

## Download file

`downloads/HrazCode-Setup.exe` is a copy of `..\dist-setup\HrazCode-Setup.exe`. The same installer is uploaded to the GitHub Release as a release asset, so `https://github.com/HrazHub/HrazCode/releases/latest/download/HrazCode-Setup.exe` always serves the newest published setup.

When the app is rebuilt:

1. Copy the new installer into `website\downloads\HrazCode-Setup.exe` (or run `tools\publish_release.mjs` and copy the uploaded setup back).
2. Update the size and SHA-256 shown in `index.html` (`#releaseSize`, `#downloadSize`, `#checksum` and the `data-copy` value).
3. Re-run the page once to confirm the download link and checksum match.

The current copy is **3.2.0** (18,673,905 bytes, 17.8 MB), SHA-256:

```
d7cea202eecea4e5b7486695b6e6b671ea520c2ee1fe086f4fe4ca5692b29802
```

## Files

- `index.html` — the landing page.
- `changelog.html` — the full release notes.
- `styles.css` — palette and type borrowed from the app's Control Deck: deep navy glass, electric cyan and violet signals, amber kept for the HrazCode mark, Bahnschrift + Segoe UI Variable + Cascadia Mono (system fonts only).
- `script.js` - menu, screenshot lightbox, checksum copy, footer year, and the live maintenance notice.
- `assets/hrazcode-app.png` — HrazCode 3.2.0 Advanced view (dark theme), rendered from the real app UI with sample data.
- `assets/hrazcode-logs.png`, `assets/hrazcode-light.png` — Logs and Connection type panels in the dark and ice-paper light themes, rendered from the 3.2.0 UI.
- `assets/settings-panel.png` — HrazCode 3.2.0 app settings rows (startup, notifications, automatic updates, update notifications, Updates), cropped at 2× from the 3.2.0 UI.
- `assets/hrazcode-icon*.png` — HrazCode app icon.
- `downloads/HrazCode-Setup.exe` — the Windows installer.
- `CHANGELOG.md`, `SECURITY.md` — raw documentation links from the footer (byte-identical to the repo root copies).

## Notes

- **Maintenance notice:** `script.js` reads `notices.json` from [HrazHub/HrazCode](https://github.com/HrazHub/HrazCode) (the same file the app reads) on load and every 5 minutes. While `maintenance.mode` is not `off`, the page shows the amber maintenance bar under the header and a note in the download card, using the English or Spanish text from the file to match the browser language. When maintenance is turned off (`node tools\publish_notices.mjs off`), both disappear on the next check; downloads stay available. If GitHub can't be reached, the page stays as it is.
- The footer credit is exactly `based on the original : Harraz`.
- The site says the build is not code-signed, because it isn't yet.
- No ads, ranking, update gate or private HrazCode server is referenced as active.
- Screenshots are rendered from the real 3.2.0 app UI (`src/ui/index.html`) with sample data via `tools/preview_ui.py`; no mock-ups or edited pixels.
- `CHANGELOG.md` and `SECURITY.md` must stay byte-identical to the copies in the repo root.
