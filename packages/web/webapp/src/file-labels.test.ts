import { describe, expect, it } from "vitest";
import { fileKind, fileSize } from "./file-labels";

describe("fileKind", () => {
  it.each([
    ["loans.csv", "text/csv", "CSV"],
    ["summary.pdf", "application/pdf", "PDF"],
    ["latency.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Spreadsheet"],
    ["notes.DOCX", "application/octet-stream", "Word document"],
    ["slides.pptx", undefined, "Presentation"],
    ["samples.zip", "application/zip", "ZIP archive"],
    ["backup.tar.gz", "application/gzip", "Archive"],
    ["brief.md", "text/markdown", "Markdown"],
    ["cover.png", "image/png", "Image"],
    ["memo.m4a", "audio/mp4", "Audio"],
  ])("names %s in plain words", (name, mediaType, kind) => {
    expect(fileKind(name, mediaType)).toBe(kind);
  });

  it("reads the media type when the name says nothing", () => {
    expect(fileKind("export", "text/csv; charset=utf-8")).toBe("CSV");
    expect(fileKind("report.tmp", "application/pdf")).toBe("PDF");
  });

  it("falls back to the extension as written, and to File when there is none", () => {
    expect(fileKind("table.parquet", "application/octet-stream")).toBe("PARQUET");
    expect(fileKind("Makefile", "application/octet-stream")).toBe("File");
    expect(fileKind("notes.final draft", undefined)).toBe("File");
  });

  it("takes a word like constructor for a name, not for a kind", () => {
    expect(fileKind("example.bin", "constructor/example")).toBe("BIN");
    expect(fileKind("example.bin", "constructor")).toBe("BIN");
  });

  it("never shows a media type", () => {
    for (const name of ["a.csv", "b.bin", "c", "d.xlsx"]) expect(fileKind(name, "application/x-unknown")).not.toContain("/");
  });
});

describe("fileSize", () => {
  it.each([[68, "68 B"], [999, "999 B"], [1_000, "1 KB"], [6_144, "6 KB"], [3_482_112, "3.5 MB"]])("writes %i bytes as %s", (bytes, label) => {
    expect(fileSize(bytes)).toBe(label);
  });
});
