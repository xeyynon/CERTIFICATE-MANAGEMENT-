# Bundled fonts (renderer, lane 5)

Noto fonts, SIL Open Font License 1.1 (full text and the copyright lines in [OFL.txt](OFL.txt)). The OFL
allows bundling and embedding in PDFs; the font files are not sold on their own and not renamed.

Downloaded 2026-12-09 from the official Noto distribution repo, pinned to one commit (not `main`):
`https://raw.githubusercontent.com/notofonts/notofonts.github.io/265bd13935d6ceead9fd47043e435612dccb7efa/fonts/<Family>/unhinted/ttf/<File>`
(commit dated 2026-12-07). Unhinted static TTFs: hinting does nothing in a PDF and makes files bigger.

| File | Version (font's own `name` table) | Matching release tag | Bytes | sha256 |
|---|---|---|---|---|
| NotoSans-Regular.ttf | 2.015 | notofonts/latin-greek-cyrillic `NotoSans-v2.015` | 431,364 | f3961a9cde016d41a4879aecda1474d3a36d6bf54fa0e4643de029cc2248b0e8 |
| NotoSerif-Regular.ttf | 2.015 | notofonts/latin-greek-cyrillic `NotoSerif-v2.015` | 482,540 | a15cfbbc1539d707115111d672d590a3d70d4f74b4c0a315956da20ae19a14e1 |
| NotoSansDevanagari-Regular.ttf | 2.007 | notofonts/devanagari `NotoSansDevanagari-v2.007` | 184,228 | 9c7d935139ea6a1e6ad9dbac4f6d27ece1e04bca8123c8888d00a0f9df4724cd |
| NotoSansTamil-Regular.ttf | 2.004 | notofonts/tamil `NotoSansTamil-v2.004` | 46,600 | 6634d9cc97a726e670df41281dd32b167a6b9b71f2036e19671ff08fdde0c292 |
| NotoSansBengali-Regular.ttf | 3.011 | notofonts/bengali `NotoSansBengali-v3.011` | 103,704 | 5dceda02816fece18ea6796f474f5d3170f1d862f21b1e809cdc94b1caa4b6ec |

Total: 1,248,436 bytes (about 1.25 MB).

Checks done on download: each file starts with the TrueType magic `00 01 00 00`; fontkit 3.0.0 parses
it; there is no `fvar` table (static, not variable); GSUB and GPOS are present; units per em 1000.

OFL.txt: the licence body is the same in all four source repos (compared byte for byte below the
first line); the first four lines are each repo's own copyright line, taken from `OFL.txt` at the
release tags above.

Only Regular weights are bundled: a layout `TextField` has no weight, so a Bold file could not be
selected. No Noto Serif Indic fonts: a `serif` field draws Latin in Noto Serif and Indic text in Noto Sans.

To update: download the new files from a pinned commit, update this table (version, bytes, sha256),
re-rasterise the golden tests' output and check it by eye, then update the hashes in
`server/test/render.test.ts`.
