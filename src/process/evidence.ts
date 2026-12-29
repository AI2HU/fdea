import type { Evidence } from "../contracts/processModel.js";

/** "unverified" is accepted: only a person looking at the image can check it. */
export type QuoteLookup =
  | "ok"
  | "unverified"
  | "missing_source"
  | "not_found"
  | "trivial";

export interface EvidenceVerifier {
  (evidence: Evidence): QuoteLookup;
}

/** An element of the opportunity map or process model, and what supports it. */
export type EvidenceTarget = readonly [
  subject: string,
  evidence: readonly Evidence[],
];

export interface UnverifiedQuote extends Evidence {
  /** The elements that rest on this quote. */
  readonly supports: readonly string[];
}

/** Lines FDEA adds while extracting; they are not words of the document. */
const EXTRACTION_MARKERS =
  /--- page \d+ ---|\[text recognized in (?:the image|image \d+)\]|\[image \d+\]/g;

/**
 * Reduces typography to one form, so that text retyped by an agent compares
 * equal to text laid out by a word processor: apostrophes, quotation marks,
 * dashes, ligatures, non-breaking spaces, emphasis and table bars.
 */
const foldTypography = (text: string): string =>
  text
    .replace(EXTRACTION_MARKERS, "\n")
    // Before NFKC, which turns a spacing accent into a combining one.
    .replace(/[‘’‚‛′´ʼ＇]/g, "'")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/["“”„‟«»″]|[*`]/g, "")
    .replace(/\|/g, " ")
    .replace(/[\u00AD\u2010\u2011]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/ ?(?:[–—−]|--+) ?/g, " - ")
    .replace(/(\d) - (?=\d)/g, "$1-")
    .replace(/ (?=[.,;:!?%)])/g, "")
    .trim();

/**
 * Adjacent table cells of a PDF can come out glued: "fullstackProduction",
 * "Amount100", "Qty5Unit" or "PDFInvoice".
 */
const splitGluedCells = (text: string): string =>
  text
    .replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 ")
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1 ")
    .replace(/([\p{L}\p{M}])(?=\p{Nd})/gu, "$1 ")
    .replace(/(\p{Nd})(?=\p{L})/gu, "$1 ");

const joinHyphenated = (folded: string): string =>
  folded.replace(/(\p{L})- ?(?=\p{L})/gu, "$1");

/**
 * The ways a passage can be read. A hyphen at the end of a line either splits a
 * word ("re-/views") or belongs to it ("follow-/up"), and the text does not
 * say which. A quote is compared with the source under the same reading.
 */
const READINGS: ReadonlyArray<(text: string) => string> = [
  (text) =>
    foldTypography(text).replace(/([\p{L}\p{N}])- ?(?=[\p{L}\p{N}])/gu, "$1-"),
  (text) => joinHyphenated(foldTypography(text)),
  (text) => joinHyphenated(foldTypography(splitGluedCells(text))),
];

const WORD = /[\p{L}\p{N}\p{M}]/u;
/** Scripts written without spaces, where a word edge cannot be seen. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const cutsWord = (before: string, after: string): boolean =>
  WORD.test(before) &&
  WORD.test(after) &&
  !UNSPACED.test(before) &&
  !UNSPACED.test(after);

const DIGIT = /\p{Nd}/u;

/** Between the digits of "12.5" or "10,000", where "5%" and "10" are not. */
const cutsNumber = (text: string, at: number): boolean =>
  (/[.,]/.test(text.charAt(at - 1)) &&
    DIGIT.test(text.charAt(at - 2)) &&
    DIGIT.test(text.charAt(at))) ||
  (/[.,]/.test(text.charAt(at)) &&
    DIGIT.test(text.charAt(at - 1)) &&
    DIGIT.test(text.charAt(at + 1)));

/**
 * Finds the quote as whole words, so that "e" is not found in "employee", and,
 * when it is only a quantity, as whole numbers.
 */
