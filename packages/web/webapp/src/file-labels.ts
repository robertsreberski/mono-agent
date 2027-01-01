/** What a file row says about a file: its kind in plain words, and its size. */

const KINDS: ReadonlyMap<string, string> = new Map(Object.entries({
  pdf: "PDF",
  csv: "CSV",
  tsv: "TSV",
  json: "JSON",
  xml: "XML",
  html: "HTML",
  htm: "HTML",
  md: "Markdown",
  txt: "Text",
  xlsx: "Spreadsheet",
  xls: "Spreadsheet",
  ods: "Spreadsheet",
  numbers: "Spreadsheet",
  docx: "Word document",
  doc: "Word document",
  odt: "Document",
  rtf: "Document",
  pages: "Document",
  pptx: "Presentation",
  ppt: "Presentation",
  odp: "Presentation",
  key: "Presentation",
  zip: "ZIP archive",
  tar: "Archive",
  gz: "Archive",
  tgz: "Archive",
  "7z": "Archive",
  rar: "Archive",
}));

/** For a name that says nothing: the extension a media type usually goes by. */
const EXTENSIONS: ReadonlyMap<string, string> = new Map(Object.entries({
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/json": "json",
  "text/html": "html",
  "text/markdown": "md",
  "text/plain": "txt",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
}));

const FAMILIES: ReadonlyMap<string, string> = new Map([["image", "Image"], ["audio", "Audio"], ["video", "Video"]]);

/**
 * `CSV`, `Spreadsheet`, `Word document`, `ZIP archive`: the name's extension
 * first, since a media type is often only `application/octet-stream`, then the
 * media type, then the extension as it is written.
 */
export const fileKind = (name: string, mediaType?: string): string => {
  const extension = /\.([a-z0-9]{1,8})$/iu.exec(name)?.[1]?.toLowerCase();
  const type = mediaType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const known = KINDS.get(extension ?? "") ?? KINDS.get(EXTENSIONS.get(type) ?? "");
  return known ?? FAMILIES.get(type.split("/", 1)[0] ?? "") ?? extension?.toUpperCase() ?? "File";
};

/** `68 B`, `7 KB`, `1.4 MB`. */
export const fileSize = (bytes: number): string => {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000 * 1000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / (1000 * 1000)).toFixed(1)} MB`;
};
