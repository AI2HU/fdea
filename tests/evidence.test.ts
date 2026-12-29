import { describe, expect, it } from "vitest";
import {
  evidenceIssues,
  evidenceVerifier,
  unverifiedQuotes,
} from "../src/process/evidence.js";

/** Text as extracted from a typeset French PDF. */
const PDF = `--- page 1 ---
L’employé crée une demande d’achat
dans l’intranet : il indique le « four-
nisseur », le montant et la justifica-
tion. Au-delà de 10 000 €, la direc-
tion approuve sous quarante-huit
heures, faute de quoi la demande est

--- page 2 ---
réaffectée. Le rendez-
vous est noté – voir “Politique 4”.
Délai : 10–20 jours. Champ Nom-Prénom.
StatutValidé par le chef MontantObligatoire`;

const NOTES = `Employees raise a request; approvers must notify the buyer of amounts > 500 €.

| Amount | must be **under** 500 |

IT keeps the ofﬁce register. The buyer doesn't pay late.
R&D and the C++ team follow WHO rules. A discount of 12.5% applies.
Limits: 500 / 1000, open 24/7. Deposit: 50%. Bolt,3,4.50
Quantity100 EUR, Qty5Unit price, PDFInvoice`;

const verify = evidenceVerifier(
  new Map([
    ["pdf", PDF],
    ["notes", NOTES],
    ["ja", "社員が申請書を提出する。"],
    ["scan", "[text recognized in image 1]\nSupplier list"],
    ["photo", "[text recognized in the image]\nPurchase form"],
    ["diagram", ""],
  ]),
  new Set(["photo", "diagram"]),
);
const lookup = (source_id: string, quote: string) =>
  verify({ source_id, quote });

describe("evidence quotes", () => {
  it.each([
    ["the exact text", "pdf", "L’employé crée une demande d’achat"],
    ["straight apostrophes", "pdf", "L'employé crée une demande d'achat"],
    [
      "a word split at the end of a line",
      "pdf",
      "le montant et la justification",
    ],
    ["a compound split at the end of a line", "pdf", "Le rendez-vous est noté"],
    ["a compound kept on one line", "pdf", "sous quarante-huit heures"],
    ["part of a compound", "pdf", "Prénom"],
    ["line breaks copied as they are", "pdf", "la justifica-\ntion"],
    ["line breaks copied as spaces", "pdf", "la justifica- tion"],
    [
      "straight quotation marks",
      "pdf",
      'il indique le "fournisseur", le montant',
    ],
    ["no space before a colon", "pdf", "dans l'intranet: il indique"],
    ["plain spaces in a number", "pdf", "Au-delà de 10 000 €"],
    ["a passage across pages", "pdf", "la demande est réaffectée"],
    [
      "a page marker copied with it",
      "pdf",
      "la demande est\n\n--- page 2 ---\nréaffectée",
    ],
    ["another dash", "pdf", 'est noté - voir "Politique 4"'],
    ["a range with a hyphen", "pdf", "10-20 jours"],
    ["table cells glued by the extraction", "pdf", "Validé par le chef"],
    ["decomposed accents", "pdf", "crée une demande".normalize("NFD")],
    ["a final period of the agent", "pdf", "L'employé crée une demande."],
    ["curly apostrophes", "notes", "The buyer doesn’t pay late"],
    ["a ligature", "notes", "the office register"],
    ["emphasis and table bars left out", "notes", "Amount must be under 500"],
    ["a one-word label", "notes", "Amount"],
    ["an acronym", "notes", "IT"],
    ["a name with an ampersand", "notes", "R&D"],
    ["a name with a symbol", "notes", "C++"],
    ["an organization in capitals", "notes", "WHO"],
    ["a percentage", "notes", "50%"],
    ["a whole decimal", "notes", "12.5%"],
    ["a comparison", "notes", "> 500"],
    ["two limits", "notes", "500 / 1000"],
    ["opening hours", "notes", "24/7"],
    ["a word glued to a number", "notes", "Quantity"],
    ["a word glued between a number and a space", "notes", "Unit price"],
    ["a word glued to an acronym", "notes", "Invoice"],
    ["part of a line of values", "notes", "Bolt,3"],
    ["a script without spaces", "ja", "申請書"],
    ["text recognized in an image", "scan", "Supplier list"],
    ["text recognized in an image source", "photo", "Purchase form"],
  ])("accepts %s", (_, source, quote) => {
    expect(lookup(source, quote)).toBe("ok");
  });

  it.each([
    ["one letter", "pdf", "e"],
    ["punctuation", "pdf", "."],
    ["a bare number", "notes", "500"],
    ["a function word", "notes", "the"],
    ["a function word that is a name in capitals", "notes", "who"],
    ["several bare numbers", "notes", "500, 1000"],
    ["French function words", "pdf", "de la"],
    ["a page marker", "pdf", "--- page 2 ---"],
    ["one letter about an image", "photo", "e"],
  ])("calls %s trivial", (_, source, quote) => {
    expect(lookup(source, quote)).toBe("trivial");
  });

  it.each([
    ["invented text", "notes", "Robots raise a request"],
    ["the end of a word", "notes", "ployees raise a request"],
    ["a word cut to change its meaning", "notes", "approvers must not"],
    ["another comparison", "notes", "amounts < 500 €"],
    ["another amount", "pdf", "Au-delà de 1 000 €"],
    ["the end of a decimal", "notes", "5%"],
    ["the start of a number", "notes", "500 / 100"],
    ["passages that are not adjacent", "notes", "Employees notify the buyer"],
    ["words FDEA added", "scan", "text recognized in image 1"],
  ])("does not find %s", (_, source, quote) => {
    expect(lookup(source, quote)).toBe("not_found");
  });

  it.each([
    ["photo", "A stamp reads approved"],
    ["diagram", "An arrow goes from the buyer to the CFO"],
  ])("accepts an observation of image %s as unverified", (source, quote) => {
    expect(lookup(source, quote)).toBe("unverified");
    const evidence = [{ source_id: source, quote }];
    expect(evidenceIssues("actor buyer", evidence, verify)).toEqual([]);
  });

  it("lists each unverified quote once with everything it supports", () => {
    const stamp = { source_id: "photo", quote: "A stamp reads approved" };
    const form = { source_id: "photo", quote: "Purchase form" };
    const text = { source_id: "notes", quote: "The buyer" };
    expect(
      unverifiedQuotes(
        [
          ["actor buyer", [stamp, text]],
          ["entity order", [form]],
          ["step approve", [stamp, stamp]],
        ],
        verify,
      ),
    ).toEqual([{ ...stamp, supports: ["actor buyer", "step approve"] }]);
  });

  it("names the subject, the quote and the remedy", () => {
    expect(
      evidenceIssues(
        "actor buyer",
        [
          { source_id: "nowhere", quote: "The buyer" },
          { source_id: "notes", quote: "Robots buy" },
          { source_id: "notes", quote: "e" },
          { source_id: "notes", quote: "The buyer" },
        ],
        verify,
      ),
    ).toEqual([
      "actor buyer: evidence cites unknown source nowhere",
      'actor buyer: quote not found in source notes: "Robots buy"; copy one continuous passage in whole words',
      'actor buyer: quote "e" supports nothing on its own; quote the words that name or describe it',
    ]);
  });
});
