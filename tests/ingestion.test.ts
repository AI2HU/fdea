import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { extractDocx } from "../src/ingestion/docx.js";
import { extractWeb } from "../src/ingestion/web.js";

const noOcr = {
  recognize: async () => ({ text: "", confidence: 0 }),
};

/** The smallest DOCX mammoth reads: content types, package rels, body. */
const docx = (paragraphs: readonly string[]): Uint8Array =>
  zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
        .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
        .join("")}</w:body></w:document>`,
    ),
  });

describe("text extraction", () => {
  it("reads the paragraphs of a DOCX", async () => {
    const extraction = await extractDocx(
      docx(["Purchase requests", "An approver approves or rejects it."]),
      noOcr,
    );
    expect(extraction.text).toContain("Purchase requests");
    expect(extraction.text).toContain("An approver approves or rejects it.");
  });

  it("keeps the body of a readable article, not only its title", async () => {
    const body =
      "An employee submits a purchase request with an amount and a supplier. ".repeat(
        6,
      );
    const extraction = await extractWeb(
      `<!doctype html><html><head><title>Purchasing</title></head><body><nav>Home</nav><article><h1>Purchasing</h1><p>${body}</p><p>An approver approves or rejects it.</p></article></body></html>`,
      {},
    );
    expect(extraction.text).toContain("An approver approves or rejects it.");
  });
});
