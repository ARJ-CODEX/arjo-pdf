'use strict';
/* In-app guide content. Mirrored in GUIDE.md. */
window.ARJO_GUIDE = [
  {
    title: 'Getting started',
    body: [
      'Add one or more PDF files with the Add PDFs button or by dropping them onto the drop area. Each file shows its page count and size once it has been read.',
      'Pick a tool, set its options, then press Run tool. Every tool writes a new file; your originals are never modified.',
      'By default a save dialog asks where each result goes. In Settings you can choose one fixed output folder instead; existing files there are never overwritten, a numbered copy is created.',
      'Everything happens on this computer. ARJO PDF makes no network requests and uploads nothing.',
    ],
  },
  {
    title: 'Page lists',
    body: [
      'Several tools accept a page list. Pages are numbered from 1.',
      'Examples: 1-3 means pages 1, 2 and 3. 1-3, 5 means pages 1, 2, 3 and 5. 8- means page 8 to the end. -4 means pages 1 to 4. Blank or the word all means every page.',
      'A page number that does not exist stops the tool with a clear message instead of guessing. An empty item between commas (such as 1,,2 or a trailing comma) is also rejected, never treated as every page.',
    ],
  },
  {
    title: 'Merge',
    body: [
      'Combines all files in the list into one PDF, in list order.',
      'Use the up and down arrows on each file to change the order before merging. Up to 100 files, 512 MB combined, and 10,000 pages can be merged at once. Files beyond those limits are reported, never silently dropped.',
    ],
  },
  {
    title: 'Split',
    body: [
      'Works on the first file in the list. Enter ranges such as 1-2, 4-6.',
      'One file per range creates a separate PDF for each comma-separated range. One file with all listed pages extracts those pages into a single PDF. One file per page creates a PDF for every listed page.',
      'Split files are named after the original, for example report-pages-1-2.pdf.',
    ],
  },
  {
    title: 'Keep / reorder pages',
    body: [
      'Works on the first file. List the pages you want, in the order you want them: 3, 1, 2 puts page 3 first.',
      'Leaving a page out deletes it from the result. Repeating a page number duplicates that page.',
    ],
  },
  {
    title: 'Rotate',
    body: [
      'Works on the first file. Choose the pages (blank means all) and turn them 90, 180 or 270 degrees clockwise.',
      'Rotation adds to each page’s existing rotation, so rotating a sideways page by 90 degrees can straighten it.',
    ],
  },
  {
    title: 'Watermark',
    body: [
      'Stamps text such as CONFIDENTIAL or DRAFT onto the chosen pages of the first file.',
      'Control the size, opacity, angle, color and position (diagonal center, header or footer). Defaults can be saved in Settings. Long text or a large size is shrunk automatically so the whole watermark fits inside each page.',
      'The standard PDF font draws Latin letters, numbers and common punctuation. Characters it cannot draw are left out and the result message tells you how many.',
    ],
  },
  {
    title: 'Page numbers',
    body: [
      'Stamps page numbers onto the chosen pages of the first file, in the footer or header, centered or on the right.',
      'Formats: 3 / 12, plain 3, or - 3 -. The starting number can be changed, and only the pages you stamp are counted.',
    ],
  },
  {
    title: 'Metadata',
    body: [
      'Shows the first file’s title, author, subject, keywords, creator, producer and dates.',
      'Edit title, author, subject, keywords and creator, then save. The metadata is written into a new copy; the original file keeps its old metadata.',
      'Many PDFs store metadata twice, and viewers display the XMP copy. ARJO PDF shows those XMP values when they exist and writes edits to both copies, so the values you see are the values that change. Clearing a field removes it from both.',
    ],
  },
  {
    title: 'Compress',
    body: [
      'Re-saves the first file with compact object streams, which removes redundant internal structure. You may also strip the descriptive metadata, which removes both the standard fields and the XMP metadata packet.',
      'Images inside the PDF are not recompressed, so a file that is mostly images may not get smaller. The result always reports the real before and after sizes.',
    ],
  },
  {
    title: 'Extract text',
    body: [
      'Reads the text embedded in the first file, page by page, and shows it so you can copy it or save it as a .txt file.',
      'Scanned PDFs are pictures of pages and contain no embedded text, so extraction returns empty text for them. ARJO PDF has no OCR and will not invent text.',
      'Documents that use unusual font encodings can produce imperfect characters; the page and character counts tell you how much text was found.',
      'In tagged PDFs, replacement text stored for extraction is used in place of the printed glyphs, and page furniture marked as artifacts (such as running headers and page numbers) is left out. Figure descriptions are not included as body text.',
    ],
  },
  {
    title: 'Text to PDF',
    body: [
      'Creates a clean A4 PDF from typed or pasted text, with word wrapping and automatic page breaks. Blank lines start new paragraphs and very long words are broken safely.',
      'No input file is needed for this tool.',
    ],
  },
  {
    title: 'History and settings',
    body: [
      'History lists the last 200 operations with their input and output files. You can open a result or show it in its folder. Clearing history never deletes files.',
      'Settings control the output folder, whether results open after saving, and the watermark defaults. Settings are stored only on this computer.',
    ],
  },
  {
    title: 'Limits and honest notes',
    body: [
      'Password-protected (encrypted) PDFs cannot be opened. ARJO PDF does not remove or guess passwords, and it does not add passwords either.',
      'Files up to 200 MB each, 512 MB combined for a batch, and 10,000 pages are supported. Damaged PDFs produce a clear error instead of a broken result.',
      'Digital signatures in a source PDF do not carry over to edited copies; treat every result as a new unsigned document.',
      'Form fields, annotations and attachments may not survive every operation. Check important results before sharing them.',
    ],
  },
];
