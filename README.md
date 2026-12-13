# PrintStudio

Jednostránková webová aplikace (PWA) pro jednotnou úpravu produktových fotek 3D výtisků.
Běží celá v prohlížeči – fotky se nikam neodesílají. Určeno hlavně pro iPhone (Safari).

**Aplikace:** https://pavelvales-coder.github.io/printstudio/
Na iPhonu otevřít v Safari → Sdílet → Přidat na plochu.

## Co dělá
Ořez 1:1 → vyvážení bílé a expozice podle pozadí → tónová křivka → odžloutnutí → sytost 0,95
→ zřetelnost a ostrost → JPEG 2048×2048, kvalita 92, bez podvzorkování barev (4:4:4).
Název souboru `RRRR-MM-DD_model_material_uhel.jpg`, hromadně ZIP.

## Soubory
| Soubor | Účel |
|---|---|
| `index.html`, `style.css`, `app.js` | rozhraní |
| `worker.js` | výpočet ve Web Workeru + kódování JPEG |
| `pipeline.js` | recept úpravy (lze testovat i v Node) |
| `sw.js`, `manifest.webmanifest`, `icons/` | PWA, offline režim |
| `vendor/` | JSZip, exifr, jpeg-js (encoder) |
| `mask-worker.js` | maska popředí ISNet (onnxruntime-web, WASM, 1 vlákno) |
| `models/` | ISNet isnet-general-use (rembg), váhy kvantované na uint8 per-channel (47 MB, shoda masky s originálem 99,97 %) |
| `vendor/ort/` | onnxruntime-web (MIT) |
| `fonts/` | Inter |

Žádný build – statické soubory. Po změně souborů zvýšit `VERSION` v `sw.js`.

## Stav
- [x] Fáze 1 – recept, náhled před/po, ořez, export JPEG/ZIP
- [x] Fáze 2 – šedé pozadí (maska ISNet přes onnxruntime-web)
- [ ] Fáze 3 – ladění na iPhonu
