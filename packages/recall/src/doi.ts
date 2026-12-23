// Finds DOIs in messy text: links, encoded links, citations, trailing punctuation.

const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{", ">": "<" };
const TRAILING = /[.,;:'"*_`]+$/;
const DOI = /10\.\d{4,9}\/[^\s"\u201c\u201d]+/gi;

const count = (text: string, char: string) => text.split(char).length - 1;

function decode(text: string): string {
  return text.replace(/(%[0-9a-f]{2})+/gi, (part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
}

function trim(raw: string): string {
  let doi = (raw.split(/[?#]/)[0] ?? "").toLowerCase().replace(TRAILING, "");
  // Drop a closing bracket only if it was never opened: some real DOIs contain brackets.
  for (;;) {
    const last = doi.slice(-1);
    const open = PAIRS[last];
    if (!open || count(doi, last) <= count(doi, open)) return doi;
    doi = doi.slice(0, -1).replace(TRAILING, "");
  }
}

export function extractDois(text: string): string[] {
  const found = (decode(text).match(DOI) ?? []).map(trim).filter((doi) => /^10\.\d{4,9}\/.+/.test(doi));
  return [...new Set(found)];
}
