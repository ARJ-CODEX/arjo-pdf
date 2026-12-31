# ARJO PDF

Offline PDF tools for Linux. Merge, split, keep and reorder pages, rotate, watermark, stamp page numbers, edit metadata, compress, extract embedded text, and create PDFs from text — without uploading anything, ever.

## Features

- **Merge** up to 100 PDF files in the order you arrange them.
- **Split** by page ranges: one file per range, one file with all listed pages, or one file per page.
- **Keep / reorder pages**: list pages in the order you want; omit to delete, repeat to duplicate.
- **Rotate** selected pages by 90, 180 or 270 degrees.
- **Watermark** with control over text, size, opacity, angle, color and position.
- **Page numbers** in footer or header, centered or right, with a custom start.
- **Metadata** viewer and editor: title, author, subject, keywords, creator, kept in sync between the standard fields and the XMP packet viewers display.
- **Compress** by re-saving with compact object streams, with honest before/after sizes and optional metadata stripping.
- **Extract text** embedded in the document, page by page, with copy and save-as-text; tagged PDFs use their stored replacement text and skip marked page furniture.
- **Text to PDF**: clean A4 documents from typed or pasted text, with wrapping and page breaks.
- **History** of the last 200 operations, with open and show-in-folder actions.
- **Settings** for the output folder, open-after-save, and watermark defaults.
- **Guide** built into the app, searchable, mirrored in [GUIDE.md](GUIDE.md).

Original files are never modified: every tool writes a new file. In fixed-folder mode, existing files are never overwritten — a numbered copy is created instead.

## Honest limits

- Password-protected (encrypted) PDFs cannot be opened. ARJO PDF does not remove, guess, or add passwords.
- Extract text reads embedded text only. Scanned image PDFs contain no embedded text and return empty text; there is no OCR.
- Compression re-saves the document structure; images are not recompressed, so image-heavy files may not shrink. The real sizes are always reported.
- Watermarks and text-to-PDF use the standard PDF font, which draws Latin letters, numbers and common punctuation. Characters it cannot draw are left out and counted in the result message.
- Digital signatures do not carry over to edited copies. Form fields, annotations and attachments may not survive every operation.

## Install

Download the AppImage or `.deb` from the releases page, or build from source:

```sh
npm install
npm start          # run in development
npm test           # core + static tests
npm run dist:linux # build AppImage and .deb into dist/
npm run test:packaged # verify the built artifacts in dist/ (extract, check contents, launch)
```

## Privacy

ARJO PDF works fully offline. It makes no network requests, has no accounts, no ads and no tracking. Settings and history are stored only on your computer. The only links in the app are the three A.R.J links in the menu and footer, which open in your browser when you click them.

## License

Proprietary. See [LICENSE](LICENSE). Copyright © A.R.J. All rights reserved.
