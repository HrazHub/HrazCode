# HrazCode download site

A static landing page for HrazCode 4.1.0, the Christmas Edition, maxed out (a pine garland of lights and baubles, a bigger tree scene with Santa and reindeer, snow caps, candy ribbons, a wreath, a gift bow, a Santa hat and falling snow across the Control Deck — decoration only, with limit handling and automatic continue untouched — on top of the 4.0 local-only Insights dashboard, keyboard command palette, settings backup & restore and OpenCode Desktop 2.6+ support). No build step, no CDN, no external fonts.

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

The current copy is **4.1.0** (18,741,602 bytes, 17.9 MB), SHA-256:

```
48299cd826ed9b4cf2c751780b44c4142acab43e35810c5229f560213d9a104f
```

## Files

- `index.html` — the landing page.
- `changelog.html` — the full release notes.
- `styles.css` — palette and type borrowed from the app's Control Deck: deep navy glass, electric cyan and violet signals, amber kept for the HrazCode mark, Bahnschrift + Segoe UI Variable + Cascadia Mono (system fonts only).
- `script.js` - menu, screenshot lightbox, checksum copy, footer year, and the live maintenance notice.
- `assets/hrazcode-app.png` — HrazCode 4.1.0 Advanced view (dark theme, Christmas Edition decorations: pine garland of lights and baubles, Santa hat, bigger tree scene with Santa and reindeer, snowman, gift bow, wreath, snow caps, candy ribbons and Merry Christmas chip), rendered from the real app UI with sample data.
- `assets/hrazcode-insights.png` — HrazCode 4.1.0 Insights dashboard (dark theme, 14-day range) below the pine garland, snow caps and falling snow, rendered from the real app UI with sample data.
- `assets/hrazcode-logs.png`, `assets/hrazcode-light.png` — Logs and Insights panels in the dark and ice-paper light themes, rendered from the 4.1.0 UI with the Christmas pine garland, snow caps, wreaths, ribbon trims and falling snow.
- `assets/settings-panel.png` — HrazCode 4.1.0 app settings rows (startup, notifications, automatic updates, update notifications, Updates, Limit handling, OpenCode extras, Voice typing, Language, Theme and Backup & restore), cropped at 2× from the 4.1.0 UI.
- `assets/hrazcode-icon*.png` — HrazCode app icon.
- `downloads/HrazCode-Setup.exe` — the Windows installer.
- `CHANGELOG.md`, `SECURITY.md` — raw documentation links from the footer (byte-identical to the repo root copies).

## Notes

- **Maintenance notice:** `script.js` reads `notices.json` from [HrazHub/HrazCode](https://github.com/HrazHub/HrazCode) (the same file the app reads) on load and every 5 minutes. While `maintenance.mode` is not `off`, the page shows the amber maintenance bar under the header and a note in the download card, using the English or Spanish text from the file to match the browser language. When maintenance is turned off (`node tools\publish_notices.mjs off`), both disappear on the next check; downloads stay available. If GitHub can't be reached, the page stays as it is.
- The footer credit is exactly `based on the original : Harraz`.
- The site says the build is not code-signed, because it isn't yet.
- No ads, ranking, update gate or private HrazCode server is referenced as active.
- Screenshots are rendered from the real 4.1.0 app UI (`src/ui/index.html`) with sample data via `tools/preview_ui.py`; no mock-ups or edited pixels.
- `CHANGELOG.md` and `SECURITY.md` must stay byte-identical to the copies in the repo root.