const includesWords = (
  text: string,
  quote: string,
  quantity: boolean,
): boolean => {
  for (
    let start = text.indexOf(quote);
    start !== -1;
    start = text.indexOf(quote, start + 1)
  ) {
    const end = start + quote.length;
    if (
      !cutsWord(text.charAt(start - 1), text.charAt(start)) &&
      !cutsWord(text.charAt(end - 1), text.charAt(end)) &&
      !(quantity && (cutsNumber(text, start) || cutsNumber(text, end)))
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Words that carry no meaning alone, in the languages of most sources.
 */
const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  `
  a an and are as at be been by do does for from has have he her his if in into
  is it its may must no not of on or our she should so such than that the their
  them then there these they this those to was we were when where which who will
  with would you your
  au aux avec ce ces cet cette dans de des doit du elle elles en est et il ils
  je la le les leur leurs lui mais ne nous on ou où par pas pour qu que qui sa
  sans se ses si son sont sur un une vous
  `
    .trim()
    .split(/\s+/),
);

/** In capitals these are names: a department and an organization. */
const NAMES_IN_CAPITALS = /(?<![\p{L}\p{N}])(?:IT|WHO)(?![\p{L}\p{N}])/u;

/** Names written with a symbol: R&D, C++, C#. */
const NAME_WITH_SYMBOL = /\p{L}(?:&\p{L}|\+|#)/u;

/** A single letter, a number or only function words name nothing. */
const namesSomething = (quote: string): boolean => {
  const text = quote.replace(EXTRACTION_MARKERS, "\n");
  if (NAMES_IN_CAPITALS.test(text) || NAME_WITH_SYMBOL.test(text)) return true;
  const words = foldTypography(text).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return words.some(
    (word) =>
      [...word].length > 1 && /\p{L}/u.test(word) && !FUNCTION_WORDS.has(word),
  );
};

/** A number that says something alone: 50%, € 500, >= 3, 500 / 1000, 24/7. */
const isQuantity = (quote: string): boolean =>
  /[%‰$£¥€°<>=≤≥±]\s*\p{Nd}|\p{Nd}\s*[%‰$£¥€°]|\p{Nd}\s*[/:×–—-]\s*\p{Nd}/u.test(
    quote.replace(EXTRACTION_MARKERS, "\n"),
  );

/** Final punctuation belongs to the sentence of the agent, not to the source. */
const trimQuote = (quote: string): string =>
  quote.replace(/^[\s.]+|[\s.,;:!?]+$/g, "");

/**
 * Checks quotes against the text of the sources. Evidence from an image is
 * either text that OCR recognized or an observation nothing can be checked
 * against.
 */
export const evidenceVerifier = (
  texts: ReadonlyMap<string, string>,
  imageSources: ReadonlySet<string>,
): EvidenceVerifier => {
  const sources = new Map(
    [...texts].map(
      ([id, text]) => [id, READINGS.map((read) => read(text))] as const,
    ),
  );
  return ({ source_id, quote }) => {
    const source = sources.get(source_id);
    if (source === undefined) return "missing_source";
    const named = namesSomething(quote);
    if (!named && !isQuantity(quote)) return "trivial";
    const found = READINGS.some((read, index) =>
      includesWords(source[index] ?? "", trimQuote(read(quote)), !named),
    );
    if (found) return "ok";
    return imageSources.has(source_id) ? "unverified" : "not_found";
  };
};

/** Accepted quotes nobody has checked, once each. */
export const unverifiedQuotes = (
  targets: readonly EvidenceTarget[],
  verify: EvidenceVerifier,
): UnverifiedQuote[] => {
  const quotes = new Map<string, Evidence & { supports: string[] }>();
  for (const [subject, evidence] of targets) {
    for (const { source_id, quote } of evidence) {
      if (verify({ source_id, quote }) !== "unverified") continue;
      const key = JSON.stringify([source_id, quote]);
      const known = quotes.get(key) ?? { source_id, quote, supports: [] };
      if (!known.supports.includes(subject)) known.supports.push(subject);
      quotes.set(key, known);
    }
  }
  return [...quotes.values()];
};

export const evidenceIssues = (
  subject: string,
  evidence: readonly Evidence[],
  verify: EvidenceVerifier,
): string[] =>
  evidence.flatMap((item) => {
    const excerpt = `"${item.quote.slice(0, 60)}"`;
    switch (verify(item)) {
      case "ok":
      case "unverified":
        return [];
      case "missing_source":
        return [`${subject}: evidence cites unknown source ${item.source_id}`];
      case "not_found":
        return [
          `${subject}: quote not found in source ${item.source_id}: ${excerpt}; copy one continuous passage in whole words`,
        ];
      case "trivial":
        return [
          `${subject}: quote ${excerpt} supports nothing on its own; quote the words that name or describe it`,
        ];
    }
  });
