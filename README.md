# Traitement d'images par lot (100 % HTML / JS local)

Outil web autonome pour traiter des images par lot **directement dans le navigateur**, sans serveur, sans bibliothèque externe et **sans connexion Internet**.

## Fonctionnalités

- **100 % local et hors-ligne** : zéro dépendance, zéro CDN, aucune police web, politique CSP (`connect-src 'none'`) interdisant toute requête réseau. Les images ne quittent jamais votre ordinateur.
- **Multi-cœur** : répartit les images sur un pool de Web Workers (par défaut, un par cœur CPU) via `OffscreenCanvas`.
- **Conversion & compression** : JPEG, PNG, WebP (ou identique à l'original), réglage de qualité, **poids maximum cible en Ko** (recherche dichotomique automatique), couleur de fond configurable pour la transparence vers JPEG.
- **Redimensionnement de qualité** : largeur fixe, hauteur fixe, cadre max (`L × H`), pourcentage, option « Ne jamais agrandir », réduction par paliers ÷2.
- **Agrandissement IA ×2 (optionnel, WebSR)** : super-résolution 100 % locale dans le navigateur (`websr/cnn-m`, licence MIT), avec accélération **WebGPU** automatique (via serveur local `localhost` / HTTPS) et repli transparent sur **WebGL2** en double-clic (`file://`), en préservant la transparence PNG/WebP et les métadonnées.
- **Anonymisation (activée par défaut, désactivable)** : par défaut, toutes les métadonnées (EXIF, GPS, modèle d'appareil, dates, XMP, IPTC, miniatures) sont supprimées lors du ré-encodage tout en respectant l'orientation EXIF d'origine. Si vous décochez l'option, les métadonnées d'origine (GPS, appareil, XMP, IPTC, ICC…) sont conservées dans l'image finale (JPEG, PNG et WebP).
- **Renommage par motif** : jetons `{nom}`, `{n}` / `{n:3}`, `{date}`, `{heure}`, `{l}`, `{h}`, `{ext}`, passage en minuscules, suppression des accents/espaces, gestion automatique des doublons.
- **Signature / filigrane** : texte et/ou logo (PNG, SVG…), en **mode superposé** (grille 3×3, marge, opacité, mosaïque diagonale anti-copie) ou **mode bandeau ajouté** en haut ou en bas (sans masquer l'image).
- **Dossiers complets** : glisser-déposer de fichiers ou de dossiers entiers avec conservation de l'arborescence.
- **Sortie flexible** :
  - écriture directe dans un dossier sur **Chrome et Edge** (mémoire constante) ;
  - téléchargement en **ZIP** sur tous les navigateurs (dont **Firefox**), avec découpage automatique pour les très gros lots.
- **Aperçu en direct** avant/après + préréglages enregistrés localement.
- **Multilingue** : français, espagnol, anglais.

## Utilisation

Double-cliquez simplement sur `index.html` pour l'ouvrir dans **Chrome**, **Edge** ou **Firefox** (aucun serveur local requis — l'agrandissement IA utilise automatiquement WebGL2 en double-clic).

> **Astuce (WebGPU)** : pour bénéficier de l'accélération WebGPU optimale sur l'agrandissement IA, ouvrez le dossier via un serveur local (`python -m http.server 8000` puis `http://localhost:8000`).

## Structure du projet

```
├── index.html          # Interface unique (CSP anti-réseau, icônes SVG inline)
├── css/style.css       # Styles (polices système uniquement)
├── js/
│   ├── i18n.js         # Traductions FR / ES / EN
│   ├── worker-code.js  # Moteur d'image autonome (sérialisé en Blob URL pour file://)
│   ├── worker-pool.js  # Pool multi-cœur, file d'attente, annulation
│   ├── zip-writer.js   # Générateur ZIP minimal (mode stocké, UTF-8, CRC32)
│   ├── rename.js       # Moteur de renommage par motif
│   ├── output.js       # Sortie dossier (File System Access) et ZIP
│   ├── settings.js     # Formulaire, localStorage, préréglages
│   ├── ai-upscale.js   # Agrandissement IA progressif (WebGPU → WebGL2, chargement à la demande)
│   └── app.js          # Logique de l'interface et aperçu en direct
├── lib/
│   ├── websr.js        # @websr/websr (WebGPU, MIT)
│   ├── websr-webgl.js  # @websr/webgl (repli WebGL2, MIT)
│   ├── weights-cnn-m.js / weights-cnn-s.js  # Poids WebSR ×2 embarqués hors-ligne
│   └── LICENSE-websr.txt
└── tests/
    ├── test.html       # Page d'auto-tests (ouvrable en double-clic)
    └── test.js
```

## Auto-tests

Ouvrez `tests/test.html` dans votre navigateur pour vérifier le redimensionnement, les signatures binaires, la suppression EXIF/GPS, la transparence vers JPEG, le poids cible, la signature, le renommage, le ZIP, le pool de workers et les traductions.

## Limites connues

- **Photos HEIC / HEIF (iPhone)** : non prises en charge nativement par Chrome/Firefox (emplacement documenté en commentaire dans `js/worker-code.js` pour un ajout ultérieur en local).
- **GIF animés** : seule la première image est conservée.
- **Firefox** : l'API d'écriture directe dans un dossier n'est pas disponible sous Firefox ; la sortie utilise automatiquement le format ZIP.
