# VocabRadar

Discover and learn new words in videos and web pages.

**[English](README.md) | [简体中文](README-zh.md) | [Español](README.es.md) | [العربية](README.ar.md) | [Português (BR)](README.pt-BR.md) | [Bahasa Indonesia](README.id.md) | [Français](README.fr.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Deutsch](README.de.md)**

Companion site: <https://vocabradar.com>

## What it is

VocabRadar is a browser extension for Chrome, Edge and Firefox. It scans what you
are watching or reading, flags the words you probably don't know — judged by
word frequency — and shows their meanings on the spot. **1000 languages**
supported, in three data tiers — 43 built in by default, 347 in the middle tier,
1000 in the large tier (loaded on demand). No sign-up, no account; lookups run
locally and your browsing is never uploaded.

Supported languages: **1000**, in three tiers — `small` (43, built in), `middle`
(347) and `large` (1000); the middle and large lists are fetched on demand and
verified (SHA-256) before use.

## What it can do

- **Learn words from videos** — on Bilibili, YouTube and most other video sites
  (Douyin, TikTok, Xiaohongshu, X, Netflix, …), a side panel lists the subtitles
  with your new words highlighted, plus a word list for the video.
  Subtitles can also be overlaid on the video with inline translations.
  - **Bilingual second line** — the site's own second-language subtitle track is
    preferred and time-aligned to the main line; when the site has none, the
    line falls back to machine translation.
  - Compact or detailed notes; click a subtitle timestamp to jump to that line.
  - One click copies the annotated subtitles into the comment or danmaku box.
  - **Live captions** — in any live room (Bilibili, YouTube, Douyin, Twitch,
    or any page with a video player), press 🎤 to caption the stream
    while it plays. The tab's audio is captured in the browser and sent only to
    your own optional companion app; on-demand videos keep using whole-media
    transcription and fall back to live capture when a download fails.
- **Learn words from the web** — new words in any page's text are highlighted,
  with hover definitions and right-click lookup; the side panel collects the
  page's new words with their example sentences.
- **Word cards** — every card (hover, right-click, side panel) shows the word's
  family and **related words** ranked by meaning similarity, alongside its
  rank, tags and translation.
- **Learn without subtitles** — subtitle-less videos, recordings and uploaded
  audio/video are transcribed **on your own machine** by the optional free
  local companion app (Whisper large-v3-turbo, Qwen3-ASR, MOSS or Voxtral
  realtime — pick the card in the companion app); OCR reads the text in the
  current video frame (burned-in subtitles, slides) through the companion app
  or your own OpenAI- or Anthropic-compatible key. Everything else works without it.
- **AI chat** — a built-in chat panel works with the local companion app's
  models, the VocabRadar backend, or your own OpenAI- or Anthropic-compatible key.
- **Optional local companion app** — a small Python service on
  `127.0.0.1:7777` that you run yourself: local LLM chat, transcription, OCR,
  offline translation (local Hy-MT3 and LMT-60 models) and media/subtitle
  downloading. Install with `python backend/scripts/install.py`, start with
  `python backend/app.py`.
- **Companion practice site** — push your collected pages and scrolls to
  [vocabradar.com](https://vocabradar.com) for review and practice.

## Screenshots

Video side panel (subtitles + word notes) | Web page word hints
:---:|:---:
![Video side panel with subtitle highlights](doc/video-sidebar.JPG) | ![Web page word hints and side annotations](doc/web-hints.jpg)

## Install

| Browser | How to install |
|---|---|
| **Firefox** | [addons.mozilla.org — VocabRadar](https://addons.mozilla.org/zh-CN/firefox/addon/vocabradar/) |
| **Edge** | [Microsoft Edge Add-ons — VocabRadar](https://microsoftedge.microsoft.com/addons/detail/hcpmjphbnjhlfahimifbkhfjafkfjbbb) |
| **Chrome** | Not listed in the store yet. Download the latest release zip at [Releases](https://github.com/laohur/VocabRadar/releases), unzip it, then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the folder. See the official guide: [Load an unpacked extension](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world?load-unpacked). |

## WeChat Mini Program

Prefer practicing on your phone? Scan the QR code below with WeChat to open
the VocabRadar mini program (Chinese UI):

![VocabRadar WeChat mini program QR code](doc/wx_qrcode-unlimit.jpg)

## Data sources

- **Word-frequency data** — from the Hugging Face dataset
  [`vocabradar/VocabFreq`](https://huggingface.co/datasets/vocabradar/VocabFreq):
  self-built frequency lists for the languages above (built from FineWeb2-HQ+,
  UltraFineWeb-L3 and Wikipedia, 700 centibel bands). The extension
  downloads only the language you need, on demand, and verifies integrity
  (SHA-256) before use.
- **English word lists & translations** — bundled with the extension.
- **Translation packs** — from the Hugging Face dataset
  [`vocabradar/WordTranslation`](https://huggingface.co/datasets/vocabradar/WordTranslation):
  per language-pair `{word, translations}` packs, downloaded on demand and
  integrity-checked, with a bundled English→Chinese pack as the offline
  fallback.
- **Related words** — from the Hugging Face dataset
  [`vocabradar/WordEmbedding`](https://huggingface.co/datasets/vocabradar/WordEmbedding):
  int8 word vectors used to rank a word's nearest neighbours. Nearest-neighbour
  search runs on your device and nothing is uploaded.
- **Pronunciation** — from the Hugging Face dataset
  [`vocabradar/VocabPhoneticMap`](https://huggingface.co/datasets/vocabradar/VocabPhoneticMap):
  a per-language word→pronunciation lookup table (IPA, pinyin for Chinese,
  katakana for Japanese, romanization for Korean), downloaded on demand for the
  language you are learning and integrity-checked (SHA-256). All listed
  pronunciations are shown; lookups are cached locally and nothing is uploaded.
- **Active lookups** — when you explicitly look up a word (hover card, click,
  right-click or the sidebar query box), the extension first asks the AI
  endpoint **you** configured for a definition and pronunciation, then falls
  back to the local dictionary/dataset if that fails. Results are cached in the
  local dictionary. Background highlighting and automatic annotations never
  call the AI endpoint.
- **Translations** — online channels, Chrome's built-in Translator API, the
  AI endpoint **you** configure, or the optional local companion app (local
  Hy-MT3 and LMT-60 models, offline); only the text you explicitly look up is sent.


## Privacy

No account, no data collection, no tracking. Everything stays on your device.
See [PRIVACY.md](PRIVACY.md) (English + 中文).

## Repository and License

- Repository: <https://github.com/laohur/VocabRadar> — its `/releases` page
  hosts the Chrome install zips.
- License: *TBD — placeholder.*
- Build & AMO source-submission notes: [doc/build-readme.md](doc/build-readme.md).